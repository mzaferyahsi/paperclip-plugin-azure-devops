// Core behaviour: fetch and persist ADO objects, discover links, turn changes into issue effects. No SDK imports: everything host
// related goes through the Host port so the same code runs in the worker and in tests.
import { AdoApi } from './ado/api.ts';
import { AdoClient, AdoError, type ClientRole } from './ado/client.ts';
import { RateGate } from './ado/rate.ts';
import { currentStatusState, toPrSnapshot, toWiSnapshot, type PrSnapshot, type WiSnapshot } from './ado/model.ts';
import type { Config, ProjectConfig, Role } from './config.ts';
import { deltaEvents, prKey, snapshotChanged, type PrEvent } from './delta.ts';
import type { Host, IssueRef } from './host.ts';
import { issueKeyFromBranch, issueKeyFromTitle } from './links.ts';
import { neutralize } from './sanitize.ts';
import { prsForBuild, Store, type LinkRow, type PrRow } from './store.ts';

/** The identity's own state on the pull request: `current` is active, not a draft and the same head; `vote` is null when its entry is absent. */
type OwnVote = { current: boolean; vote: number | null };
/** Outcome of one writeOwnVote. `uncertain`: a write was sent and its effect is not known (a failed zeroing that reads 0, or a failed write that could not be read back). */
type OwnWrite = { result: 'written' } | { result: 'skipped'; reason: 'head_changed' | 'vote_changed' | 'removed' } | { result: 'failed'; error: string; uncertain: boolean };

export class ConfigError extends Error { code = 'not_configured'; }
/** The object exists but lies outside the repositories or projects selected in the settings. Never persisted, never acted on. */
export class ScopeError extends Error { code = 'repo_not_in_scope'; }
interface ClientSet { sig: string; gates: Record<Role, RateGate>; clients: Record<Role, AdoClient>; apis: Record<Role, AdoApi> }

export class Service {
  readonly host: Host;
  readonly store: Store;
  private sets = new Map<string, ClientSet>();
  private adminSets = new Map<string, { sig: string; gate: RateGate; api: AdoApi; identities: AdoApi }>();
  constructor(host: Host) { this.host = host; this.store = new Store(host.db); }

  async cfg(companyId: string): Promise<Config> {
    const c = await this.host.config(companyId);
    if (!c) throw new ConfigError('Azure DevOps is not configured for this company');
    return c;
  }

  /** One client set per company; rebuilt when the identity configuration changes. Rate gates survive a rebuild. */
  api(companyId: string, cfg: Config, role: Role): AdoApi {
    const sig = JSON.stringify([cfg.organization, cfg.identities]);
    let set = this.sets.get(companyId);
    if (!set || set.sig !== sig) {
      const gates = set?.gates ?? { author: new RateGate(this.host.now), reviewer: new RateGate(this.host.now) };
      const deps = (r: Role) => ({ fetch: this.host.fetch, resolveSecret: (ref: Parameters<Host['resolveSecret']>[1], path: string) => this.host.resolveSecret(companyId, ref, path), now: this.host.now, ...this.host.clientDeps });
      const clients = { author: new AdoClient('author', cfg, deps('author'), gates.author), reviewer: new AdoClient('reviewer', cfg, deps('reviewer'), gates.reviewer) };
      set = { sig, gates, clients, apis: { author: new AdoApi(clients.author), reviewer: new AdoApi(clients.reviewer) } };
      this.sets.set(companyId, set);
    }
    return set.apis[role];
  }
  /**
   * The platform administration identity. Only the platform administration tools may call this; `read` and every fallback never do.
   * Returns the organization-level API and the org-level identities API (vssps host), both bound to identities.admin.
   */
  admin(companyId: string, cfg: Config): { api: AdoApi; identities: AdoApi } {
    if (!cfg.identities.admin) throw new ConfigError('The platform administration identity is not configured (set identities.admin in the plugin settings)');
    const sig = JSON.stringify([cfg.organization, cfg.identities.admin]);
    let set = this.adminSets.get(companyId);
    if (!set || set.sig !== sig) {
      const gate = set?.gate ?? new RateGate(this.host.now);
      const deps = { fetch: this.host.fetch, resolveSecret: (ref: Parameters<Host['resolveSecret']>[1], path: string) => this.host.resolveSecret(companyId, ref, path), now: this.host.now, ...this.host.clientDeps };
      set = { sig, gate, api: new AdoApi(new AdoClient('admin' as ClientRole, cfg, deps, gate)), identities: new AdoApi(new AdoClient('admin', cfg, deps, gate, 'identities')) };
      this.adminSets.set(companyId, set);
    }
    return { api: set.api, identities: set.identities };
  }
  clientFor(companyId: string, cfg: Config, role: Role): AdoClient { this.api(companyId, cfg, role); return this.sets.get(companyId)!.clients[role]; }
  gate(companyId: string, role: Role): RateGate | undefined { return this.sets.get(companyId)?.gates[role]; }

