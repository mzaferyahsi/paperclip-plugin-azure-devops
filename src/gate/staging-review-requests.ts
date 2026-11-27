import type { PrSnapshot } from '../ado/model.ts';
import { scopeOf } from '../autocomplete/scope.ts';
import { stagingLightGateOf, type Config, type ProjectConfig } from '../config.ts';
import { ChildCreateNotSent, type IssueRef } from '../host.ts';
import { neutralize } from '../sanitize.ts';
import type { Service } from '../service.ts';
import type { LinkRow } from '../store.ts';
import { inStagingLightScope, observeChangedFiles } from './staging-observation.ts';
import { requiredFunctions } from './staging-policy.ts';

const roles = { techlead: 'TechLead', security: 'SecurityEng' } as const;
type ReviewFunction = keyof typeof roles;
const open = (issue: IssueRef) => !['done', 'cancelled'].includes(issue.status);
const supports = (snap: PrSnapshot) => snap.status === 'active' && !snap.isDraft && /^[a-f0-9]{40}$/i.test(snap.lastMergeSourceCommit);

function producerLink(links: LinkRow[]): LinkRow | undefined {
  const verified = links.filter((link) => link.confidence === 'exact' && link.authorAgentId
    && (link.source === 'verified_created' || link.source === 'adopted'));
  return verified.length === 1 ? verified[0] : undefined;
}

function requestText(snap: PrSnapshot, producer: IssueRef, fn: ReviewFunction, reviewedHead?: string) {
  const head = snap.lastMergeSourceCommit.toLowerCase();
  const task = (producer.description || producer.title || producer.identifier).slice(0, 8000);
  return {
    title: `Verdict: ${roles[fn]} on !${snap.prId} head ${head.slice(0, 7)}`,
    description: [
      `Pull request !${snap.prId}\n${snap.url}\n\nCurrent head: ${head}`,
      'Use ado_pr_get to confirm the current head and iteration before starting. If the head has moved on, stop the review and leave this task intact.',
      reviewedHead
        ? `Review the delta only from the previously reviewed head ${reviewedHead} to ${head}. Recheck affected behavior and regressions.`
        : 'Review the full current PR diff against the producer task. Check the prior PR review feedback. Recheck every prior finding, including findings on code unchanged by this push.',
      `Producer task ${producer.identifier} — ${neutralize(producer.title ?? producer.identifier)}\n${neutralize(task).split(/\r?\n/).map((line) => `> ${line}`).join('\n')}`,
      'The change must do what the task says, have green automated checks, and be safe for other features on staging. Record anything else as a follow-up note.',
      `Publish your verdict with ado_pr_review_post for !${snap.prId} in ${snap.repoName} (${snap.projectName}) only if the head still matches ${head}, then mark your task done after publishing.`,
      'Review plan: none (publish the exact-head verdict on the pull request).',
    ].join('\n\n'),
  };
}

export class StagingReviewRequests {
  private pending = new Map<string, Promise<void>>();

  observe(svc: Service, companyId: string, cfg: Config, project: ProjectConfig, snap: PrSnapshot, links: LinkRow[], why: string): Promise<void> | undefined {
    const light = stagingLightGateOf(cfg);
    if (!light.enabled || !light.autoRequestReviews || !supports(snap) || scopeOf(cfg, snap, snap.repoId)) return;
    if (!why.startsWith('webhook:git.pullrequest.') && !['reconcile', 'discover', 'tool:ado_pr_create', 'tool:ado_pr_update'].includes(why)) return;

    const prefix = `staging-review:${snap.projectId}/${snap.repoId}/${snap.prId}:`;
    const key = `${companyId}:${prefix}`;
    const next = (this.pending.get(key) ?? Promise.resolve())
      .then(() => this.request(svc, companyId, cfg, project, snap, links, prefix))
      .catch(() => svc.host.log.warn('staging review request processing failed', { prId: snap.prId }));
    this.pending.set(key, next);
    return next.finally(() => { if (this.pending.get(key) === next) this.pending.delete(key); });
  }

