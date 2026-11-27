// Scoped, head-bound auto-complete for KippiOwl pull requests into main (ALRAA-3157, design ALRAA-3153). Three tools and one settle:
//   arm (author or operator): binds one completion to the exact head H0 of one pull request. Never completes inline. Read-only against Azure DevOps. Refused
//     while the target basis is withdrawn (target-control.ts); the shipped basis is the Board-accepted interval (ALRAA-3176).
//   cancel (the hold): armed -> cancelled. Wins only before the claim; after it, the answer is "too late" and is audited.
//   get: read-only state and the last evaluation.
//   settle (worker tick and the pull request webhook path, nothing else): for each armed request, read the live state, retire or keep it armed, claim it
//     (one statement: the request and its daily slot), read again. The call then runs the send guard after the credential is prepared and right before the
//     request leaves: the provider and issue are observed, the authority, claim, clock and reservation are decided on (decideAt), and that evaluation is
//     written as the applying audit. The mutable authority is decided on again after that audit, and the dispatch is marked only if the claim, its expiry and
//     its UTC day still hold in the same statement. After that database write the pull request is read once more from Azure DevOps (the last provider check:
//     repository, target, source and the armed head, ALRAA-3176), then the clock is read; a failed check or a stale clock clears the mark (nothing is sent).
//     Then completePr with lastMergeSourceCommit = H0 and bypassPolicy false. A 4xx (429 too) is final; 5xx,
//     408 or no answer is uncertain and never retried. The definite answer to the call is recorded on the request before any readback decides: an immediate
//     answer (completed at H0) makes the request applied; a queued answer is acknowledged only, since no provider evidence ties a queued operation to the
//     completion that follows. A readback waits for the answer of an in-flight call within a window, and otherwise reports a completion at H0 as
//     completed_unattributed.
import { AUTOCOMPLETE_FIXED, autoCompleteOf, stagingLightGateOf, type Config, type ProjectConfig } from '../config.ts';
import type { Host } from '../host.ts';
import type { Service } from '../service.ts';
import { AdoError, SendRefused } from '../ado/client.ts';
import { policyBriefs, toPrSnapshot, type AdoPullRequest } from '../ado/model.ts';
import { neutralize } from '../sanitize.ts';
import { audit, auditRequired, isAuthorAgent, ToolError, type RunCtx, type ToolOut } from '../tools/common.ts';
import { completionProblems } from '../tools/gate.ts';
import { latestVerdicts, type VerdictFact } from '../tools/approval.ts';
import { argsScopeRefusal, readiness, RESOLVED_THREAD_STATUSES, RETIRING_CODES, scopeRefusal, utcDayBounds, type ReadyFacts, type Readiness } from './model.ts';
import { scopeOf } from './scope.ts';
import { independentVerdicts, observeChangedFiles, stagingPolicyDetails } from '../gate/staging-observation.ts';
import { requiredFunctions, type ChangedFilesEvidence, type StagingPolicy } from '../gate/staging-policy.ts';
import { AutoCompleteStore, type RequestRow } from './store.ts';
import type { LinkRow } from '../store.ts';
import type { TargetControl } from './target-control.ts';

type A = Record<string, unknown>;
type PrSnap = NonNullable<Awaited<ReturnType<Service['snapshotReadOnly']>>>;
type ThreadFact = { status: string | null; comments: Array<{ commentType: string | null }> };
/** A refusal of the send guard. `release` false: the request is no longer this claim, so nothing is given back. `terminal`: the request is retired, else armed again. */
interface Refusal { code: string; terminal: boolean; release: boolean; reasons: string[]; to?: 'failed'; evaluation?: Record<string, unknown> }

export const AUTOCOMPLETE_ACTIONS = { arm: 'ado_pr_autocomplete_arm_apply', cancel: 'ado_pr_autocomplete_cancel_apply', get: 'ado_pr_autocomplete_get' } as const;
const REPO = AUTOCOMPLETE_FIXED.repository;
const BOUND_ISSUE = ['in_progress', 'in_review'];
/** An applying request that was never dispatched is given back only after this long, so a claim of this process in flight is never taken from under it. */
const UNDISPATCHED_GRACE_MS = 5 * 60_000;
/** A dispatched call whose answer is not recorded yet keeps its completion unattributed only after this long: a readback waits for the call before it decides. */
const ATTRIBUTION_WINDOW_MS = 10 * 60_000;
/** Clock slack between the plugin and Azure DevOps when a queued completion is tied to the dispatch of this call. */
const QUEUE_CLOCK_SKEW_MS = 60_000;
const lc = (x: string) => x.toLowerCase();
const has = (list: readonly string[], id: string | null | undefined) => !!id && list.some((x) => lc(x) === lc(id));
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const iso = (ms: number) => new Date(ms).toISOString();
const ms = (v: Date | string) => (v instanceof Date ? v.getTime() : Date.parse(v));
const shortHead = (h: string) => h.slice(0, 7);

/** The configured project that the fixed scope names. Undefined when it is not configured: nothing is in scope then. */
export function fixedProject(cfg: Config): ProjectConfig | undefined {
  return cfg.projects.find((p) => lc(p.name) === AUTOCOMPLETE_FIXED.project);
}

/** The route sends a completion only when the settings switch it on AND the target basis is active. Read again at every decision point. */
function routeOn(cfg: Config, control: TargetControl): boolean {
  return autoCompleteOf(cfg).enabled && control.active;
}

/**
 * The last provider check before the completion call (ALRAA-3176). One read of the pull request, read only, and nothing else is read after it: the repository,
 * the target and the source are checked with the scope rule every other read uses, the pull request must still be active, and its head must still be the armed
 * head. A returned refusal names the condition that no longer holds. A failed read throws; the caller refuses it as unreadable (fail closed).
 * The connection bookkeeping of the read is returned as `book`, not written: the caller writes it after the completion call, so no database wait sits between this
 * answer and the request.
 */
async function lastProviderCheck(svc: Service, companyId: string, cfg: Config, project: ProjectConfig, row: RequestRow): Promise<{ refusal: Refusal | null; book: () => Promise<void> }> {
  const { value: { data: pr }, book } = await svc.readBookingLater(companyId, cfg, (api) => api.getPr(project.projectId, REPO, row.pr_id));
  return { refusal: providerRefusal(svc, cfg, project, row, pr), book };
}