  projectOf(cfg: Config, nameOrId?: string | null): ProjectConfig {
    if (!nameOrId) {
      if (cfg.projects.length === 1) return cfg.projects[0]!;
      throw new AdoError('ado_bad_request', 0, 'project is required: several projects are configured');
    }
    const p = cfg.projects.find((x) => x.projectId.toLowerCase() === nameOrId.toLowerCase() || x.name.toLowerCase() === nameOrId.toLowerCase());
    if (!p) throw new AdoError('not_found_or_forbidden', 0, `project "${nameOrId.slice(0, 80)}" is not in the configured scope`);
    return p;
  }
  private repoNames = new Map<string, { at: number; names: Set<string> }>();
  /** The project to use: the named one, the only one, or the one project that has a repository of that name (several projects configured). */
  async projectForRepo(companyId: string, cfg: Config, nameOrId: string | undefined, repo: string | undefined): Promise<ProjectConfig> {
    if (nameOrId || cfg.projects.length === 1 || !repo) return this.projectOf(cfg, nameOrId);
    const hits: ProjectConfig[] = [];
    for (const p of cfg.projects) {
      const key = `${companyId}:${p.projectId}`; let c = this.repoNames.get(key);
      if (!c || this.host.now() - c.at > 600_000) {
        try { c = { at: this.host.now(), names: new Set((await this.read(companyId, cfg, (api) => api.listRepos(p.projectId))).map((r) => r.name.toLowerCase())) }; this.repoNames.set(key, c); } catch { continue; }
      }
      if (c.names.has(repo.toLowerCase())) hits.push(p);
    }
    if (hits.length === 1) return hits[0]!;
    throw new AdoError('ado_bad_request', 0, hits.length ? `project is required: repository "${repo.slice(0, 80)}" exists in ${hits.map((h) => h.name).join(', ')}` : `project is required: several projects are configured (${cfg.projects.map((x) => x.name).join(', ')})`);
  }
  repoAllowed(p: ProjectConfig, repo: string): boolean {
    return p.repositories.length === 0 || p.repositories.some((r) => r.toLowerCase() === repo.toLowerCase());
  }
  /** Name or id may be listed in the settings. */
  repoInScope(p: ProjectConfig, name: string, id: string): boolean {
    return p.repositories.length === 0 || this.repoAllowed(p, name) || this.repoAllowed(p, id);
  }

  private async note(companyId: string, role: Role, cfg: Config, err?: unknown): Promise<void> {
    const nowIso = new Date(this.host.now()).toISOString();
    if (err instanceof AdoError) await this.store.setConnection(companyId, role, { authKind: cfg.identities[role].kind, ok: false, errorCode: err.code }, nowIso).catch(() => {});
    else await this.store.setConnection(companyId, role, { authKind: cfg.identities[role].kind, ok: true }, nowIso).catch(() => {});
  }

  /** Read side: the reviewer identity carries reads (spreads load across two budgets); the author identity is the fallback. */
  async read<T>(companyId: string, cfg: Config, fn: (api: AdoApi) => Promise<T>): Promise<T> {
    try {
      const out = await fn(this.api(companyId, cfg, 'reviewer'));
      await this.note(companyId, 'reviewer', cfg);
      return out;
    } catch (e) {
      if (e instanceof AdoError && (e.code === 'ado_auth' || e.code === 'ado_rate_limited')) {
        await this.note(companyId, 'reviewer', cfg, e);
        try { const out = await fn(this.api(companyId, cfg, 'author')); await this.note(companyId, 'author', cfg); return out; }
        catch (e2) { await this.note(companyId, 'author', cfg, e2); throw e2; }
      }
      throw e;
    }
  }