  private async request(svc: Service, companyId: string, cfg: Config, project: ProjectConfig, snap: PrSnapshot, links: LinkRow[], prefix: string) {
    const { host, store } = svc;
    const head = snap.lastMergeSourceCommit.toLowerCase();
    const now = new Date(host.now()).toISOString();
    const owner = host.uuid();
    const link = producerLink(links);
    let producer: IssueRef | null = null;
    const audit = (outcome: string, fn?: ReviewFunction) => store.audit({
      id: host.uuid(), companyId, at: now, issueId: producer?.id ?? link?.issueId,
      action: 'staging_review_request', target: { prId: snap.prId, head, fn }, outcome,
    }).catch(() => host.log.warn('staging review request audit failed', { prId: snap.prId, outcome }));
    const fail = async (outcome: string, fn?: ReviewFunction) => {
      await audit(outcome, fn);
      if (producer) await host.issues.comment(companyId, producer.id,
        `Automatic review request${fn ? ` for ${roles[fn]}` : ''} on !${snap.prId} head ${head}: ${outcome}. ${snap.url}`).catch(() => {});
    };
    const forHead = (fn: ReviewFunction) => `${prefix}${fn}:${head}`;
    try {
      producer = link ? await host.issues.get(companyId, link.issueId) : null;
      if (producer && !open(producer)) return;
      if (!producer) {
        if (await store.once(companyId, `${prefix}no-producer:${head}`, now)) await fail('no_producer');
        return;
      }

      if (await store.seen(companyId, forHead('techlead')) && await store.seen(companyId, forHead('security'))) return;
      if (!await inStagingLightScope(svc, companyId, cfg, project, snap)) return;
      const evidence = await observeChangedFiles(svc, companyId, cfg, snap);
      const current = await svc.snapshotReadOnly(companyId, cfg, project, snap.repoId, snap.prId);
      if (!supports(current) || scopeOf(cfg, current, snap.repoId) || current.lastMergeSourceCommit.toLowerCase() !== head) return;

      const policy = requiredFunctions(true, evidence, stagingLightGateOf(cfg), []);
      const authorIds = new Set([producer.assigneeAgentId, ...links.map((item) => item.authorAgentId)].map((id) => id?.toLowerCase()));
      for (const fn of Object.keys(roles) as ReviewFunction[]) {
        if (!policy.required.includes(fn)) continue;
        const key = forHead(fn);
        if (!await store.once(companyId, key, now, owner, 'claimed')) continue;
        let failure = 'request_failed';
        try {
          const agent = (cfg.approval.verdictFunctions[fn] ?? []).find((id) =>
            cfg.roles.reviewerAgentIds.some((reviewer) => reviewer.toLowerCase() === id.toLowerCase()) && !authorIds.has(id.toLowerCase()));
          if (!agent) { await fail('no_reviewer', fn); continue; }
          const reviewedHead = await store.stagingReviewedHead(companyId, `${prefix}${fn}:`, head, snap, fn, agent);
          const text = requestText(snap, producer, fn, reviewedHead);
          // The host cannot condition an update on issue state and a concurrent verdict publication.
          // Keep earlier requests intact so they remain evidence for exactly the head they named.
          failure = 'create_failed';
          const parentId = producer.id;
          const issue = await host.issues.createChild(companyId, parentId, { ...text, assigneeAgentId: agent, reviewRequestOriginId: key })
            .catch(async (error: unknown) => {
              if (error instanceof ChildCreateNotSent) throw error;
              const saved = await host.issues.findReviewRequest(companyId, parentId, key);
              if (!saved) throw error;
              return saved;
            });
          failure = 'receipt_failed';
          if (!await store.noteEffect(companyId, key, 'created', issue.id, owner)) {
            await fail(failure, fn);
            continue;
          }
          await audit('created', fn);
        } catch {
          await fail(failure, fn);
        }
      }
    } catch {
      await fail('observation_failed');
    }
  }
}