/** The scope, status and head rules of the last provider check, over the pull request as read. */
function providerRefusal(svc: Service, cfg: Config, project: ProjectConfig, row: RequestRow, pr: AdoPullRequest): Refusal | null {
  // The same repository and project fallbacks loadPr applies, so the scope rule sees the same names and ids.
  const snap = toPrSnapshot(cfg.organization.name, cfg.organization.hostForm, { ...pr, repository: { ...pr.repository, name: pr.repository?.name ?? REPO, project: { id: pr.repository?.project?.id ?? project.projectId, name: pr.repository?.project?.name ?? project.name } } }, 0, []);
  const scope = scopeOf(cfg, snap, row.repo_id);
  if (scope) return { code: scope, terminal: true, release: true, reasons: ['the pull request left the scope'] };
  if (!svc.repoInScope(project, snap.repoName, snap.repoId)) return { code: 'out_of_scope', terminal: true, release: true, reasons: ['the repository left the configured scope'] };
  if (snap.status !== 'active') return { code: 'not_active', terminal: true, release: true, reasons: [`the pull request is ${snap.status}`] };
  if (lc(snap.lastMergeSourceCommit) !== lc(row.head_commit)) return { code: 'head_changed', terminal: true, release: true, reasons: [`the head moved from ${shortHead(row.head_commit)} to ${shortHead(snap.lastMergeSourceCommit)}`] };
  return null;
}

async function receipt(host: Host, companyId: string, issueId: string | null, text: string): Promise<void> {
  if (!issueId) return;
  try { await host.issues.comment(companyId, issueId, text); } catch (e) { host.log.warn('auto-complete receipt not commented; the request row is the record', { error: String((e as Error)?.message ?? e).slice(0, 200) }); }
}

/** Active or pending threads with a human comment. A thread in a status that does not resolve it, or with no status, counts (fail closed). */
function blockingThreads(list: ThreadFact[]): number {
  return list.filter((t) => t.comments.some((c) => c.commentType !== 'system') && !(t.status !== null && RESOLVED_THREAD_STATUSES.has(lc(t.status)))).length;
}

/** Everything the rules read, from live state, read only: no provider write and no automatic heal. Read failures become null or false (fail closed). */
interface Observed { snap: PrSnap; evidence?: ChangedFilesEvidence; links: LinkRow[]; problems: string[]; verdicts: VerdictFact[]; threads: number | null; labels: string[] | null; policiesReadable: boolean; issue: { status: string; assigneeAgentId: string | null } | null }
async function observe(svc: Service, host: Host, companyId: string, cfg: Config, project: ProjectConfig, row: RequestRow): Promise<Observed | null> {
  const snap = await svc.snapshotReadOnly(companyId, cfg, project, REPO, row.pr_id).catch((e: unknown) => {
    if ((e as { code?: string })?.code === 'repo_not_in_scope') return null;
    throw e;
  });
  if (!snap) return null;
  const links = await svc.store.linksForObject(companyId, 'pull_request', snap.org, snap.projectId, snap.repoId, String(row.pr_id));
  const threads = await svc.read(companyId, cfg, (api) => api.threadsChecked(snap.projectId, snap.repoId, row.pr_id)).then(blockingThreads).catch(() => null);
  const labels = await svc.read(companyId, cfg, (api) => api.prLabelsChecked(snap.projectId, snap.repoId, row.pr_id)).then((ls) => ls.filter((l) => l.active).map((l) => l.name)).catch(() => null);
  // One validated policy read decides readiness and is what the audit records: its entries replace the snapshot's policy list, so the two never disagree.
  const evals = await svc.read(companyId, cfg, (api) => api.policyEvaluationsChecked(snap.projectId, snap.projectId, row.pr_id)).catch(() => null);
  if (evals) snap.policies = policyBriefs(evals, snap.lastMergeSourceCommit);
  // Verdicts are keyed by commit: the ledger is read for the armed head H0, never for another head.
  const verdicts = latestVerdicts(await svc.store.verdictsFor(companyId, snap.projectId, snap.repoId, row.pr_id, row.head_commit));
  const issueRef = row.issue_id ? await host.issues.get(companyId, row.issue_id).catch(() => null) : null;
  const issue = issueRef ? { status: issueRef.status, assigneeAgentId: issueRef.assigneeAgentId } : null;
  const problems = completionProblems(snap, cfg.review.publishStatus, cfg.review.statusGenre, cfg.review.statusName);
  const evidence = stagingLightGateOf(cfg).enabled && !scopeOf(cfg, snap, row.repo_id)
    ? await observeChangedFiles(svc, companyId, cfg, snap)
    : undefined;
  return { snap, evidence, links, problems, verdicts, threads, labels, policiesReadable: evals !== null, issue };
}

/**
 * The one link that binds this pull request to the bound issue: an exact link to that issue. A title-inferred link (confidence likely) is never a binding,
 * and neither is a link to any other issue, so an author identity on one link cannot be combined with an issue bound by another.
 */
function bindingOf(links: LinkRow[], issueId: string | null): LinkRow | null {
  if (!issueId) return null;
  return links.find((l) => l.kind === 'pull_request' && lc(l.issueId) === lc(issueId) && l.confidence === 'exact') ?? null;
}

/** Who may still have this completion sent: an operator, or the proposer that is the recorded author through the same binding link. */
function authorityOf(cfg: Config, caller: string, links: LinkRow[], issueId: string | null): { authorized: boolean; linked: boolean } {
  const operator = has(cfg.roles.operatorAgentIds, caller);
  const proposer = has(autoCompleteOf(cfg).proposerAgentIds, caller);
  const binding = bindingOf(links, issueId);
  const author = !!binding?.authorAgentId && lc(binding.authorAgentId) === lc(caller);
  return { authorized: operator || (proposer && author), linked: !!binding };
}

function policyOf(cfg: Config, row: RequestRow, o: Observed): StagingPolicy {
  return requiredFunctions(!scopeOf(cfg, o.snap, row.repo_id), o.evidence, stagingLightGateOf(cfg), autoCompleteOf(cfg).requiredVerdictFunctions);
}

function readyOf(cfg: Config, row: RequestRow, o: Observed, nowMs: number, cap: { used: number; max: number; check: boolean },
  policy = policyOf(cfg, row, o)): ReadyFacts & { policy: StagingPolicy } {
  const auth = authorityOf(cfg, row.armed_by_agent_id, o.links, row.issue_id);
  const light = policy.state !== 'legacy';
  const completionProblems = light && !o.snap.policies.some((p) => p.blocking && /build/i.test(p.name) && p.status === 'approved')
    ? [...o.problems, 'no blocking Build policy is approved on the target branch']
    : o.problems;
  return {
    nowMs, expiresAtMs: ms(row.expires_at), armedHead: row.head_commit.toLowerCase(), headNow: o.snap.lastMergeSourceCommit,
    completionProblems, verdicts: light ? independentVerdicts(o.verdicts, o.links, row.armed_by_agent_id) : o.verdicts,
    approval: cfg.approval, requiredFunctions: policy.required, armedBy: row.armed_by_agent_id,
    evidenceUnavailable: policy.state === 'incomplete' || policy.state === 'unavailable',
    evidenceHeadMoved: o.evidence?.state === 'unavailable' && o.evidence.reason === 'head_changed', policy,
    threads: o.threads, labels: o.labels, issue: o.issue, authorized: auth.authorized, linked: auth.linked, policiesReadable: o.policiesReadable,
    dailyUsed: cap.used, dailyMax: cap.max, capCheck: cap.check,
  };
}