  async loadPr(companyId: string, cfg: Config, project: ProjectConfig, repo: string, prId: number): Promise<PrSnapshot> {
    return this.read(companyId, cfg, async (api) => {
      const { data: pr } = await api.getPr(project.projectId, repo, prId);
      const repoName = pr.repository?.name ?? repo;
      const iter = await api.iterationCount(project.projectId, repo, prId);
      const evals = pr.status === 'active' ? await api.policyEvaluations(project.projectId, project.projectId, prId) : [];
      let reviewStatus: PrSnapshot['reviewStatus'] = 'none';
      if (cfg.review.publishStatus) {
        reviewStatus = currentStatusState(await api.prStatuses(project.projectId, repo, prId), cfg.review.statusGenre, cfg.review.statusName, iter);
      }
      const snap = toPrSnapshot(cfg.organization.name, cfg.organization.hostForm, { ...pr, repository: { ...pr.repository, name: repoName, project: { id: pr.repository?.project?.id ?? project.projectId, name: pr.repository?.project?.name ?? project.name } } }, iter, evals, reviewStatus);
      if (!snap.projectId) snap.projectId = project.projectId;
      return snap;
    });
  }

  /**
   * A Build policy can sit "queued" with no build on the head (its pipeline was disabled when the pull request opened, or the queue event was lost),
   * and then nothing merges. When the same head still shows that on the next look, at least 8 minutes later, ask Azure DevOps to evaluate it again.
   * That only queues the policy's own validation build on the unchanged head, so reviews stay valid. At most once per policy, head and hour.
   */
  private async healStuckBuildPolicies(companyId: string, cfg: Config, project: ProjectConfig, snap: PrSnapshot, prev: PrRow | null): Promise<void> {
    if (snap.status !== 'active' || snap.isDraft || !prev || prev.lastMergeSourceCommit !== snap.lastMergeSourceCommit) return;
    if (this.host.now() - new Date(prev.fetchedAt).getTime() < 8 * 60_000) return;
    for (const p of snap.policies) {
      if (!p.noBuild || !p.blocking || !p.evaluationId || !prev.policies.some((x) => x.evaluationId === p.evaluationId && x.noBuild)) continue;
      const key = `policyheal:${p.evaluationId}:${snap.lastMergeSourceCommit}:${Math.floor(this.host.now() / 3600_000)}`;
      if (!(await this.store.once(companyId, key, new Date(this.host.now()).toISOString()))) continue;
      try { await this.read(companyId, cfg, (api) => api.requeuePolicyEvaluation(project.projectId, p.evaluationId!)); this.host.log.info('requeued a build policy that had no build', { pr: snap.prId, repo: snap.repoName }); this.host.metric('ado.policy.requeued', 1, { company: companyId }); }
      catch (e) { this.host.log.warn('could not requeue a build policy', { pr: snap.prId, error: String((e as Error)?.message ?? e).slice(0, 160) }); }
    }
  }

