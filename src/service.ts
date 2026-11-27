// Core behaviour: fetch and persist ADO objects, discover links, turn changes into issue effects. No SDK imports: everything host
// related goes through the Host port so the same code runs in the worker and in tests.
import { AdoApi } from './ado/api.ts';
import { AdoClient, AdoError, type ClientRole } from './ado/client.ts';
import { RateGate } from './ado/rate.ts';
import { currentStatusState, toPrSnapshot, toWiSnapshot, type PrSnapshot, type WiSnapshot } from './ado/model.ts';
import { BOARD_ACCEPTED_INTERVAL, type TargetControl } from './autocomplete/target-control.ts';
import type { Config, ProjectConfig, Role } from './config.ts';
import { deltaEvents, prKey, snapshotChanged, type PrEvent } from './delta.ts';
import { StagingReviewRequests } from './gate/staging-review-requests.ts';
import { ChildCreateNotSent, type Host, type IssueRef } from './host.ts';
import { issueKeyFromBranch, issueKeyFromTitle } from './links.ts';
import { neutralize } from './sanitize.ts';
import { alertPayload, decideEvent, failedTasks, qaPayload, verifyDeploy } from './pipeline-events.ts';
import { pipelineEventsOf } from './config.ts';
import { prsForBuild, Store, type LinkRow, type PrRow } from './store.ts';

/** Thrown when a delivery must be retried later without releasing its claims: another delivery owns the key, or a create outcome is unknown. */
class RetryLater extends Error {}
/** How long a claim is treated as in-flight before a 'claimed' row (create never attempted) may be taken over. */
const CLAIM_GRACE_MS = 90_000;

/** The identity's own state on the pull request: `current` is active, not a draft and the same head; `vote` is null when its entry is absent. */
type OwnVote = { current: boolean; vote: number | null };
/** Outcome of one writeOwnVote. `uncertain`: a write was sent and its effect is not known (a failed zeroing that reads 0, or a failed write that could not be read back). */
type OwnWrite = { result: 'written' } | { result: 'skipped'; reason: 'head_changed' | 'vote_changed' | 'removed' } | { result: 'failed'; error: string; uncertain: boolean };
/** Outcome of one refresh of the reviewer identity's own vote. `skipped`: nothing was written. `failed` with `uncertain`: the vote may be left at 0 and must be checked by hand. */
export type ReviewerRefresh = { result: 'refreshed' } | { result: 'skipped'; reason: 'head_changed' | 'vote_changed' | 'removed' | 'not_positive' } | { result: 'failed'; error: string; uncertain: boolean };

/** How long a policy must stay stuck, measured from the first look that saw it, before the automatic heal may act. */
const STUCK_MS = 8 * 60_000;

export class ConfigError extends Error { code = 'not_configured'; }
/** The object exists but lies outside the repositories or projects selected in the settings. Never persisted, never acted on. */
export class ScopeError extends Error { code = 'repo_not_in_scope'; }
interface ClientSet { sig: string; gates: Record<Role, RateGate>; clients: Record<Role, AdoClient>; apis: Record<Role, AdoApi> }