/** What a receipt, an audit row and get show: names and ids, neutralized, never free text from Azure DevOps beyond these. */
function evaluationOf(o: Observed, policy: StagingPolicy, r: Readiness, cap: { used: number; max: number }): Record<string, unknown> {
  return {
    head: shortHead(o.snap.lastMergeSourceCommit), status: o.snap.status, draft: o.snap.isDraft,
    policies: o.snap.policies.map((p) => ({ name: neutralize(p.name).slice(0, 60), status: p.status, blocking: p.blocking })),
    verdicts: o.verdicts.map((v) => ({ function: v.fn, by: v.agentId, vote: v.vote })),
    threads: o.threads, hold: o.labels === null ? null : o.labels.some((x) => lc(x) === 'hold'), issue: o.issue?.status ?? null,
    ...(policy.state !== 'legacy' ? { requiredFunctions: policy.required, classification: stagingPolicyDetails(policy) } : {}),
    daily: cap, ready: r.ok, code: r.code, reasons: r.reasons.map((x) => neutralize(x).slice(0, 200)).slice(0, 20),
  };
}

const target = (row: Pick<RequestRow, 'pr_id' | 'head_commit'>) => ({ prId: row.pr_id, repository: REPO, project: AUTOCOMPLETE_FIXED.project, head: shortHead(row.head_commit) });

/** Arm: the author of the pull request or an operator binds one completion to its current head. Refusals are coded and audited; nothing is sent to Azure DevOps. */
export async function armAutoComplete(svc: Service, host: Host, run: RunCtx, a: A): Promise<ToolOut> {
  const cfg = await svc.cfg(run.companyId);
  const ac = autoCompleteOf(cfg);
  const prId = num(a.prId);
  const caller = run.agentId;
  const refuse = async (code: string, issueId: string | null, message: string): Promise<never> => {
    await audit(svc, host, run, AUTOCOMPLETE_ACTIONS.arm, { prId: prId ?? null, repository: str(a.repository) ?? null, project: str(a.project) ?? null }, `refused:${code}`, issueId);
    throw new ToolError(code, message);
  };
  if (!ac.enabled) return refuse('disabled', null, 'Scoped auto-complete is switched off in the plugin settings.');
  if (!svc.targetControl.active) return refuse('target_withdrawn', null, 'Scoped auto-complete is refused: its target basis is withdrawn, so no completion is armed.');
  if (!prId) throw new ToolError('bad_request', 'prId is required');
  const nameScope = argsScopeRefusal({ org: cfg.organization.name, project: str(a.project), repository: str(a.repository) });
  if (nameScope) return refuse(nameScope, null, `Out of scope. Only repository ${REPO} in project ${AUTOCOMPLETE_FIXED.project} (organization ${AUTOCOMPLETE_FIXED.org}), into ${AUTOCOMPLETE_FIXED.targetRef}, can be auto-completed.`);
  const project = fixedProject(cfg);
  if (!project) return refuse('out_of_scope', null, `The ${AUTOCOMPLETE_FIXED.project} project is not configured.`);
  const isOperator = has(cfg.roles.operatorAgentIds, caller);
  if (!isOperator && !has(ac.proposerAgentIds, caller)) return refuse('role_denied', null, 'Only an author agent listed for auto-complete, or an operator, may arm a completion.');
  // The caller must work on a bound issue: in progress or in review, assigned to the caller (the same binding as the standing policy).
  const issue = await svc.issueForRun(run.companyId, caller, str(a.issueId), run.runId).catch(() => null);
  if (!issue || !has([caller], issue.assigneeAgentId) || !BOUND_ISSUE.includes(issue.status)) return refuse('no_bound_issue', issue?.id ?? null, 'Arm from an issue you own that is in progress or in review. The issue must be assigned to you.');
  // Admission reads only: a read-only snapshot and the ledger. Nothing is written to Azure DevOps before the scope and the authority are known.
  const snap = await svc.snapshotReadOnly(run.companyId, cfg, project, REPO, prId).catch((e: unknown) => {
    if ((e as { code?: string })?.code === 'repo_not_in_scope') return null;
    throw e;
  });
  if (!snap) return refuse('out_of_scope', issue.id, `Repository ${REPO} is outside the configured scope.`);
  const links = await svc.store.linksForObject(run.companyId, 'pull_request', snap.org, snap.projectId, snap.repoId, String(prId));
  // The repository is pinned by its id as well as its name: exactly one KippiOwl in the project, and the pull request must be in it.
  const repos = await svc.read(run.companyId, cfg, (api) => api.listRepos(project.name));
  const named = repos.filter((r) => lc(r.name) === lc(REPO));
  if (named.length !== 1) return refuse('out_of_scope', issue.id, `Repository ${REPO} is not unique in the project.`);
  const scope = scopeRefusal({ org: cfg.organization.name, projectName: snap.projectName, repoName: snap.repoName, repoId: snap.repoId, pinnedRepoId: named[0]!.id, targetRef: snap.targetRef, sourceRef: snap.sourceRef, forked: !!snap.forked });
  if (scope) return refuse(scope, issue.id, 'The pull request is outside the auto-complete scope.');
  // The author is verified through the exact link to this issue; a title match is not a link, so it cannot establish authorship either.
  const binding = bindingOf(links, issue.id);
  if (!isOperator && !(binding?.authorAgentId && lc(binding.authorAgentId) === lc(caller))) return refuse('role_denied', issue.id, 'Only the recorded author agent of this pull request, linked to this issue with an exact link, or an operator, may arm it.');
  if (!binding) return refuse('no_bound_issue', issue.id, 'Link this pull request to the issue you work on (ado_link_create). A title match is not a link.');
  if (snap.status !== 'active') return refuse('not_active', issue.id, `The pull request is ${snap.status}, so there is nothing to complete.`);
  const head = snap.lastMergeSourceCommit.toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(head)) return refuse('head_unknown', issue.id, 'The pull request head could not be read.');
  const light = stagingLightGateOf(cfg);
  const evidence = light.enabled ? await observeChangedFiles(svc, run.companyId, cfg, snap) : undefined;
  const policy = requiredFunctions(true, evidence, light, ac.requiredVerdictFunctions);
  const now = host.now();
  const requestId = host.uuid();
  const expiresAt = iso(now + ac.armTtlMinutes * 60_000);
  const inserted = await new AutoCompleteStore(host.db).insertArmed({ id: requestId, companyId: run.companyId, org: cfg.organization.name, projectId: snap.projectId, repoId: snap.repoId, repoName: REPO, prId, head, targetRef: snap.targetRef, armedBy: caller, issueId: issue.id, armedAt: iso(now), expiresAt });
  if (inserted === 'already_armed') return refuse('already_armed', issue.id, 'A completion is already armed or being applied for this pull request. Cancel it, or wait for its result.');
  const gate = { requiredVerdictFunctions: policy.required, ...(light.enabled ? { classification: stagingPolicyDetails(policy) } : {}) };
  await audit(svc, host, run, AUTOCOMPLETE_ACTIONS.arm, { prId, repository: snap.repoName, project: snap.projectName, head: shortHead(head) }, 'armed', issue.id, { requestId, expiresAt, ...gate });
  await receipt(host, run.companyId, issue.id, `Auto-complete armed for ${snap.repoName} !${prId} at \`${shortHead(head)}\` (until ${expiresAt}). The plugin completes it only when every gate holds on that exact head: blocking policies approved, a ${policy.required.join(' and ')} verdict on this head from another agent, no active threads, no hold. A new push retires it.`);
  return { content: `Auto-complete armed for !${prId} at ${shortHead(head)}. It completes on a later check, never now, and only while every gate holds.`, data: { requestId, prId, state: 'armed', head, expiresAt, ...gate } };
}