  /**
   * After a push, a "Minimum number of reviewers" policy can stay queued with an empty context although the reviewer identity already voted.
   * The board's refresh-reviewer-vote action clears it by hand: zero the vote, wait, restore it. This does the same by itself, with its safeguards:
   * - Only the reviewer identity's own positive vote (5 or 10) is touched. The identity comes from its own connectionData on each eligible sync.
   * - Same guards as healStuckBuildPolicies: active, not draft, the same head on the previous look, at least 8 minutes later, the stuck state on both looks.
   * - Once per policy, head and hour, taken before the first write.
   * - Every reviewer write goes through writeOwnVote: the pull request is read again before each attempt (same head, the identity's entry present,
   *   vote still the expected value), the PUT has transport retries off, and a failed PUT is read back before any retry. The restore needs a
   *   confirmed zeroing (the PUT answered success) and a present entry with an explicit 0; an entry that was removed is not added back.
   *   A zeroing that failed but reads 0 is not restored: a reviewer's own withdrawal also reads 0, so the vote is left for a manual check.
   *   Residual: after a confirmed zeroing, a withdrawal to 0 inside the 2 s window reads the same as our zero and is restored over; Azure DevOps
   *   gives a reviewer PUT no precondition, so only changes that read differently (a new vote, a new head, a removal) are detected and left alone.
   * - Recovery is counted only by a later policy read that shows the policy approved on the same head (countRecoveredReviewerPolicies).
   */
  private async healStuckReviewerPolicies(companyId: string, cfg: Config, project: ProjectConfig, snap: PrSnapshot, prev: PrRow | null): Promise<void> {
    if (snap.status !== 'active' || snap.isDraft || !prev || prev.lastMergeSourceCommit !== snap.lastMergeSourceCommit) return;
    if (this.host.now() - new Date(prev.fetchedAt).getTime() < 8 * 60_000) return;
    const stuck = snap.policies.filter((p) => p.reviewerQueued && p.blocking && p.evaluationId && prev.policies.some((x) => x.evaluationId === p.evaluationId && x.reviewerQueued));
    if (stuck.length === 0) return;
    const api = this.api(companyId, cfg, 'reviewer');
    let botId: string;
    try { botId = (await api.connectionData()).authenticatedUser?.id ?? ''; }
    catch (e) { this.host.log.warn('could not read the reviewer identity for a stuck reviewer policy', { pr: snap.prId, error: String((e as Error)?.message ?? e).slice(0, 160) }); return; }
    if (!botId) return;
    const mine = snap.reviewers.find((r) => (r.id ?? '').toLowerCase() === botId.toLowerCase());
    if (!mine || (mine.vote !== 5 && mine.vote !== 10)) return;
    for (const p of stuck) {
      const nowIso = new Date(this.host.now()).toISOString();
      const key = `reviewerheal:${p.evaluationId}:${snap.lastMergeSourceCommit}:${Math.floor(this.host.now() / 3600_000)}`;
      if (!(await this.store.once(companyId, key, nowIso))) continue;
      await this.refreshReviewerVote(companyId, cfg, project, snap, botId, p.evaluationId!);
    }
  }