export class Service {
  readonly host: Host;
  readonly store: Store;
  /**
   * The target basis of scoped auto-complete (ALRAA-3157, ALRAA-3176): the Board-accepted interval, active by default. Withdrawing it (set to
   * WITHDRAWN_TARGET_CONTROL) stops the route before anything is sent. The switch in the settings still decides whether the route is on at all.
   */
  targetControl: TargetControl = BOARD_ACCEPTED_INTERVAL;
  private sets = new Map<string, ClientSet>();
  private adminSets = new Map<string, { sig: string; gate: RateGate; api: AdoApi; identities: AdoApi }>();
  private stagingReviews = new StagingReviewRequests();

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
    const { value, book } = await this.readBookingLater(companyId, cfg, fn);
    await book();
    return value;
  }

  /**
   * The read of `read`, with its connection bookkeeping handed back instead of written: `book()` records it. A successful read returns before any database write,
   * so a caller that acts on the answer straight away (the completion's last provider check, ALRAA-3176) has no database wait between the answer and its request.
   * A failed read is booked before it throws, as `read` always did; the failure is then refused by the caller.
   */
  async readBookingLater<T>(companyId: string, cfg: Config, fn: (api: AdoApi) => Promise<T>): Promise<{ value: T; book: () => Promise<void> }> {
    try {
      const value = await fn(this.api(companyId, cfg, 'reviewer'));
      return { value, book: () => this.note(companyId, 'reviewer', cfg) };
    } catch (e) {
      if (e instanceof AdoError && (e.code === 'ado_auth' || e.code === 'ado_rate_limited')) {
        const reviewerFailed = () => this.note(companyId, 'reviewer', cfg, e);
        try {
          const value = await fn(this.api(companyId, cfg, 'author'));
          return { value, book: async () => { await reviewerFailed(); await this.note(companyId, 'author', cfg); } };
        } catch (e2) {
          await reviewerFailed();
          await this.note(companyId, 'author', cfg, e2);
          throw e2;
        }
      }
      throw e;
    }
  }

  /**
   * The read of `read` on the primary read identity only (ALRAA-3190 review): an authentication or rate-limit refusal is returned to the caller and the
   * author identity is never tried. The client's own idempotent GET retry is unchanged. Connection bookkeeping matches `read` for these refusals.
   */
  async readPrimary<T>(companyId: string, cfg: Config, fn: (api: AdoApi) => Promise<T>): Promise<T> {
    try {
      const value = await fn(this.api(companyId, cfg, 'reviewer'));
      await this.note(companyId, 'reviewer', cfg);
      return value;
    } catch (e) {
      if (e instanceof AdoError && (e.code === 'ado_auth' || e.code === 'ado_rate_limited')) await this.note(companyId, 'reviewer', cfg, e);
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
   * and then nothing merges. When the same head still shows that 8 minutes after the first look that saw it (see stuckClock), ask Azure DevOps to
   * evaluate it again. That only queues the policy's own validation build on the unchanged head, so reviews stay valid. At most once per policy, head and hour.
   */
  private async healStuckBuildPolicies(companyId: string, cfg: Config, project: ProjectConfig, snap: PrSnapshot): Promise<void> {
    const due = await this.stuckClock(companyId, 'buildstuck', snap, (p) => p.noBuild === true && p.blocking);
    for (const p of snap.policies) {
      if (!p.evaluationId || !due.includes(p.evaluationId)) continue;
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
   * - Same clock as healStuckBuildPolicies: active, not draft, the same head, stuck for at least 8 minutes measured from the first look that saw it (stuckClock).
   * - Once per policy, head and hour, taken before the first write.
   * - Every reviewer write goes through writeOwnVote: the pull request is read again before each attempt (same head, the identity's entry present,
   *   vote still the expected value), the PUT has transport retries off, and a failed PUT is read back before any retry. The restore needs a
   *   confirmed zeroing (the PUT answered success) and a present entry with an explicit 0; an entry that was removed is not added back.
   *   A zeroing that failed but reads 0 is not restored: a reviewer's own withdrawal also reads 0, so the vote is left for a manual check.
   *   Residual: after a confirmed zeroing, a withdrawal to 0 inside the 2 s window reads the same as our zero and is restored over; Azure DevOps
   *   gives a reviewer PUT no precondition, so only changes that read differently (a new vote, a new head, a removal) are detected and left alone.
   * - Recovery is counted only by a later policy read that shows the policy approved on the same head (countRecoveredReviewerPolicies).
   */
  private async healStuckReviewerPolicies(companyId: string, cfg: Config, project: ProjectConfig, snap: PrSnapshot): Promise<void> {
    const due = await this.stuckClock(companyId, 'reviewerstuck', snap, (p) => p.reviewerQueued === true && p.blocking);
    if (due.length === 0) return;
    const api = this.api(companyId, cfg, 'reviewer');
    let botId: string;
    try { botId = (await api.connectionData()).authenticatedUser?.id ?? ''; }
    catch (e) { this.host.log.warn('could not read the reviewer identity for a stuck reviewer policy', { pr: snap.prId, error: String((e as Error)?.message ?? e).slice(0, 160) }); return; }
    if (!botId) return;
    const mine = snap.reviewers.find((r) => (r.id ?? '').toLowerCase() === botId.toLowerCase());
    if (!mine || (mine.vote !== 5 && mine.vote !== 10)) return;
    const expectedVote: 5 | 10 = mine.vote === 10 ? 10 : 5;
    // A queued policy that shows the current head (not an empty context, ALRAA-3019) is refreshed only when the reviewer identity did not push last.
    // Checked before the once-per-hour key, so a refusal consumes nothing and the next look may still refresh.
    const onHead = new Set(snap.policies.filter((p) => p.reviewerQueuedOnHead === true && p.evaluationId && due.includes(p.evaluationId)).map((p) => p.evaluationId!));
    const pusherOk = onHead.size === 0 || await this.reviewerIsNotLastPusher(api, project, snap, botId);
    for (const p of snap.policies) {
      if (!p.evaluationId || !due.includes(p.evaluationId)) continue;
      if (onHead.has(p.evaluationId) && !pusherOk) continue;
      const nowIso = new Date(this.host.now()).toISOString();
      const key = `reviewerheal:${p.evaluationId}:${snap.lastMergeSourceCommit}:${Math.floor(this.host.now() / 3600_000)}`;
      if (!(await this.store.once(companyId, key, nowIso))) continue;
      await this.refreshReviewerVote(companyId, cfg, project, snap, botId, p.evaluationId, expectedVote);
    }
  }

  /**
   * ALRAA-3019: the identity that pushed the pull request's current head to its source branch, or null when that cannot be shown: a fork pull request
   * (its source branch is not in the target repository), a failed read, or a newest push that did not set the source ref to this head. Read only.
   * The caller writes nothing on null (fail closed).
   */
  async headPusherId(api: AdoApi, project: ProjectConfig, snap: PrSnapshot): Promise<string | null> {
    if (snap.forked) return null;
    try { return await api.headPusherId(project.projectId, snap.repoId, snap.sourceRef, snap.lastMergeSourceCommit); }
    catch (e) { this.host.log.warn('could not read the last pusher of the source branch', { pr: snap.prId, repo: snap.repoName, error: String((e as Error)?.message ?? e).slice(0, 160) }); return null; }
  }

  /** ALRAA-3019: true only when the pusher of the current head is known and is not the reviewer identity (case-insensitive). */
  private async reviewerIsNotLastPusher(api: AdoApi, project: ProjectConfig, snap: PrSnapshot, botId: string): Promise<boolean> {
    const pr = { pr: snap.prId, repo: snap.repoName };
    const pusher = await this.headPusherId(api, project, snap);
    if (!pusher) { this.host.log.info('left a queued reviewer policy on the head alone: the pusher of this head could not be shown', { ...pr }); return false; }
    if (pusher.toLowerCase() === botId.toLowerCase()) { this.host.log.info('left a queued reviewer policy on the head alone: the reviewer identity pushed this head last', { ...pr }); return false; }
    return true;
  }

  /**
   * The clock behind both heal kinds, measured from the first look that saw a policy stuck, not from the previous look. syncPr runs on every read,
   * so the previous look may be seconds old: a gap-based rule would then never fire on a pull request that is read often.
   * - `<kind>-first:<projectId>/<repoId>/<prId>:<evaluationId>:<head>` is recorded (store.once) on the first look that shows the evaluation stuck on that
   *   head. The pull request and the head are in the key, so a new head starts its own clock and two pull requests never share one.
   * - Clean-up comes from this look alone, never from the stored pull request row. Every record of this pull request that this look does not show stuck
   *   on this head is forgotten first, before anything is saved: cleared, approved, removed from the list, head changed, the pull request is not active or
   *   is a draft. So a record written by a sync whose save then failed is still removed by the next look that shows the policy clear or missing, and a
   *   later recurrence on the same head starts a new 8 minutes. Resets can only delay a heal, never bring it early.
   * - Records of a pull request that is never read again are pruned with the effect table (180 days, reconcile.ts).
   * Returns the evaluation ids stuck on this head for at least STUCK_MS as of this look. The caller still applies its own guards.
   */
  private async stuckClock(companyId: string, kind: 'buildstuck' | 'reviewerstuck', snap: PrSnapshot, isStuck: (p: PrSnapshot['policies'][number]) => boolean): Promise<string[]> {
    const head = snap.lastMergeSourceCommit;
    const eligible = snap.status === 'active' && !snap.isDraft;
    const stuckNow = eligible ? snap.policies.filter((p) => p.evaluationId && isStuck(p)).map((p) => p.evaluationId!) : [];
    const keyOf = (evaluationId: string): string => `${kind}-first:${snap.projectId}/${snap.repoId}/${snap.prId}:${evaluationId}:${head}`;
    await this.store.forgetPrefixExcept(companyId, `${kind}-first:${snap.projectId}/${snap.repoId}/${snap.prId}:`, stuckNow.map(keyOf));
    const due: string[] = [];
    const nowMs = this.host.now();
    for (const id of stuckNow) {
      const key = keyOf(id);
      const at = await this.store.storedAt(companyId, key);
      if (at === null) { await this.store.once(companyId, key, new Date(nowMs).toISOString()); continue; }
      if (nowMs - new Date(at).getTime() >= STUCK_MS) due.push(id);
    }
    return due;
  }

  /**
   * The manual refresh behind ado_pr_policy_queue_apply (kind reviewers): one zero, wait, restore of the reviewer identity's own vote on the head of
   * `snap`. `expectedVote` is the exact 5 or 10 the approved action was bound to; the refresh writes only while the vote still reads that value and
   * restores that value, never another positive vote. The caller requeues the evaluation afterwards. Same guards as the automatic path (writeOwnVote).
   * Unlike the automatic path it does not use the once-per-hour heal key and does not wait for the stuck window. It never writes another reviewer's
   * vote. Refusals and failures come back as the outcome; they are not thrown.
   */
  async refreshOwnReviewerVote(companyId: string, cfg: Config, project: ProjectConfig, snap: PrSnapshot, evaluationId: string, expectedVote: 5 | 10): Promise<ReviewerRefresh> {
    let botId: string;
    try { botId = (await this.api(companyId, cfg, 'reviewer').connectionData()).authenticatedUser?.id ?? ''; }
    catch { return { result: 'failed', error: 'the reviewer identity could not be read', uncertain: false }; }
    if (!botId) return { result: 'failed', error: 'the reviewer identity is unknown', uncertain: false };
    return this.refreshReviewerVote(companyId, cfg, project, snap, botId, evaluationId, expectedVote);
  }

  /** One refresh of the reviewer identity's own vote: 0, wait, restore. Never writes another reviewer's vote. Failures are logged and returned, not thrown. */
  private async refreshReviewerVote(companyId: string, cfg: Config, project: ProjectConfig, snap: PrSnapshot, botId: string, evaluationId: string, expectedVote: 5 | 10): Promise<ReviewerRefresh> {
    const api = this.api(companyId, cfg, 'reviewer');
    const pr = { pr: snap.prId, repo: snap.repoName };
    let before: OwnVote;
    try { before = await this.readOwnVote(api, project.projectId, snap, botId); }
    catch (e) {
      const error = String((e as Error)?.message ?? e).slice(0, 160);
      this.host.log.warn('could not re-read a stuck reviewer policy before the refresh', { ...pr, error });
      return { result: 'failed', error, uncertain: false };
    }
    if (!before.current || before.vote !== expectedVote) {
      const reason = !before.current ? 'head_changed' : before.vote === null ? 'removed' : (before.vote === 5 || before.vote === 10) ? 'vote_changed' : 'not_positive';
      this.host.log.info('skipped the reviewer refresh: the pull request or the reviewer vote changed', { ...pr, reason });
      return { result: 'skipped', reason };
    }
    const original = expectedVote;
    const zeroed = await this.writeOwnVote(api, project.projectId, snap, botId, 0, [original], false);
    if (zeroed.result === 'skipped') { this.host.log.info('skipped the reviewer refresh: the pull request or the reviewer vote changed', { ...pr, reason: zeroed.reason }); return { result: 'skipped', reason: zeroed.reason }; }
    if (zeroed.result === 'failed') {
      // Uncertain: the zeroing failed but the vote reads 0, which may be our write or a withdrawal. Nothing is restored over it.
      if (zeroed.uncertain) this.host.log.warn('the reviewer vote reads 0 after a failed refresh: the zeroing is not confirmed; the vote was NOT restored, check the reviewer vote by hand', { ...pr, vote: original, error: zeroed.error });
      else this.host.log.warn('could not refresh the reviewer vote on a stuck reviewer policy', { ...pr, error: zeroed.error });
      return { result: 'failed', error: zeroed.error, uncertain: zeroed.uncertain };
    }
    // The zeroing was accepted: record it, so a later read that shows the policy approved can be counted as a recovery.
    // Non-fatal: a failure here must not skip the restore below, because the vote must not stay at 0.
    try { await this.store.once(companyId, `reviewerheal-sent:${evaluationId}:${snap.lastMergeSourceCommit}`, new Date(this.host.now()).toISOString()); }
    catch (e) { this.host.log.warn('could not record a reviewer refresh; recovery will not be counted for it', { ...pr, error: String((e as Error)?.message ?? e).slice(0, 160) }); }
    this.host.metric('ado.policy.reviewer_refresh_sent', 1, { company: companyId });
    await (this.host.clientDeps?.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))))(2000);
    const restored = await this.writeOwnVote(api, project.projectId, snap, botId, original, [0], true);
    if (restored.result === 'written') { this.host.log.info('refreshed the reviewer vote on a stuck reviewer policy', { ...pr }); return { result: 'refreshed' }; }
    const why = restored.result === 'skipped'
      ? ({
        head_changed: 'the head changed; the vote stays 0 on the old head and needs a fresh review',
        vote_changed: 'the vote was changed by someone else in the meantime; it was left as it is',
        removed: 'the reviewer was removed from the pull request during the refresh; it was not added back',
      } as const)[restored.reason]
      : 'the state could not be read or written; check the reviewer vote by hand';
    this.host.log.warn(`reviewer vote was NOT restored after a refresh: ${why}`, { ...pr, vote: original, outcome: restored.result === 'skipped' ? restored.reason : 'failed', error: restored.result === 'failed' ? restored.error : undefined });
    return { result: 'failed', error: `the reviewer vote was NOT restored (${why})`, uncertain: true };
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
    await this.healStuckBuildPolicies(companyId, cfg, project, snap);
    await this.countRecoveredReviewerPolicies(companyId, snap, prev);
    await this.healStuckReviewerPolicies(companyId, cfg, project, snap);
    await this.store.upsertPr(companyId, snap, { nowIso, changed: snapshotChanged(prev, snap), nextReconcileAt: this.nextReconcile(cfg, snap, prId) });
    await this.discoverLinks(companyId, cfg, snap);
    const links = await this.store.linksForObject(companyId, 'pull_request', snap.org, snap.projectId, snap.repoId, String(prId));
    const events = deltaEvents(prev, snap);
    await this.applyEvents(companyId, cfg, snap, events, links, why);
    await this.stagingReviews.observe(this, companyId, cfg, project, snap, links, why);
    return { snap, prev, events, links };
  }

  /**
   * The pull request as it is now, read only: nothing is persisted and no automatic heal runs. Manual checks (ado_pr_policy_queue_apply) use this,
   * so that proposing, refusing or re-checking an action never writes a reviewer vote or a policy evaluation.
   */
  async snapshotReadOnly(companyId: string, cfg: Config, project: ProjectConfig, repo: string, prId: number): Promise<PrSnapshot> {
    const snap = await this.loadPr(companyId, cfg, project, repo, prId);
    if (!this.repoInScope(project, snap.repoName, snap.repoId)) throw new ScopeError('Repository is not in the configured scope');
    return snap;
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
    // The notifier runs only on the authenticated webhook path (ALRAA-3167 review): a tool linking a historical build, or a reconciler
    // refetch, must never file issues. `why` is `webhook:<event>` exactly on the webhook inbox path. A delivery failure propagates so
    // `drainInbox` retries the whole event (a swallowed failure would mark the event done and lose the QA assignment or the alert).
    if (why.startsWith('webhook:')) await this.deliverPipelineEvent(companyId, cfg, project, b, nowIso);
    if (!b.sourceBranch) return;
    for (const pr of await prsForBuild(this.host.db, companyId, project.projectId, b.sourceBranch)) await this.syncPr(companyId, cfg, project, pr.repoId, pr.prId, why);
  }

  /**
   * Pipeline completion notifier (ALRAA-3167, design ALRAA-3156 §5): classify the finished run and create at most one native child issue under
   * the configured parent — one QA issue per verified staging deploy (deduped per digest+build), one TechLead issue per failure or failed
   * verification (fail closed). Every failure is retried through the webhook inbox: the caller (syncBuild) rethrows so `drainInbox` re-attempts
    * the event, up to MAX_ATTEMPTS. Claims are keyed before the create and reconciled against its parent-scoped plugin origin.
    * An unresolved claim is retained even after retries exhaust. Read-only toward Azure DevOps.
   */
  /** A deferral, not a failure: the claims stay and the inbox retries the event; reconciliation resolves the effect. */
  async deliverPipelineEvent(companyId: string, cfg: Config, project: ProjectConfig, b: unknown, nowIso: string): Promise<void> {
    const pe = pipelineEventsOf(cfg);
    if (!pe.enabled) return;
    if (project.projectId.toLowerCase() !== pe.projectId.toLowerCase()) return;
    const d = decideEvent(b, pe);
    const raw = b as Record<string, unknown>;
    const defId = Number((raw.definition as Record<string, unknown> | undefined)?.id), runId = Number(raw.id), result = String(raw.result ?? '');
    if (d.kind === 'ignore') { await this.auditEvent(companyId, defId, runId, result, 'ignored', d.reason); return; }
    const parent = await this.host.issues.get(companyId, pe.parentIssueId);
    if (!parent) { this.host.log.warn('pipeline events: parent issue missing', { parentIssueId: pe.parentIssueId }); return; }
    const key = `pipeline-event:${defId}:${runId}:${result}`;
    // Every claim this delivery takes carries a unique attempt owner: a constant subsystem label identifies no
    // individual attempt, so a late outcome write from an earlier attempt could otherwise overwrite a replacement
    // claim. The noteEffect write is fenced on this token (and 'created' is terminal).
    const attemptOwner = `pipeline-event/${this.host.uuid()}`;
    const ev = {
      pipelineId: defId, runId, result,
      sourceBranch: String(raw.sourceBranch ?? ''), sourceCommit: String(raw.sourceVersion ?? ''), finishTime: String(raw.finishTime ?? ''),
    };
    const reconcileChild = (originId: string) => this.host.issues.findPipelineEventChild(companyId, pe.parentIssueId, originId);
    const owned = new Set<string>();
    const release = async () => {
      for (const k of owned) await this.store.forgetIfAt(companyId, k, nowIso, attemptOwner).catch(() => {});
    };
    // Claim protocol (ALRAA-3167 review 5). Claim rows move claimed -> create_sent -> created and are keyed by the
    // immutable plugin origin id of the child, never its mutable title or assignee.
    // - 'created' is terminal: the key never recreates and never releases.
    // - 'create_sent': a create may have committed, so an empty origin lookup (delayed visibility) is NOT proof of
    //   non-creation: the delivery defers and reconciliation resolves it; the row is never taken over.
    // - 'claimed' past the grace, after a lookup that SUCCEEDED and found no child: the claimant provably died before
    //   any create (its create_sent write failed or it never got there), so the claim may be taken over with a
    //   CAS on (at, owner). A lookup that throws defers: a read error is never positive evidence of non-creation.
    const claimOwned = async (k: string, originId: string): Promise<boolean> => {
      if (await this.store.once(companyId, k, nowIso, attemptOwner, 'claimed')) {
        owned.add(k);
        return true;
      }
      const row = await this.store.effectOf(companyId, k);
      if (!row) throw new RetryLater('claim was released; retry delivery');
      if (row.outcome === 'created') return false;
      let child: IssueRef | null;
      try { child = await reconcileChild(originId); }
      catch { throw new RetryLater('child lookup failed'); }
      if (child) {
        await this.store.noteEffect(companyId, k, 'created', child.id, row.owner).catch(() => {});
        return false;
      }
      if (row.outcome === 'create_sent' || new Date(this.host.now()).getTime() - new Date(row.at).getTime() < CLAIM_GRACE_MS)
        throw new RetryLater(`claim ${k} is held with no visible child yet`);
      if (!(await this.store.takeoverClaim(companyId, k, row.at, row.owner))) throw new RetryLater(`claim ${k} expired but was already advanced (or another contender re-took it)`);
      if (!(await this.store.once(companyId, k, nowIso, attemptOwner, 'claimed'))) throw new RetryLater(`claim ${k} re-take lost`);
      owned.add(k);
      return true;
    };
    let createMayHaveBeenSent = false;
    const issueFor = async (title: string, description: string, assigneeAgentId: string, reason: string, originId: string): Promise<void> => {
      // Mark every owned row before the create: only rows still owned by this attempt move on, so a takeover can
      // never happen behind a create that may have committed. A refused mark defers instead of creating.
      for (const k of owned) {
        if (!(await this.store.noteEffect(companyId, k, 'create_sent', undefined, attemptOwner).catch(() => false)))
          throw new RetryLater(`claim ${k} could not be marked create_sent`);
      }
      createMayHaveBeenSent = true;
      let outcome = 'created';
      let issue: IssueRef | null;
      try {
        issue = await this.host.issues.createChild(companyId, pe.parentIssueId, { title, description, assigneeAgentId, pipelineEventOriginId: originId });
      } catch (e) {
        if (e instanceof ChildCreateNotSent) { createMayHaveBeenSent = false; throw e; }
        issue = await reconcileChild(originId).catch(() => null);
        outcome = 'created_reconciled';
        if (!issue) {
          await this.auditEvent(companyId, defId, runId, result, 'create_unknown', reason).catch(() => {});
          throw new RetryLater('create outcome unknown with no visible child');
        }
      }
      for (const k of owned) {
        await this.store.noteEffect(companyId, k, 'created', issue.id, attemptOwner).catch(() => {
          this.host.log.warn('pipeline event effect note failed', { key: k });
        });
      }
      await this.auditEvent(companyId, defId, runId, result, outcome, reason, { issueId: issue.id, identifier: issue.identifier ?? '' }).catch(() => this.host.log.warn('pipeline event audit failed', { issueId: issue.id }));
    };
    try {
      if (d.kind === 'alert') {
        const timeline = await this.read(companyId, cfg, (api) => failedTasks(api, project.name, runId));
        const p = alertPayload(cfg, project.name, d.reason, ev, timeline);
        if (!(await claimOwned(key, key))) { await this.auditEvent(companyId, defId, runId, result, 'deduped', d.reason); return; }
        await issueFor(p.title, p.description, pe.techLeadAgentId, d.reason, key);
        return;
      }
      const verdict = await this.read(companyId, cfg, (api) => verifyDeploy(api, project.name, pe, { id: runId, sourceVersion: String(raw.sourceVersion ?? ''), repositoryId: String((raw.repository as Record<string, unknown> | undefined)?.id ?? ''), sourceBranch: String(raw.sourceBranch ?? '') }, d.mode, d.build140Id || null));
      if (!verdict.ok) {
        const p = alertPayload(cfg, project.name, `verification_failed:${verdict.reason}`, ev, { refused: true, tasks: [] });
        if (!(await claimOwned(key, key))) { await this.auditEvent(companyId, defId, runId, result, 'deduped', d.reason); return; }
        await issueFor(p.title, p.description, pe.techLeadAgentId, `verification_failed:${verdict.reason}`, key);
        return;
      }
      const qaKey = `pipeline-event-deploy:${verdict.digest}:${verdict.buildId}`;
      const p = qaPayload(cfg, pe, project.name, verdict, {
        deployRunId: runId, deployFinishTime: ev.finishTime,
        buildFinishTime: verdict.buildFinishTime,
        mode: d.mode,
      });
      if (!(await claimOwned(qaKey, qaKey)) || !(await claimOwned(key, qaKey))) {
        await release();
        await this.auditEvent(companyId, defId, runId, result, 'deduped', d.reason);
        return;
      }
      await issueFor(p.title, p.description, pe.qaAgentId, d.reason, qaKey);
    } catch (e) {
      if (!createMayHaveBeenSent) await release();
      await this.auditEvent(companyId, defId, runId, result, e instanceof RetryLater ? 'deferred' : 'error', d.reason).catch(() => {});
      throw e;
    }
  }

  private async auditEvent(companyId: string, pipelineId: number, runId: number, result: string, outcome: string, reason: string, issue?: { issueId: string; identifier: string }): Promise<void> {
    await this.store.audit({ id: this.host.uuid(), companyId, at: new Date(this.host.now()).toISOString(), action: 'pipeline_event', target: { pipelineId, runId, result }, outcome, detail: { reason, ...(issue ? { issueId: issue.issueId.slice(0, 100), issueIdentifier: issue.identifier.slice(0, 40) } : {}) } });
  }

  /** Resolve an issue the run is working on: explicit id, else the issue this run checked out, else the agent's single in-progress issue. */
  async issueForRun(companyId: string, agentId: string, issueId?: string, runId?: string): Promise<IssueRef | null> {
    if (issueId) return this.host.issues.get(companyId, issueId);
    if (runId) { const co = await this.host.issues.checkedOutBy(companyId, agentId, runId); if (co) return co; }
    const mine = await this.host.issues.inProgressFor(companyId, agentId);
    return mine.length === 1 ? mine[0]! : null;
  }
}