/** The hold: armed -> cancelled, one conditional UPDATE. After the claim the request is being applied, so the cancel is reported too late and audited. */
export async function cancelAutoComplete(svc: Service, host: Host, run: RunCtx, a: A): Promise<ToolOut> {
  const cfg = await svc.cfg(run.companyId);
  const prId = num(a.prId);
  const reason = neutralize(String(a.reason ?? '').trim().slice(0, 300));
  if (!prId) throw new ToolError('bad_request', 'prId is required');
  if (!reason) throw new ToolError('bad_request', 'reason is required');
  const nameScope = argsScopeRefusal({ org: cfg.organization.name, project: str(a.project), repository: str(a.repository) });
  if (nameScope) { await audit(svc, host, run, AUTOCOMPLETE_ACTIONS.cancel, { prId, repository: str(a.repository) ?? null }, `refused:${nameScope}`, null); throw new ToolError(nameScope, 'Out of scope.'); }
  const caller = run.agentId; const rc = cfg.roles;
  const may = has(rc.operatorAgentIds, caller) || isAuthorAgent(cfg, caller) || has(rc.reviewerAgentIds, caller) || has(cfg.approval.approverAgentIds, caller);
  if (!may) throw new ToolError('role_denied', 'Only an operator, an author, a reviewer or an approver agent may hold a completion.');
  const store = new AutoCompleteStore(host.db);
  const row = await store.openFor(run.companyId, REPO, prId);
  if (!row) throw new ToolError('not_armed', 'No open auto-complete request for this pull request.');
  const nowIso = iso(host.now());
  if (row.state === 'armed' && await store.cancelArmed(run.companyId, row.id, nowIso, `cancelled: ${reason}`)) {
    await audit(svc, host, run, AUTOCOMPLETE_ACTIONS.cancel, target(row), 'cancelled', row.issue_id, { requestId: row.id, reason });
    await receipt(host, run.companyId, row.issue_id, `Auto-complete for ${REPO} !${prId} at \`${shortHead(row.head_commit)}\` was cancelled by the hold: ${reason}`);
    return { content: `Auto-complete for !${prId} is cancelled.`, data: { requestId: row.id, prId, state: 'cancelled' } };
  }
  await audit(svc, host, run, AUTOCOMPLETE_ACTIONS.cancel, target(row), 'refused:too_late', row.issue_id, { requestId: row.id, state: row.state, reason });
  throw new ToolError('cancel_too_late', `The completion is ${row.state}: it is already being applied or is uncertain, so the hold came too late. Its readback decides; no hold or reconcile can change an in-flight or uncertain completion.`);
}

/** Read-only: the newest request for the pull request, with its last evaluation. Operators, authors and reviewers only. */
export async function getAutoComplete(svc: Service, host: Host, run: RunCtx, a: A): Promise<ToolOut> {
  const cfg = await svc.cfg(run.companyId);
  const prId = num(a.prId);
  if (!prId) throw new ToolError('bad_request', 'prId is required');
  const nameScope = argsScopeRefusal({ org: cfg.organization.name, project: str(a.project), repository: str(a.repository) });
  if (nameScope) throw new ToolError(nameScope, 'Out of scope.');
  const caller = run.agentId;
  if (!(has(cfg.roles.operatorAgentIds, caller) || isAuthorAgent(cfg, caller) || has(cfg.roles.reviewerAgentIds, caller))) throw new ToolError('role_denied', 'Only an operator, an author or a reviewer agent may read the auto-complete state.');
  const row = await new AutoCompleteStore(host.db).latestFor(run.companyId, REPO, prId);
  if (!row) return { content: `No auto-complete request exists for !${prId}.`, data: { prId, request: null } };
  return {
    content: `Auto-complete for !${prId} is ${row.state}${row.reason_code ? ` (${neutralize(row.reason_code).slice(0, 120)})` : ''}.`,
    data: { prId, request: { requestId: row.id, state: row.state, head: row.head_commit, armedAt: iso(ms(row.armed_at)), expiresAt: iso(ms(row.expires_at)), settledAt: row.settled_at ? iso(ms(row.settled_at)) : null, mergeCommit: row.merge_commit, reasonCode: row.reason_code, evaluation: row.evaluation } },
  };
}

/**
 * Settle: every open request of the company, or only one pull request (the webhook path). Returns how many requests changed state. `given` is the
 * configuration the caller already read for this company; the configuration is read again before any call.
 */
export async function settleAutoComplete(svc: Service, host: Host, companyId: string, onlyPrId?: number, given?: Config): Promise<number> {
  const store = new AutoCompleteStore(host.db);
  const rows = await store.listOpen(companyId, onlyPrId);
  if (rows.length === 0) return 0;
  const cfg = given ?? await svc.cfg(companyId);
  // A paused company is not reconciled: nothing is read, retired or completed until it is resumed.
  if (cfg.reconcile.paused) return 0;
  let changed = 0;
  for (const row of rows) {
    try {
      const did = row.state === 'armed' ? await settleArmed(svc, host, companyId, cfg, store, row) : await readback(svc, host, companyId, cfg, store, row);
      if (did) changed++;
    } catch (e) {
      host.log.warn('auto-complete settle failed for one request; it is retried on the next observation', { request: row.id, error: String((e as Error)?.message ?? e).slice(0, 200) });
    }
  }
  return changed;
}