  /** One refresh of the reviewer identity's own vote: 0, wait, restore. Never writes another reviewer's vote. Failures are logged, not thrown. */
  private async refreshReviewerVote(companyId: string, cfg: Config, project: ProjectConfig, snap: PrSnapshot, botId: string, evaluationId: string): Promise<void> {
    const api = this.api(companyId, cfg, 'reviewer');
    const pr = { pr: snap.prId, repo: snap.repoName };
    let before: OwnVote;
    try { before = await this.readOwnVote(api, project.projectId, snap, botId); }
    catch (e) { this.host.log.warn('could not re-read a stuck reviewer policy before the refresh', { ...pr, error: String((e as Error)?.message ?? e).slice(0, 160) }); return; }
    if (!before.current || (before.vote !== 5 && before.vote !== 10)) { this.host.log.info('skipped the reviewer refresh: the pull request or the reviewer vote changed', { ...pr }); return; }
    const original = before.vote;
    const zeroed = await this.writeOwnVote(api, project.projectId, snap, botId, 0, [original], false);
    if (zeroed.result === 'skipped') { this.host.log.info('skipped the reviewer refresh: the pull request or the reviewer vote changed', { ...pr, reason: zeroed.reason }); return; }
    if (zeroed.result === 'failed') {
      // Uncertain: the zeroing failed but the vote reads 0, which may be our write or a withdrawal. Nothing is restored over it.
      if (zeroed.uncertain) this.host.log.warn('the reviewer vote reads 0 after a failed refresh: the zeroing is not confirmed; the vote was NOT restored, check the reviewer vote by hand', { ...pr, vote: original, error: zeroed.error });
      else this.host.log.warn('could not refresh the reviewer vote on a stuck reviewer policy', { ...pr, error: zeroed.error });
      return;
    }
    // The zeroing was accepted: record it, so a later read that shows the policy approved can be counted as a recovery.
    // Non-fatal: a failure here must not skip the restore below, because the vote must not stay at 0.
    try { await this.store.once(companyId, `reviewerheal-sent:${evaluationId}:${snap.lastMergeSourceCommit}`, new Date(this.host.now()).toISOString()); }
    catch (e) { this.host.log.warn('could not record a reviewer refresh; recovery will not be counted for it', { ...pr, error: String((e as Error)?.message ?? e).slice(0, 160) }); }
    this.host.metric('ado.policy.reviewer_refresh_sent', 1, { company: companyId });
    await (this.host.clientDeps?.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))))(2000);
    const restored = await this.writeOwnVote(api, project.projectId, snap, botId, original, [0], true);
    if (restored.result === 'written') { this.host.log.info('refreshed the reviewer vote on a stuck reviewer policy', { ...pr }); return; }
    const why = restored.result === 'skipped'
      ? ({
        head_changed: 'the head changed; the vote stays 0 on the old head and needs a fresh review',
        vote_changed: 'the vote was changed by someone else in the meantime; it was left as it is',
        removed: 'the reviewer was removed from the pull request during the refresh; it was not added back',
      } as const)[restored.reason]
      : 'the state could not be read or written; check the reviewer vote by hand';
    this.host.log.warn(`reviewer vote was NOT restored after a refresh: ${why}`, { ...pr, vote: original, outcome: restored.result === 'skipped' ? restored.reason : 'failed', error: restored.result === 'failed' ? restored.error : undefined });
  }

  /** The pull request as Azure DevOps holds it now. `current`: active, not a draft and the same head. `vote`: the identity's own entry, null when it is not on the pull request. */
  private async readOwnVote(api: AdoApi, projectId: string, snap: PrSnapshot, botId: string): Promise<OwnVote> {
    const { data: pr } = await api.getPr(projectId, snap.repoId, snap.prId);
    const current = pr.status === 'active' && pr.isDraft !== true && (pr.lastMergeSourceCommit?.commitId ?? '') === snap.lastMergeSourceCommit;
    const entry = (pr.reviewers ?? []).find((r) => (r.id ?? '').toLowerCase() === botId.toLowerCase());
    return { current, vote: typeof entry?.vote === 'number' ? entry.vote : null };
  }

  /**
   * One write of the reviewer identity's own vote to `vote`, allowed only from one of the values in `from`.
   * Before every attempt the pull request is read again: the head must be the same, the identity's entry present and its vote in `from`.
   * The PUT is sent with transport retries off. After a failed PUT the vote is read back, and the pull request and the reviewer are checked again:
   * a changed head or a removed reviewer stops the write. A readback that shows `vote` counts as written only when `readbackProves` is set.
   * It is not set for the zeroing: a reviewer's own withdrawal also reads 0, so a failed zeroing that reads 0 is uncertain and is not restored.
   * Otherwise a write that did not land is retried after a fresh read, at most twice. A refusal that is not transient is not retried.
   * Azure DevOps gives the PUT no precondition, so a change inside the window between the read and the PUT is not prevented; the next read sees it.
   */
  private async writeOwnVote(api: AdoApi, projectId: string, snap: PrSnapshot, botId: string, vote: number, from: number[], readbackProves: boolean): Promise<OwnWrite> {
    let lastError = '';
    for (let attempt = 1; attempt <= 2; attempt++) {
      let state: OwnVote;
      try { state = await this.readOwnVote(api, projectId, snap, botId); }
      catch (e) { return { result: 'failed', error: String((e as Error)?.message ?? e).slice(0, 160), uncertain: false }; }
      if (!state.current) return { result: 'skipped', reason: 'head_changed' };
      if (state.vote === null) return { result: 'skipped', reason: 'removed' };
      if (!from.includes(state.vote)) return { result: 'skipped', reason: 'vote_changed' };
      try { await api.putReviewer(projectId, snap.repoId, snap.prId, botId, vote, { noRetry: true }); return { result: 'written' }; }
      catch (e) {
        lastError = String((e as Error)?.message ?? e).slice(0, 160);
        let after: OwnVote;
        try { after = await this.readOwnVote(api, projectId, snap, botId); }
        catch { return { result: 'failed', error: lastError, uncertain: true }; }
        if (!after.current) return { result: 'skipped', reason: 'head_changed' };
        if (after.vote === null) return { result: 'skipped', reason: 'removed' };
        if (after.vote === vote) return readbackProves ? { result: 'written' } : { result: 'failed', error: lastError, uncertain: true };
        if (!from.includes(after.vote)) return { result: 'skipped', reason: 'vote_changed' };
        if (!(e instanceof AdoError) || (e.code !== 'ado_unavailable' && e.code !== 'ado_rate_limited')) return { result: 'failed', error: lastError, uncertain: false };
      }
    }
    return { result: 'failed', error: lastError, uncertain: false };
  }

  /**
   * Counts a reviewer refresh as recovered only when a later policy read shows that the refreshed policy is approved on the same head.
   * A zeroing that was sent but not followed by this read is not a recovery. Once per policy and head.
   */
  private async countRecoveredReviewerPolicies(companyId: string, snap: PrSnapshot, prev: PrRow | null): Promise<void> {
    if (!prev || prev.lastMergeSourceCommit !== snap.lastMergeSourceCommit) return;
    const nowIso = new Date(this.host.now()).toISOString();
    for (const p of snap.policies) {
      if (!p.evaluationId || p.status !== 'approved' || !prev.policies.some((x) => x.evaluationId === p.evaluationId && x.reviewerQueued)) continue;
      if (!(await this.store.seen(companyId, `reviewerheal-sent:${p.evaluationId}:${snap.lastMergeSourceCommit}`))) continue;
      if (!(await this.store.once(companyId, `reviewerheal-recovered:${p.evaluationId}:${snap.lastMergeSourceCommit}`, nowIso))) continue;
      this.host.log.info('a stuck reviewer policy cleared after the refresh', { pr: snap.prId, repo: snap.repoName });
      this.host.metric('ado.policy.reviewer_recovered', 1, { company: companyId });
    }
  }

  private nextReconcile(cfg: Config, snap: PrSnapshot, jitterSeed: number): string | null {
    if (snap.terminal) return null;
    const minutes = snap.isDraft ? cfg.reconcile.dormantIntervalMinutes : cfg.reconcile.activeIntervalMinutes;
    const jitter = 1 + ((jitterSeed % 21) - 10) / 100;
    return new Date(this.host.now() + minutes * 60_000 * jitter).toISOString();
  }

  /** Fetch, persist, discover links, apply effects. Safe to call from webhook drain, reconciler, tools and the chip resolver. */
  async syncPr(companyId: string, cfg: Config, project: ProjectConfig, repo: string, prId: number, why: string): Promise<{ snap: PrSnapshot; prev: PrRow | null; events: PrEvent[]; links: LinkRow[] }> {
    const snap = await this.loadPr(companyId, cfg, project, repo, prId);
    if (!this.repoInScope(project, snap.repoName, snap.repoId)) throw new ScopeError('Repository is not in the configured scope');
    const prev = await this.store.getPr(companyId, snap.projectId, snap.repoId, prId);
    const nowIso = new Date(this.host.now()).toISOString();
    await this.healStuckBuildPolicies(companyId, cfg, project, snap, prev);
    await this.countRecoveredReviewerPolicies(companyId, snap, prev);
    await this.healStuckReviewerPolicies(companyId, cfg, project, snap, prev);
    await this.store.upsertPr(companyId, snap, { nowIso, changed: snapshotChanged(prev, snap), nextReconcileAt: this.nextReconcile(cfg, snap, prId) });
    await this.discoverLinks(companyId, cfg, snap);
    const links = await this.store.linksForObject(companyId, 'pull_request', snap.org, snap.projectId, snap.repoId, String(prId));
    const events = deltaEvents(prev, snap);
    await this.applyEvents(companyId, cfg, snap, events, links, why);
    return { snap, prev, events, links };
  }

  async discoverLinks(companyId: string, cfg: Config, snap: PrSnapshot): Promise<void> {
    const nowIso = new Date(this.host.now()).toISOString();
    const add = async (key: string, source: 'branch' | 'title', confidence: 'exact' | 'likely') => {
      const issue = await this.host.issues.findByIdentifier(companyId, key);
      if (!issue) return;
      await this.store.addLink({ id: this.host.uuid(), companyId, issueId: issue.id, kind: 'pull_request', org: snap.org, projectId: snap.projectId, repoId: snap.repoId, externalId: String(snap.prId), source, confidence }, nowIso);
    };
    if (cfg.links.autoLinkFromBranch) { const b = issueKeyFromBranch(snap.sourceRef, cfg.links); if (b) await add(b.key, 'branch', 'exact'); }
    if (cfg.links.autoLinkFromTitle) { const t = issueKeyFromTitle(snap.title, cfg.links); if (t) await add(t, 'title', 'likely'); }
  }

  /** Writes that change issue state or wake an agent need an exact link; a title token alone only earns a comment. */
  async applyEvents(companyId: string, cfg: Config, snap: PrSnapshot, events: PrEvent[], links: LinkRow[], why: string): Promise<void> {
    const nowIso = new Date(this.host.now()).toISOString();
    const pk = prKey(snap);
    const label = `!${snap.prId} (${snap.repoName})`;
    const title = neutralize(snap.title.slice(0, 120));
    for (const ev of events) {
      if (ev.type === 'iteration') {
        // A pull request seen for the first time keeps a review status that already exists; a new push resets it.
        // Only pull requests tied to a Paperclip issue get a review status: unrelated pull requests in the same repositories are left alone.
        if (cfg.review.publishStatus && links.length > 0 && !snap.isDraft && !(ev.first && snap.reviewStatus !== 'none') && await this.store.once(companyId, `pr:${pk}:status-pending:${ev.iteration}:${snap.lastMergeSourceCommit}`, nowIso)) {
          try { await this.api(companyId, cfg, 'reviewer').postStatus(snap.projectId, snap.repoId, snap.prId, { state: 'pending', description: 'Awaiting Paperclip review', genre: cfg.review.statusGenre, name: cfg.review.statusName, iterationId: ev.iteration }); }
          catch (e) { await this.store.forget(companyId, `pr:${pk}:status-pending:${ev.iteration}:${snap.lastMergeSourceCommit}`); this.host.log.warn('could not publish pending review status', { code: (e as AdoError).code }); }
        }
        if (ev.iteration > 1) await this.tell(companyId, links, `pr:${pk}:iter:${ev.iteration}`, `Azure DevOps pull request ${label} has a new iteration (${ev.iteration}) and is ready for review: ${snap.url}`, null, nowIso);
        continue;
      }
      if (ev.type === 'build_failed') {
        await this.tell(companyId, links, `pr:${pk}:policy:${neutralize(ev.policy)}:${snap.lastMergeSourceCommit}`, `Check "${neutralize(ev.policy.slice(0, 80))}" failed on ${label}: ${snap.url}`, 'ado_build_failed', nowIso);
      } else if (ev.type === 'conflicts') {
        await this.tell(companyId, links, `pr:${pk}:conflicts:${snap.lastMergeSourceCommit}`, `${label} has merge conflicts with ${snap.targetRef.replace('refs/heads/', '')}: ${snap.url}`, 'ado_pr_conflicts', nowIso);
      } else if (ev.type === 'changes_requested') {
        await this.tell(companyId, links, `pr:${pk}:changes:${ev.reviewer}:${snap.lastMergeSourceCommit}`, `${neutralize(ev.reviewer.slice(0, 60))} requested changes on ${label}: ${snap.url}`, 'ado_pr_changes_requested', nowIso);
      } else if (ev.type === 'abandoned') {
        await this.tell(companyId, links, `pr:${pk}:abandoned`, `${label} was abandoned: ${snap.url}`, null, nowIso);
      } else if (ev.type === 'completed') {
        const sha = snap.lastMergeCommit.slice(0, 7);
        await this.tell(companyId, links, `pr:${pk}:completed`, `${label} "${title}" was completed into ${snap.targetRef.replace('refs/heads/', '')}${sha ? ` (commit ${sha})` : ''}: ${snap.url}`, 'ado_pr_completed', nowIso);
        await this.progressIssues(companyId, links, pk, nowIso);
      }
    }
    void why;
  }

  private async tell(companyId: string, links: LinkRow[], key: string, text: string, wakeReason: string | null, nowIso: string): Promise<void> {
    for (const l of links) {
      const k = `${key}:issue:${l.issueId}`;
      if (!(await this.store.once(companyId, k, nowIso))) continue;
      const issue = await this.host.issues.get(companyId, l.issueId);
      if (!issue || ['done', 'cancelled'].includes(issue.status)) continue;
      try { await this.host.issues.comment(companyId, l.issueId, text); }
      catch (e) { await this.store.forget(companyId, k); this.host.log.warn('issue comment failed', { error: String(e) }); continue; }
      if (wakeReason && l.confidence === 'exact' && issue.assigneeAgentId && !['done', 'cancelled', 'blocked', 'backlog'].includes(issue.status)) {
        await this.host.issues.wake(companyId, l.issueId, wakeReason, `ado:${k}`).catch((e: unknown) => this.host.log.warn('wake refused', { error: String(e) }));
      }
    }
  }

  /** A merge moves an in-progress issue to in_review, never to done: the acceptance flow decides done. Only the issue's first PR link counts. */
  private async progressIssues(companyId: string, links: LinkRow[], pk: string, nowIso: string): Promise<void> {
    for (const l of links) {
      if (l.confidence !== 'exact') continue;
      const issue = await this.host.issues.get(companyId, l.issueId);
      if (!issue || issue.status !== 'in_progress') continue;
      const prLinks = await this.store.linksForIssue(companyId, l.issueId);
      const primary = prLinks.find((x) => x.kind === 'pull_request');
      if (!primary || primary.id !== l.id) continue;
      if (!(await this.store.once(companyId, `pr:${pk}:progress:${l.issueId}`, nowIso))) continue;
      await this.host.issues.setStatus(companyId, l.issueId, 'in_review').catch((e: unknown) => this.host.log.warn('status change refused', { error: String(e) }));
    }
  }

  async loadWorkItem(companyId: string, cfg: Config, project: ProjectConfig, id: number): Promise<WiSnapshot> {
    return this.read(companyId, cfg, async (api) => {
      const wi = await api.getWorkItem(id);
      const type = String(wi.fields?.['System.WorkItemType'] ?? '');
      const state = String(wi.fields?.['System.State'] ?? '');
      const cat = type && state ? await api.workItemStateCategory(project.projectId, type, state).catch(() => 'Unknown') : 'Unknown';
      // The work item endpoint is organisation wide: stay inside the selected project.
      if (String(wi.fields?.['System.TeamProject'] ?? '').toLowerCase() !== project.name.toLowerCase()) throw new AdoError('not_found_or_forbidden', 404, 'Work item is not in the selected project');
      const snap = toWiSnapshot(cfg.organization.name, cfg.organization.hostForm, wi, cat);
      snap.projectId = project.projectId;
      return snap;
    });
  }
  async syncWorkItem(companyId: string, cfg: Config, project: ProjectConfig, id: number): Promise<WiSnapshot> {
    const snap = await this.loadWorkItem(companyId, cfg, project, id);
    const nowIso = new Date(this.host.now()).toISOString();
    await this.store.upsertWi(companyId, snap, nowIso, snap.terminal ? null : new Date(this.host.now() + 60 * 60_000).toISOString());
    return snap;
  }

  /** Build finished: store it and refresh the open PRs it belongs to, which turns a failed required build into the usual PR effects. */
  async syncBuild(companyId: string, cfg: Config, project: ProjectConfig, buildId: number, why: string): Promise<void> {
    const b = await this.read(companyId, cfg, (api) => api.getBuild(project.projectId, buildId));
    const nowIso = new Date(this.host.now()).toISOString();
    await this.store.upsertBuild(companyId, { org: cfg.organization.name, projectId: project.projectId, buildId, pipelineId: b.definition?.id, webUrl: b._links?.web?.href, status: b.status, result: b.result, sourceBranch: b.sourceBranch, sourceVersion: b.sourceVersion, reason: b.reason, finishedAt: b.finishTime ?? null }, nowIso);
    if (!b.sourceBranch) return;
    for (const pr of await prsForBuild(this.host.db, companyId, project.projectId, b.sourceBranch)) await this.syncPr(companyId, cfg, project, pr.repoId, pr.prId, why);
  }

  /** Resolve an issue the run is working on: explicit id, else the issue this run checked out, else the agent's single in-progress issue. */
  async issueForRun(companyId: string, agentId: string, issueId?: string, runId?: string): Promise<IssueRef | null> {
    if (issueId) return this.host.issues.get(companyId, issueId);
    if (runId) { const co = await this.host.issues.checkedOutBy(companyId, agentId, runId); if (co) return co; }
    const mine = await this.host.issues.inProgressFor(companyId, agentId);
    return mine.length === 1 ? mine[0]! : null;
  }
}