/**
 * A send-guard decision over the mutable facts, read after the provider and issue observation `o`. Read-only: it writes nothing, and the applying audit records
 * the evaluation it returns. The order is fixed: the link to the bound issue and the bound issue first, then the configuration, the stored claim (the same
 * claim, not dispatched), the scope, the clock, the daily reservation and the light-gate verdicts. Changes during earlier reads are visible to later reads.
 * Returns the refusal or the evaluation that authorizes the call.
 */
async function decideAt(svc: Service, host: Host, companyId: string, row: RequestRow, day: string, claimedAt: string, store: AutoCompleteStore,
  o: Observed): Promise<{ refusal: Refusal | null; evaluation: Record<string, unknown> | null }> {
  const refuse = (code: string, terminal: boolean, reason: string): { refusal: Refusal; evaluation: null } => ({ refusal: { code, terminal, release: true, reasons: [reason] }, evaluation: null });
  // 1. The authority facts, read first: the link to the bound issue, then the bound issue.
  const links = await svc.store.linksForObject(companyId, 'pull_request', o.snap.org, o.snap.projectId, o.snap.repoId, String(row.pr_id));
  const issueRef = row.issue_id ? await host.issues.get(companyId, row.issue_id).catch(() => null) : null;
  // 2. Then the configuration, the stored claim, the scope, the clock and the reservation. A release, a role change or a pause made during step 1 is seen here.
  const after = await svc.cfg(companyId);
  if (!routeOn(after, svc.targetControl)) return refuse('disabled', true, 'scoped auto-complete is switched off, or its target basis is withdrawn');
  if (after.reconcile.paused) return refuse('paused', false, 'the company reconcile is paused');
  if (!fixedProject(after)) return refuse('out_of_scope', true, `the ${AUTOCOMPLETE_FIXED.project} project is no longer configured`);
  const cur = await store.byId(companyId, row.id);
  if (!cur || cur.state !== 'applying' || cur.dispatched_at || cur.claimed_at === null || iso(ms(cur.claimed_at)) !== claimedAt) {
    return { refusal: { code: 'not_applying', terminal: false, release: false, reasons: ['the request changed before the call'] }, evaluation: null };
  }
  const scope = scopeOf(after, o.snap, cur.repo_id);
  if (scope) return refuse(scope, true, 'the pull request left the scope');
  if (o.snap.status !== 'active') return refuse('not_active', true, `the pull request is ${o.snap.status}`);
  const nowMs = host.now();
  // Expiry is terminal and comes first: a request that expired on a new day is retired.
  if (ms(cur.expires_at) <= nowMs) return refuse('expired', true, 'the armed request expired before the call');
  if (utcDayBounds(nowMs).day !== day || cur.claim_day !== day) return refuse('day_rolled', false, 'the UTC day changed after the claim: the request is armed again and counted on the new day');
  const used = await store.claimedOn(companyId, day);
  if (used < 1) return refuse('reservation_lost', true, 'the daily slot of this claim is no longer counted');
  const cap = { used, max: autoCompleteOf(after).maxCompletionsPerDay };
  const policy = policyOf(after, cur, o);
  // A same-head veto can arrive while changed files are being read or the applying audit is being written.
  const verdicts = policy.state === 'legacy' ? o.verdicts
    : latestVerdicts(await svc.store.verdictsFor(companyId, o.snap.projectId, o.snap.repoId, cur.pr_id, cur.head_commit));
  const final: Observed = { ...o, verdicts, links, issue: issueRef ? { status: issueRef.status, assigneeAgentId: issueRef.assigneeAgentId } : null };
  const facts = readyOf(after, cur, final, nowMs, { ...cap, check: false }, policy);
  const r = readiness(facts);
  const evaluation = evaluationOf(final, facts.policy, r, cap);
  if (r.ok) return { refusal: null, evaluation };
  return { refusal: { code: r.code ?? 'not_ready', terminal: !!r.code && RETIRING_CODES.has(r.code), release: true, reasons: r.reasons, evaluation }, evaluation };
}

/**
 * The definite answer of Azure DevOps to the call this plugin dispatched, or null (no answer). `immediate`: the pull request is completed at the armed head,
 * into the armed target and repository. `queued`: the pull request is still active at the armed head, and this call queued a completion, so the queue time is
 * after the dispatch and the completion options are the ones sent. A completion that is not the answer to this call is never `immediate` or `queued` here.
 */
function answerOf(pr: AdoPullRequest | undefined, row: RequestRow, dispatchedMs: number | null, sent: { mergeStrategy: string; deleteSourceBranch: boolean }): 'immediate' | 'queued' | null {
  if (!pr || dispatchedMs === null || pr.pullRequestId !== row.pr_id) return null;
  const sameHead = (pr.lastMergeSourceCommit?.commitId ?? '').toLowerCase() === row.head_commit.toLowerCase();
  const sameTarget = pr.targetRefName === AUTOCOMPLETE_FIXED.targetRef && lc(pr.repository?.id ?? '') === lc(row.repo_id);
  if (!sameHead || !sameTarget) return null;
  if (pr.status === 'completed' && /^[0-9a-f]{40}$/.test((pr.lastMergeCommit?.commitId ?? '').toLowerCase())) return 'immediate';
  const queuedAt = pr.completionQueueTime ? Date.parse(pr.completionQueueTime) : NaN;
  const opts = pr.completionOptions ?? {};
  const ours = opts.bypassPolicy === false && opts.mergeStrategy === sent.mergeStrategy && opts.deleteSourceBranch === sent.deleteSourceBranch;
  if (pr.status === 'active' && Number.isFinite(queuedAt) && queuedAt >= dispatchedMs - QUEUE_CLOCK_SKEW_MS && ours) return 'queued';
  return null;
}

/** One armed request: observe, retire or keep armed, claim, read again, then call through the send guard, and read back. */
async function settleArmed(svc: Service, host: Host, companyId: string, cfg: Config, store: AutoCompleteStore, row: RequestRow): Promise<boolean> {
  const ac = autoCompleteOf(cfg);
  const nowMs = host.now(); const nowIso = iso(nowMs);
  const runCtx: RunCtx = { companyId, agentId: row.armed_by_agent_id, runId: host.uuid() };
  const retire = async (code: string, detail: string): Promise<boolean> => {
    const moved = await store.move(companyId, row.id, ['armed'], 'retired', nowIso, { reason: code, settled: true });
    if (moved) {
      await audit(svc, host, runCtx, 'autocomplete:retired', target(row), code, row.issue_id, { detail: neutralize(detail).slice(0, 300) });
      await receipt(host, companyId, row.issue_id, `Auto-complete for ${REPO} !${row.pr_id} at \`${shortHead(row.head_commit)}\` is retired (${code}). Nothing was completed. Arm again to retry.`);
    }
    return moved;
  };
  if (!routeOn(cfg, svc.targetControl)) return retire('disabled', 'scoped auto-complete is switched off, or its target basis is withdrawn');
  if (ms(row.expires_at) <= nowMs) return retire('expired', 'the armed request expired');
  const project = fixedProject(cfg);
  if (!project) return retire('out_of_scope', `the ${AUTOCOMPLETE_FIXED.project} project is no longer configured`);
  const o = await observe(svc, host, companyId, cfg, project, row);
  if (!o) return retire('out_of_scope', 'the pull request is outside the configured scope');
  const scope = scopeOf(cfg, o.snap, row.repo_id);
  if (scope) return retire(scope, 'the pull request left the scope');
  if (o.snap.status !== 'active') return retire('not_active', `the pull request is ${o.snap.status}`);
  const bounds = utcDayBounds(nowMs);
  const cap = { used: await store.claimedOn(companyId, bounds.day), max: ac.maxCompletionsPerDay };
  const facts = readyOf(cfg, row, o, nowMs, { ...cap, check: true });
  const first = readiness(facts);
  if (!first.ok) {
    if (first.code && RETIRING_CODES.has(first.code)) return retire(first.code, first.reasons.join('; '));
    const ev = evaluationOf(o, facts.policy, first, cap);
    await store.setEvaluation(companyId, row.id, nowIso, first.code, ev, ['armed']);
    if (row.reason_code !== first.code) await audit(svc, host, runCtx, 'autocomplete:not_ready', target(row), first.code ?? 'not_ready', row.issue_id, { reasons: ev.reasons, ...(ev.classification ? { classification: ev.classification, requiredFunctions: ev.requiredFunctions } : {}) });
    return false;
  }
  // The claim: one statement takes the request and its daily slot. A loser, or a full day, changes nothing.
  if (!(await store.claim(companyId, row.id, nowIso, { day: bounds.day, max: ac.maxCompletionsPerDay }))) return false;
  // Claimed. The configuration and the provider state are read again before the call. The send guard repeats the check after its own observation, last.
  const fresh = await svc.cfg(companyId);
  const unclaim = async (to: 'armed' | 'retired', code: string, detail: string): Promise<boolean> => {
    const moved = await store.releaseUndispatched(companyId, row.id, iso(host.now()), to, code, bounds.day);
    if (moved) {
      await audit(svc, host, runCtx, to === 'retired' ? 'autocomplete:retired' : 'autocomplete:not_ready', target(row), code, row.issue_id, { stage: 'before_call', detail: neutralize(detail).slice(0, 300) });
      if (to === 'retired') await receipt(host, companyId, row.issue_id, `Auto-complete for ${REPO} !${row.pr_id} at \`${shortHead(row.head_commit)}\` is retired (${code}). Nothing was completed.`);
    }
    return moved;
  };
  if (!routeOn(fresh, svc.targetControl)) return unclaim('retired', 'disabled', 'scoped auto-complete was switched off before the call');
  if (fresh.reconcile.paused) return unclaim('armed', 'paused', 'the company reconcile is paused');
  const project2 = fixedProject(fresh);
  if (!project2) return unclaim('retired', 'out_of_scope', `the ${AUTOCOMPLETE_FIXED.project} project is no longer configured`);
  const live = await observe(svc, host, companyId, fresh, project2, row);
  if (!live) return unclaim('retired', 'out_of_scope', 'the pull request is outside the configured scope');
  const scope2 = scopeOf(fresh, live.snap, row.repo_id);
  const second: Readiness = scope2 ? { ok: false, code: scope2, reasons: ['the pull request left the scope'] } : readiness(readyOf(fresh, row, live, host.now(), { used: 0, max: 0, check: false }));
  if (!second.ok) {
    const terminal = !!second.code && RETIRING_CODES.has(second.code);
    return unclaim(terminal ? 'retired' : 'armed', second.code ?? 'not_ready', second.reasons.join('; '));
  }
  // The send guard. It runs inside the call, after the credential is prepared and right before the request leaves: it observes, reads authority, the claim and
  // the clock again, and only then writes the applying audit and marks the dispatch, both with the evaluation it decided on. A refusal is recorded as unsent.
  const state = { dispatchedMs: null as number | null, refusal: null as Refusal | null, book: null as (() => Promise<void>) | null };
  // A refusal is recorded (it becomes the unsent outcome) and thrown: the call is not made.
  const refuse = (r: Refusal): SendRefused => { state.refusal = r; return new SendRefused(r.code); };
  const unreadable = (e: unknown): Refusal => ({ code: 'guard_unreadable', terminal: false, release: true, reasons: [String((e as Error)?.message ?? e).slice(0, 200)] });
  const sendGuard = async (): Promise<void> => {
    // 1. The provider and the issue are observed first. Then the authority, the stored claim, the clock and the reservation are read (decideAt).
    let o: Observed | null;
    try { o = await observe(svc, host, companyId, fresh, project2, row); } catch (e) { throw refuse(unreadable(e)); }
    if (!o) throw refuse({ code: 'out_of_scope', terminal: true, release: true, reasons: ['the pull request is outside the configured scope'] });
    const first = await decideAt(svc, host, companyId, row, bounds.day, nowIso, store, o).catch((e: unknown) => ({ refusal: unreadable(e), evaluation: null }));
    if (first.refusal || !first.evaluation) throw refuse(first.refusal ?? unreadable(new Error('no evaluation')));
    const evaluation = first.evaluation;
    // 2. The applying audit records the evaluation that authorizes the call. If it cannot be written, nothing is sent and the request fails.
    try {
      await auditRequired(svc, host, runCtx, 'autocomplete:applying', target(row), 'applying', row.issue_id, { actor: row.armed_by_agent_id, head: row.head_commit, utc: iso(host.now()), evaluation });
    } catch (e) {
      host.log.error('auto-complete not sent: the applying audit could not be written', { request: row.id, error: String((e as Error)?.message ?? e).slice(0, 200) });
      throw refuse({ code: 'applying_audit_unwritten', terminal: true, release: true, reasons: [String((e as Error)?.message ?? e).slice(0, 200)], to: 'failed' });
    }
    await store.setEvaluation(companyId, row.id, iso(host.now()), null, evaluation, ['applying']);
    // 3. The last check, after the audit and the evaluation writes. Read the mutable authority, claim, clock and light-gate verdicts again.
    //    A failing condition is recorded as unsent; the applying row stays as the record of what was decided.
    const last = await decideAt(svc, host, companyId, row, bounds.day, nowIso, store, o).catch((e: unknown) => ({ refusal: unreadable(e), evaluation: null }));
    if (last.refusal || !last.evaluation) throw refuse(last.refusal ?? unreadable(new Error('no evaluation')));
    // 4. The dispatch mark, conditioned in its own statement on the same claim, its expiry at this instant and the reserved UTC day.
    const at = host.now();
    if (!(await store.markDispatched(companyId, row.id, iso(at), { claimedAt: nowIso, day: bounds.day }))) {
      throw refuse({ code: 'dispatch_lost', terminal: false, release: true, reasons: ['the claim, its expiry or its UTC day changed before the call'] });
    }
    // 5. The last provider check. The guard's own reads and the audit and mark writes above wait on the database, and a PR editor can move the target or the head
    //    during that time; nothing above re-reads the pull request after read 3. So the repository, target and armed head are read from Azure DevOps here, after
    //    the mark, and a failed read is refused too. Expiry and the UTC day are read last, after that read's wait, and nothing awaits between that clock read and
    //    the request leaving. A failed check or a stale clock clears the mark (nothing was sent) and is recorded as unsent. The check's connection bookkeeping is
    //    not written here: it is recorded after the call (see the finally below), so no database wait sits between the check and the request.
    let stale: Refusal | null;
    try {
      const check = await lastProviderCheck(svc, companyId, fresh, project2, row);
      state.book = check.book;
      stale = check.refusal;
    } catch (e) { stale = unreadable(e); }
    const sendMs = host.now();
    stale = stale ?? (ms(row.expires_at) <= sendMs
      ? { code: 'expired', terminal: true, release: true, reasons: ['the armed request expired while the dispatch mark was written'] }
      : utcDayBounds(sendMs).day !== bounds.day
        ? { code: 'day_rolled', terminal: false, release: true, reasons: ['the UTC day changed while the dispatch mark was written: the request is armed again and counted on the new day'] }
        : null);
    if (stale) {
      try {
        if (!(await store.undispatch(companyId, row.id, { claimedAt: nowIso, dispatchedAt: iso(at) }))) host.log.error('auto-complete: the stale dispatch mark could not be cleared', { request: row.id });
      } catch (e) {
        host.log.error('auto-complete: the stale dispatch mark could not be cleared', { request: row.id, error: String((e as Error)?.message ?? e).slice(0, 200) });
      }
      throw refuse(stale);
    }
    state.dispatchedMs = at;
  };
  // Nothing reached Azure DevOps: the refusal (or a failure before the guard, such as a credential) is recorded, and the claim is given back.
  const unsent = async (e: unknown): Promise<boolean> => {
    const r = state.refusal;
    if (r && !r.release) return true;
    const to: 'armed' | 'retired' | 'failed' = r?.to ?? (r?.terminal ? 'retired' : 'armed');
    const code = r ? r.code : `unsent:${e instanceof AdoError ? e.code : 'error'}`;
    if (r?.evaluation?.classification) await store.setEvaluation(companyId, row.id, iso(host.now()), code, r.evaluation, ['applying']);
    const moved = await store.releaseUndispatched(companyId, row.id, iso(host.now()), to, code, bounds.day);
    if (moved) {
      await audit(svc, host, runCtx, 'autocomplete:not_sent', target(row), `not_sent:${code}`, row.issue_id, { stage: 'send_guard', reasons: (r?.reasons ?? []).map((x) => neutralize(x).slice(0, 200)).slice(0, 10), ...(r?.evaluation?.classification ? { classification: r.evaluation.classification, requiredFunctions: r.evaluation.requiredFunctions } : {}) });
      if (to === 'retired') await receipt(host, companyId, row.issue_id, `Auto-complete for ${REPO} !${row.pr_id} at \`${shortHead(row.head_commit)}\` is retired (${code}). Nothing was completed.`);
    }
    return true;
  };
  const sent = { mergeStrategy: autoCompleteOf(fresh).mergeStrategy, deleteSourceBranch: autoCompleteOf(fresh).deleteSourceBranch };
  let response: AdoPullRequest | undefined;
  try {
    response = await svc.api(companyId, fresh, 'author').completePr(live.snap.projectId, live.snap.repoId, row.pr_id, row.head_commit,
      { mergeStrategy: sent.mergeStrategy, deleteSourceBranch: sent.deleteSourceBranch, transitionWorkItems: false }, sendGuard);
  } catch (e) {
    if (state.dispatchedMs === null) return unsent(e);
    const status = e instanceof AdoError ? e.status : 0;
    const definite = e instanceof AdoError && status >= 400 && status < 500 && status !== 408;
    if (definite) {
      if (await store.move(companyId, row.id, ['applying'], 'failed', iso(host.now()), { reason: `ado_refused_${status}`, settled: true })) {
        await audit(svc, host, runCtx, 'autocomplete:failed', target(row), `failed:ado_${status}`, row.issue_id);
        await receipt(host, companyId, row.issue_id, `Auto-complete for ${REPO} !${row.pr_id} at \`${shortHead(row.head_commit)}\` was refused by Azure DevOps (HTTP ${status}). Nothing was retried. Arm again after checking the pull request.`);
      }
      return true;
    }
    // No definite answer: the request may have reached Azure DevOps. It is never retried, and a readback decides.
    const code = e instanceof AdoError ? e.code : 'error';
    if (await store.move(companyId, row.id, ['applying'], 'uncertain', iso(host.now()), { reason: `ado_no_answer:${status || code}` })) {
      await audit(svc, host, runCtx, 'autocomplete:uncertain', target(row), `uncertain:${status || code}`, row.issue_id);
      await receipt(host, companyId, row.issue_id, `Auto-complete for ${REPO} !${row.pr_id} at \`${shortHead(row.head_commit)}\`: no definite answer from Azure DevOps (${status || code}). Nothing was retried; the pull request is read back on later checks.`);
    }
    return true;
  } finally {
    // The connection bookkeeping of the last provider check, written once the call has left or was refused (ALRAA-3176). It never delays the request.
    await state.book?.().catch(() => {});
  }
  // The definite answer to this call is recorded before any readback decides, so a readback that runs meanwhile waits for it (see readback).
  const answer = answerOf(response, row, state.dispatchedMs, sent);
  if (answer) await store.markAccepted(companyId, row.id, iso(host.now()), answer);
  await readback(svc, host, companyId, fresh, store, row);
  return true;
}

/**
 * Readback of an applying or uncertain request: the pull request decides, and every transition is one conditional move whose audit row or receipt is written
 * only when that move won. Completed at the armed head, and answered by this call with the completion (immediate) -> applied. Completed at the armed head
 * otherwise, including after a queued answer -> completed_unattributed, reported as the pull request's state only. Completed elsewhere, into another target or abandoned -> failed. Still
 * active -> held. A request that was never dispatched is given back after the grace period, since nothing was sent.
 */
async function readback(svc: Service, host: Host, companyId: string, cfg: Config, store: AutoCompleteStore, row: RequestRow): Promise<boolean> {
  const cur = await store.byId(companyId, row.id);
  if (!cur || (cur.state !== 'applying' && cur.state !== 'uncertain')) return false;
  const runCtx: RunCtx = { companyId, agentId: cur.armed_by_agent_id, runId: host.uuid() };
  const pr = await svc.read(companyId, cfg, (api) => api.getPr(cur.project_id, cur.repo_id, cur.pr_id)).then((r) => r.data).catch(() => null);
  if (!pr) return false;
  const nowIso = iso(host.now());
  const commit = (pr.lastMergeSourceCommit?.commitId ?? '').toLowerCase();
  const merged = (pr.lastMergeCommit?.commitId ?? '').toLowerCase();
  if (pr.status === 'completed') {
    if (commit !== cur.head_commit.toLowerCase() || !/^[0-9a-f]{40}$/.test(merged)) {
      const moved = await store.move(companyId, cur.id, ['applying', 'uncertain'], 'failed', nowIso, { reason: 'completed_other_head', settled: true });
      if (moved) await audit(svc, host, runCtx, 'autocomplete:failed', target(cur), 'failed:completed_other_head', cur.issue_id);
      return moved;
    }
    // Completed at the armed head, but into another target or repository: a person must look. Nothing is reported as success.
    const targetOk = pr.targetRefName === AUTOCOMPLETE_FIXED.targetRef && lc(pr.repository?.id ?? '') === lc(cur.repo_id);
    if (!targetOk) {
      const moved = await store.move(companyId, cur.id, ['applying', 'uncertain'], 'failed', nowIso, { reason: 'completed_wrong_target', mergeCommit: merged, settled: true });
      if (moved) {
        await audit(svc, host, runCtx, 'autocomplete:failed', target(cur), 'failed:completed_wrong_target', cur.issue_id, { mergeCommit: merged });
        await receipt(host, companyId, cur.issue_id, `Auto-complete for ${REPO} !${cur.pr_id}: the pull request is completed at \`${shortHead(cur.head_commit)}\`, but its target or repository is not the one armed. This needs a person.`);
      }
      return moved;
    }
    // Attributed only when Azure DevOps answered this request's own call with the completion at the armed head (an immediate answer). A queued answer is
    // acknowledged, not attributed: no provider evidence ties the queued operation to the completion that later lands. The move is conditioned on that answer.
    if (cur.accepted_kind === 'immediate') {
      const moved = await store.markApplied(companyId, cur.id, nowIso, merged);
      if (!moved) return false;
      try {
        await auditRequired(svc, host, runCtx, 'autocomplete:applied', target(cur), 'applied', cur.issue_id, { mergeCommit: merged, utc: nowIso, head: cur.head_commit });
      } catch (e) {
        // The applied row is the record. The receipt says the effect audit is missing, so a person can check it.
        host.log.error('auto-complete applied, but its effect audit row was not written', { request: cur.id, error: String((e as Error)?.message ?? e).slice(0, 200) });
        await receipt(host, companyId, cur.issue_id, `Auto-complete for ${REPO} !${cur.pr_id} was applied (merge ${shortHead(merged)}) and is recorded on the request, but the effect audit row could not be written (effect_audit_unrecorded).`);
        return true;
      }
      await receipt(host, companyId, cur.issue_id, `Auto-complete applied: ${REPO} !${cur.pr_id} completed at \`${shortHead(cur.head_commit)}\` (merge \`${shortHead(merged)}\`, ${nowIso}). Every gate was checked on that head before the call.`);
      return true;
    }
    // A dispatched call whose answer is not recorded yet is still in flight: that answer decides, not a readback. Within the window the readback waits. After it,
    // or once the call ended with no answer (uncertain), or when only a queued answer exists, the completion is not attributed to this request. The move is
    // conditioned on that evidence in the store, so an immediate answer recorded meanwhile wins.
    if (cur.state === 'applying' && cur.dispatched_at && !cur.accepted_at && ms(cur.dispatched_at) > host.now() - ATTRIBUTION_WINDOW_MS) return false;
    const moved = await store.markUnattributed(companyId, cur.id, nowIso, merged, iso(host.now() - ATTRIBUTION_WINDOW_MS));
    if (moved) {
      await audit(svc, host, runCtx, 'autocomplete:unattributed', target(cur), 'completed_unattributed', cur.issue_id, { mergeCommit: merged });
      await receipt(host, companyId, cur.issue_id, `Pull request ${REPO} !${cur.pr_id} is completed at \`${shortHead(cur.head_commit)}\` (merge \`${shortHead(merged)}\`). This is not attributed to auto-complete: Azure DevOps did not answer this request's call with the completion, so the completion may come from another route.`);
    }
    return moved;
  }
  if (pr.status === 'abandoned') {
    const moved = await store.move(companyId, cur.id, ['applying', 'uncertain'], 'failed', nowIso, { reason: 'abandoned', settled: true });
    if (moved) await audit(svc, host, runCtx, 'autocomplete:failed', target(cur), 'failed:abandoned', cur.issue_id);
    return moved;
  }
  // Still active: a completion may be queued, or the call may not have reached Azure DevOps. A dispatched or uncertain request is held until a readback
  // decides; nothing else releases it (no age, no queue flag and no hand decision).
  if (cur.state === 'applying' && !cur.dispatched_at && cur.claimed_at && cur.claim_day && ms(cur.claimed_at) <= host.now() - UNDISPATCHED_GRACE_MS) {
    const moved = await store.releaseUndispatched(companyId, cur.id, nowIso, 'failed', 'not_dispatched', cur.claim_day, iso(host.now() - UNDISPATCHED_GRACE_MS));
    if (moved) await audit(svc, host, runCtx, 'autocomplete:failed', target(cur), 'failed:not_dispatched', cur.issue_id);
    return moved;
  }
  return false;
}
