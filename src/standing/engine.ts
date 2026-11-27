// Standing approval engine (ALRAA-3117). Five jobs:
//   activation: a listed person accepts one card on the grant issue; only then does a revision become active.
//   observe: every configuration observation (a change event, and each worker tick) advances the persisted configuration generation when the switch, the policy
//            or the scope changed, and retires every open grant of an earlier generation, including when the block was removed.
//   propose (gate, when the run is proposed): decide one run. On a match, write the approval evidence, claim the daily slot and the pipeline lease, then the
//            dispatchable action. Nothing is queued here.
//   apply (worker settle, through the gate with actionId): check everything again against live state, claim the action, observe the configuration again, then
//            write the queue_started evidence in one statement that checks the authority on the host and the database clock when it runs, check the same authority
//            once more just before the request leaves (after the credential is prepared), queue at the pinned pipeline version, and record the outcome before the
//            action row is closed. Only the call that wins the claim writes a terminal result. A replay never queues again; it reports the recorded run.
//   The daily cap is the UTC day of the slot. An approval whose day has ended is refused at apply.
import { STANDING_FIXED, type Config } from '../config.ts';
import type { Host } from '../host.ts';
import type { Service } from '../service.ts';
import { AdoError, SendRefused } from '../ado/client.ts';
import { runBody } from '../ado/api.ts';
import { ARTIFACT, parseProvenance, parseRunReadback, type RunFacts } from '../bundle/model.ts';
import { neutralize } from '../sanitize.ts';
import { NS } from '../namespace.ts';
import { hashArgs } from '../tools/gate.ts';
import { audit, auditRequired, identityId, type RunCtx, type ToolOut } from '../tools/common.ts';
import { StandingStore, type DispatchRow, type MatchRow } from './store.ts';
import { cheapChecks, evaluateStandingRun, normalizeBranch, scopeHashOf, scopeOf, type LiveFacts, type Revision, type StandingRequest, type StandingScope } from './model.ts';

const ACTION_TTL_MS = 3600_000;
const FILES = ['image-reference.txt', 'source-commit.txt', 'build-id.txt'];
const lc = (s: string) => s.toLowerCase();
const now = (host: Host) => new Date(host.now()).toISOString();
const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
// The final authority read (ALRAA-3117 iteration 5) answers at its own database time, and the answer reaches this worker later. Its validity is judged again on the host
// clock after it returns: the window and the UTC day must still hold this far ahead (the two clocks may differ), and a read that took longer than the bound is refused.
const AUTHORITY_CLOCK_MARGIN_MS = 5_000;
const AUTHORITY_RESULT_MAX_MS = 2_000;
const approverIdsOf = (cfg: Config): string[] => [...cfg.approval.approverAgentIds, ...cfg.platformAdmin.deployApproval.approverAgentIds].map(lc);

/** The inputs of one run, exactly as the queue call sends them. The preview takes the same body, so the expansion checked is the one queued. */
export interface RunInputs { branch: string; commit: string; parameters: Record<string, string> }

/** The live Azure DevOps reads of the standing policy. Every read uses the admin identity, except the queue, which the gate does with the author. */
export interface StandingPort {
  authorId(): Promise<string>;
  mainState(commit: string): Promise<{ contains: boolean; behind: number }>;
  run(runId: number): Promise<RunFacts | null>;
  provenance(buildId: number): Promise<Record<string, string> | null>;
  /** The latest revision of the pipeline definition (the pipeline `revision`). Null when unreadable. */
  pipelineRevision(pipelineId: number): Promise<number | null>;
  /** The expanded YAML of one run of these inputs, at this pinned pipeline version. Nothing is queued. Null when unreadable. */
  preview(pipelineId: number, inputs: RunInputs, pipelineVersion: number): Promise<string | null>;
  /** The id of the environment with this name in the project. Null when absent, ambiguous or unreadable. */
  environmentId(name: string): Promise<number | null>;
}

export function standingPort(svc: Service, companyId: string, cfg: Config): StandingPort {
  const sa = cfg.platformAdmin.deployApproval.standingApproval;
  const project = cfg.projects.find((p) => p.projectId.toLowerCase() === sa.projectId.toLowerCase());
  if (!project) throw new Error('standing approval project is not configured');
  const admin = () => svc.admin(companyId, cfg).api;
  let repo: string | null = null;
  const repoId = async () => (repo ??= (await admin().getBuildDefinition(project.name, sa.buildPipelineId)).repository?.id ?? '');
  return {
    authorId: () => identityId(svc, companyId, cfg, 'author'),
    async mainState(commit) {
      const r = await admin().commitVsBranch(project.name, await repoId(), commit, 'refs/heads/main');
      if (!Number.isFinite(r.ahead) || !Number.isFinite(r.behind)) throw new Error('main state unreadable');
      return { contains: r.behind === 0, behind: r.ahead };
    },
    async run(runId) {
      try { return parseRunReadback(await admin().getBuildRaw(project.name, runId)); } catch (e) { if ((e as { code?: string })?.code === 'not_found_or_forbidden') return null; throw e; }
    },
    async provenance(buildId) {
      const arts = await admin().buildArtifactsRaw(project.name, buildId);
      const mine = arts.filter((a) => a?.name === ARTIFACT);
      if (mine.length !== 1) return null;
      const a = mine[0]!; const data = String(a.resource?.data ?? '');
      const m = /^#\/(\d{1,15})\//.exec(data);
      if (a.resource?.type !== 'Container' || !m) return null;
      const out: Record<string, string> = {};
      for (const f of FILES) out[f] = await admin().containerFileText(Number(m[1]), `${ARTIFACT}/${f}`, 1000);
      return out;
    },
    async pipelineRevision(pipelineId) {
      const p = await admin().pipelineRevision(project.projectId, pipelineId).catch(() => null);
      const rev = p?.revision;
      return typeof rev === 'number' && Number.isSafeInteger(rev) && rev > 0 ? rev : null;
    },
    async preview(pipelineId, inputs, pipelineVersion) {
      // The queue call sends runBody at the same pipelineVersion; the preview does too, so both name the same project, ref, commit, parameters and version.
      const r = await admin().previewPipeline(project.projectId, pipelineId, { ...runBody(inputs.branch, inputs.parameters, inputs.commit), previewRun: true }, pipelineVersion);
      return typeof r?.finalYaml === 'string' ? r.finalYaml : null;
    },
    async environmentId(name) {
      const hits = (await admin().environments(project.projectId, name)).filter((x) => lc(String(x.name ?? '')) === lc(name));
      return hits.length === 1 && Number.isSafeInteger(hits[0]!.id) && hits[0]!.id > 0 ? hits[0]!.id : null;
    },
  };
}

/** Seam for tests: the live port. */
export const standingHooks = { port: standingPort };

/** A proposed run as the gate received it. Parameters stay `unknown` until checked here. */
export interface RawRequest {
  projectId: string; projectName: string; pipelineId: number; branch: string; commit: string | undefined; parameters: unknown; initiatorIsApprover: boolean;
  /** The issue the run is bound to, as the gate verified it; null when the run has no single checked-out issue. */
  issue: { id: string; assigneeAgentId?: string | null; status?: string } | null;
}
export type Decision =
  | { kind: 'off' }
  | { kind: 'refused'; code: string; policyId: string; revision: number | null }
  | { kind: 'match'; rev: Revision; scope: StandingScope; request: StandingRequest; definitionRevision: number; buildId: number | null; generation: number };

const sameText = (a: string, b: string) => lc(a) === lc(b);
const isUniqueViolation = (e: unknown): boolean => (e as { code?: string })?.code === '23505' || /duplicate key/i.test(String((e as Error)?.message ?? ''));

/** One refusal, recorded on the match table and in the audit with the policy evidence. */
async function recordRefusal(svc: Service, host: Host, run: RunCtx, o: { policyId: string; revision: number | null; configHash: string; scope: StandingScope; pipelineId: number; issueId: string | null; actionId: string | null; code: string; args: Record<string, unknown> }): Promise<void> {
  await new StandingStore(host.db).recordMatch({ companyId: run.companyId, policyId: o.policyId, revision: o.revision, configHash: o.configHash, initiatorAgentId: run.agentId, issueId: o.issueId, actionId: o.actionId, pipelineId: o.pipelineId, adoRunId: null, buildId: null, scope: o.scope, expiresAt: o.scope.expiresAt, outcome: 'refused', refusalCode: o.code, at: now(host) } satisfies MatchRow);
  await audit(svc, host, run, 'ado_pipeline_run_create', { ...o.args, policyId: o.policyId, revision: o.revision, configHash: o.configHash, actionId: o.actionId }, `standing:refused:${o.code}`, o.issueId);
}

/** A comment is a receipt, not the record: the ledger row and the match row are written first. A failed comment is logged, never hidden. */
async function receipt(host: Host, companyId: string, issueId: string, text: string): Promise<void> {
  try { await host.issues.comment(companyId, issueId, text); } catch (e) { host.log.warn('standing receipt not commented; the ledger rows are the record', { error: String((e as Error)?.message ?? e).slice(0, 200) }); }
}

/** Retire an active or pending revision. Append-only: a new `revoked` row, never an edit. */
async function retire(store: StandingStore, companyId: string, prev: Revision, reason: string, nowIso: string, generation: number): Promise<Revision> {
  return store.append(companyId, prev, { policyId: prev.policyId, configHash: prev.configHash, state: 'revoked', scope: prev.scope, grantRef: prev.grantRef, interactionId: prev.interactionId, approvedByUserId: prev.approvedByUserId, approvedAt: prev.approvedAt, notBefore: prev.notBefore, expiresAt: prev.expiresAt, configGeneration: generation, revokedBy: 'config', revokedReason: reason.slice(0, 300) }, nowIso);
}

/** The fingerprint of the configuration as the standing route sees it: the switch, the policy and the scope hash. A disabled or removed block is `off`. */
const fingerprintOf = (cfg: Config): string => {
  const sa = cfg.platformAdmin.deployApproval.standingApproval;
  return sa.enabled && sa.policyId ? `on:${sa.policyId}:${scopeHashOf(scopeOf(cfg))}` : 'off';
};

/**
 * Observe the configuration (ALRAA-3117 round 2). A change of the fingerprint starts the next persisted generation, and then every open revision that is not
 * of this generation, or no longer matches the configured policy, is retired. Switching off, removing the block and replacing the policy all retire the grant,
 * even when the new configuration names no policy. A restored configuration cannot revive a retired grant: it is a new generation and a new card. Returns the
 * current generation.
 */
export async function observeConfig(store: StandingStore, host: Host, companyId: string, cfg: Config): Promise<number> {
  const nowIso = now(host);
  const sa = cfg.platformAdmin.deployApproval.standingApproval;
  const hash = scopeHashOf(scopeOf(cfg));
  const generation = await store.observeGeneration(companyId, fingerprintOf(cfg), nowIso);
  for (const rev of await store.openRevisions(companyId)) {
    const configured = sa.enabled && !!sa.policyId && rev.policyId === sa.policyId && rev.configHash === hash;
    if (configured && rev.configGeneration === generation) continue;
    const reason = !sa.enabled || !sa.policyId ? 'policy switched off or removed' : rev.policyId !== sa.policyId ? 'policy replaced' : rev.configHash !== hash ? 'configuration changed' : 'configuration generation changed';
    try { await retire(store, companyId, rev, reason, nowIso, generation); } catch (e) { if (!isUniqueViolation(e)) throw e; } // another writer retired it first
  }
  return generation;
}

/** Observe the configuration now (worker tick and configuration-change event). */
export async function reconcileStanding(svc: Service, host: Host, companyId: string, given?: Config): Promise<void> {
  const cfg = given ?? await svc.cfg(companyId);
  await observeConfig(new StandingStore(host.db), host, companyId, cfg);
}

/**
 * Which revision decides now. Only the newest revision counts, and only in the generation it was written in. A new configuration never activates by itself: it
 * posts one human-only card on the grant issue and waits. Only an accepted card, resolved by a listed person and never by an agent, makes a revision active.
 */
async function activeRevision(svc: Service, host: Host, run: RunCtx, cfg: Config, scope: StandingScope, store: StandingStore, nowIso: string, gen: number): Promise<{ rev: Revision } | { refusal: string; revision: number | null }> {
  const sa = cfg.platformAdmin.deployApproval.standingApproval; const hash = scopeHashOf(scope);
  const latest = await store.latest(run.companyId, sa.policyId);
  const sameGen = latest?.configGeneration === gen;
  if (latest?.state === 'active' && latest.configHash === hash && sameGen) return { rev: latest };
  if (latest?.state === 'pending' && latest.configHash === hash && sameGen && latest.interactionId) {
    const i = await host.issues.interaction(run.companyId, sa.grantIssueId, latest.interactionId);
    if (!i) { await store.append(run.companyId, latest, { ...rowOf(latest, gen), state: 'rejected', revokedReason: 'activation card missing' }, nowIso); return { refusal: 'activation_card_missing', revision: latest.revision + 1 }; }
    if (i.status === 'pending' || i.outcome == null) return { refusal: 'activation_pending', revision: latest.revision };
    const accepted = i.outcome === 'accepted' && !i.resolvedByAgentId && !!i.resolvedByUserId && sa.approverUserIds.includes(i.resolvedByUserId);
    if (accepted) {
      const rev = await store.append(run.companyId, latest, { ...rowOf(latest, gen), state: 'active', interactionId: latest.interactionId, approvedByUserId: i.resolvedByUserId, approvedAt: nowIso }, nowIso);
      await host.issues.comment(run.companyId, sa.grantIssueId, `Standing approval \`${sa.policyId}\` revision ${rev.revision} is active, activated by a person on the card (grant ${neutralize(scope.grantRef)}).`).catch(() => {});
      return { rev };
    }
    await store.append(run.companyId, latest, { ...rowOf(latest, gen), state: 'rejected', revokedReason: `card ${i.outcome ?? 'ended'}` }, nowIso);
    return { refusal: 'activation_rejected', revision: latest.revision + 1 };
  }
  if (latest?.state === 'rejected' && latest.configHash === hash && sameGen) return { refusal: 'activation_rejected', revision: latest.revision };
  let base = latest;
  if (latest?.state === 'active') base = await retire(store, run.companyId, latest, 'configuration changed', nowIso, gen);
  const next = (base?.revision ?? 0) + 1;
  // The card shows the whole scope the person is accepting: organization, project, pipelines, environment and its id, image repository, grant and caps.
  const details = [
    `Standing approval \`${neutralize(scope.policyId)}\` for KippiOwl staging. The scope is fixed in the plugin code, and this card names all of it.`, '',
    `- Organization ${neutralize(scope.org)}, project ${neutralize(scope.projectName)} only, branch main only.`,
    `- Build pipeline ${scope.buildPipelineId} and deploy pipeline ${scope.deployPipelineId} only.`,
    `- Environment ${neutralize(scope.environment)} (id ${scope.environmentId}) only. Image repository ${neutralize(scope.imageRepository)}.`,
    `- Proposers (operator agents): ${scope.proposerAgentIds.join(', ')}. People who may accept this card: ${scope.approverUserIds.length} listed.`,
    `- Valid from ${scope.notBefore} until ${scope.expiresAt}; at most ${scope.maxRunsPerDay} runs per UTC day; commit at most ${scope.maxCommitsBehind} commits behind main.`,
    `- Grant ${neutralize(scope.grantRef)} on issue ${scope.grantIssueId}. Scope hash ${hash.slice(0, 12)}.`, '',
    'If you accept, matching runs are queued without an approver card until the window ends or the policy is switched off. If you reject, nothing changes and each run still needs an approver.',
  ].join('\n');
  const card = await host.issues.requestConfirmation(run.companyId, sa.grantIssueId, {
    prompt: `Activate standing approval ${neutralize(scope.policyId)}? Only a listed person can accept.`, detailsMarkdown: details, acceptLabel: 'Activate', rejectLabel: 'Reject',
    idempotencyKey: `standing:${scope.policyId}:${hash}:${gen}:${next}`.slice(0, 250), humanOnly: true,
  }).catch(() => null);
  if (!card) return { refusal: 'activation_card_failed', revision: next };
  await store.append(run.companyId, base, { policyId: sa.policyId, configHash: hash, state: 'pending', scope, grantRef: scope.grantRef, interactionId: card.id, approvedByUserId: null, approvedAt: null, notBefore: scope.notBefore, expiresAt: scope.expiresAt, configGeneration: gen }, nowIso);
  return { refusal: 'activation_requested', revision: next };
}

function rowOf(r: Revision, gen: number) {
  return { policyId: r.policyId, configHash: r.configHash, scope: r.scope, grantRef: r.grantRef, interactionId: r.interactionId, approvedByUserId: r.approvedByUserId, approvedAt: r.approvedAt, notBefore: r.notBefore, expiresAt: r.expiresAt, configGeneration: gen };
}

/**
 * Live reads for one request. Called only after the cheap checks pass, so an out-of-scope request costs no ADO call. `pinned` is the pipeline version an approved
 * action was checked at: the preview reads that version, so the expansion checked is the one the pinned queue runs. Without it, the latest version is pinned here.
 */
async function loadFacts(port: StandingPort, request: StandingRequest, scope: StandingScope, pinned?: number): Promise<LiveFacts> {
  const authorId = await port.authorId().catch(() => '');
  const main = request.commit ? await port.mainState(request.commit).catch(() => null) : null;
  const latestRevision = await port.pipelineRevision(request.pipelineId).catch(() => null);
  const deploy = request.pipelineId === scope.deployPipelineId;
  const version = pinned ?? latestRevision;
  const previewYaml = deploy && version != null
    ? await port.preview(request.pipelineId, { branch: request.branch, commit: request.commit ?? '', parameters: request.parameters ?? {} }, version).catch(() => null)
    : null;
  const environmentId = deploy ? await port.environmentId(scope.environment).catch(() => null) : null;
  let build: LiveFacts['build'] = null;
  if (deploy) {
    const buildId = Number(request.parameters?.buildId);
    const files = await port.provenance(buildId).catch(() => null);
    const run138 = await port.run(buildId).catch(() => null);
    build = { run: run138, provenance: files ? parseProvenance(files, { imageRepository: scope.imageRepository, commit: request.commit ?? '', buildId }) : null };
  }
  return { authorId, main, latestRevision, previewYaml, environmentId, build };
}

/** The bound issue is still in progress and assigned to the proposer. Read again at apply: a closed, reassigned or missing issue refuses. */
async function issueStillBound(host: Host, companyId: string, issueId: string | null, agentId: string): Promise<boolean> {
  if (!issueId) return false;
  const i = await host.issues.get(companyId, issueId).catch(() => null);
  return !!i && i.status === 'in_progress' && !!i.assigneeAgentId && lc(i.assigneeAgentId) === lc(agentId);
}

/** Decide one proposed run. `off` means the standing policy has no say: the caller takes the existing approval route unchanged. */
export async function decide(svc: Service, host: Host, run: RunCtx, raw: RawRequest): Promise<Decision> {
  const cfg = await svc.cfg(run.companyId);
  const sa = cfg.platformAdmin.deployApproval.standingApproval;
  const store = new StandingStore(host.db);
  const gen = await observeConfig(store, host, run.companyId, cfg);
  if (!sa.enabled || !sa.policyId) return { kind: 'off' };
  if (!(sameText(raw.projectId, sa.projectId) && !!sa.projectId)) return { kind: 'off' };
  const scope = scopeOf(cfg);
  const hash = scopeHashOf(scope);
  const refuse = async (code: string, revision: number | null): Promise<Decision> => {
    await recordRefusal(svc, host, run, { policyId: sa.policyId, revision, configHash: hash, scope, pipelineId: raw.pipelineId, issueId: raw.issue?.id ?? null, actionId: null, code,
      args: { projectId: raw.projectId, projectName: raw.projectName, pipelineId: raw.pipelineId, branch: raw.branch, commit: raw.commit ?? null } });
    return { kind: 'refused', code, policyId: sa.policyId, revision };
  };
  // Only a listed proposer can start anything here, and only proposers can cause a card: check them before any other work.
  if (!scope.proposerAgentIds.includes(lc(run.agentId))) return refuse('not_proposer', null);
  if (raw.initiatorIsApprover) return refuse('approver_initiator', null);
  // A run is bound to the issue the proposer works on: in progress and assigned to the proposer. No issue, no standing run.
  if (!raw.issue || !raw.issue.assigneeAgentId || !sameText(raw.issue.assigneeAgentId, run.agentId) || raw.issue.status !== 'in_progress') return refuse('no_issue', null);
  if (raw.pipelineId !== STANDING_FIXED.buildPipelineId && raw.pipelineId !== STANDING_FIXED.deployPipelineId) return refuse('pipeline_out_of_scope', null);
  if (normalizeBranch(raw.branch) !== normalizeBranch(STANDING_FIXED.branch)) return refuse('branch', null);
  // Parameters: plain strings only. Anything else is refused before the checks that read them.
  const p = raw.parameters === undefined || raw.parameters === null ? {} : raw.parameters;
  if (typeof p !== 'object' || Array.isArray(p) || Object.values(p as object).some((v) => typeof v !== 'string')) return refuse('parameters', null);
  // Two first proposals can race to activate the same accepted card: the revision primary key lets one append win. The loser re-reads the winner once.
  const decideRevision = () => activeRevision(svc, host, run, cfg, scope, store, now(host), gen);
  const got = await decideRevision().catch((e: unknown) => { if (isUniqueViolation(e)) return decideRevision(); throw e; });
  if ('refusal' in got) return refuse(got.refusal, got.revision);
  const request: StandingRequest = {
    org: cfg.organization.name, projectName: raw.projectName, projectId: raw.projectId, pipelineId: raw.pipelineId, branch: normalizeBranch(raw.branch),
    commit: raw.commit ? raw.commit.toLowerCase() : null, parameters: p as Record<string, string>, initiatorAgentId: run.agentId, initiatorIsApprover: raw.initiatorIsApprover,
  };
  const port = standingHooks.port(svc, run.companyId, cfg);
  const box: { facts?: LiveFacts } = {};
  const verdict = await evaluateStandingRun(got.rev, request, host.now(), { enabled: true, hash, generation: gen }, async () => (box.facts = await loadFacts(port, request, got.rev.scope)));
  if (!verdict.ok) return refuse(verdict.code, verdict.revision ?? got.rev.revision);
  const definitionRevision = box.facts?.latestRevision;
  if (definitionRevision == null) return refuse('definition_unreadable', got.rev.revision);
  return { kind: 'match', rev: got.rev, scope, request, definitionRevision, buildId: request.pipelineId === scope.deployPipelineId ? Number(request.parameters?.buildId) : null, generation: gen };
}

/** What the approved action keeps in its ledger row (args_redacted). Apply re-checks every field against the live state. */
interface StoredArgs {
  projectId: string; projectName: string; pipelineId: number; branch: string; commit: string; parameters: Record<string, string> | null;
  policyId: string; revision: number; configHash: string; configGeneration: number; definitionRevision: number; buildId: number | null; day: string;
}
interface StandingRow { id: string; issue_id: string | null; agent_id: string; status: string; expires_at: Date | string; args_redacted: StoredArgs; result: { runId?: unknown } | null }

/**
 * Propose time. Returns null when the standing policy does not decide (off, or refused): the caller then takes the existing route unchanged. On a match it
 * writes the approval evidence first (match row and audit), then the dispatchable action. A failed write leaves nothing dispatchable: the lease is released and
 * the run takes the approver route. Nothing is queued by this call.
 */
export async function proposeStanding(svc: Service, host: Host, run: RunCtx, raw: RawRequest): Promise<ToolOut | null> {
  const d = await decide(svc, host, run, raw);
  if (d.kind !== 'match') return null;
  const { rev, scope, request, definitionRevision, buildId, generation } = d;
  const store = new StandingStore(host.db);
  const companyId = run.companyId;
  const nowMs = host.now();
  const nowIso = new Date(nowMs).toISOString();
  const issueId = raw.issue!.id;
  const day = dayOf(nowMs);
  const id = host.uuid();
  const args: StoredArgs = {
    projectId: request.projectId, projectName: request.projectName, pipelineId: request.pipelineId, branch: 'main', commit: request.commit!,
    parameters: request.parameters ?? {}, policyId: scope.policyId, revision: rev.revision, configHash: rev.configHash, configGeneration: generation, definitionRevision, buildId, day,
  };
  const refuseHere = async (code: string) => {
    await recordRefusal(svc, host, run, { policyId: scope.policyId, revision: rev.revision, configHash: rev.configHash, scope, pipelineId: request.pipelineId, issueId, actionId: null, code, args: { ...args } });
    return null;
  };
  // One open standing run per pipeline, claimed first: a held pipeline (an approved run not yet applied, a run being applied, or an uncertain queue call)
  // refuses, and falls through to the approver route. A refused claim spends no daily slot.
  if (!(await store.claimLease(companyId, request.pipelineId, id, nowIso, new Date(nowMs - ACTION_TTL_MS).toISOString()))) return refuseHere('open_action');
  // Daily cap: a slot of the UTC day is claimed atomically, so two concurrent proposals cannot both take the last slot.
  const slot = await store.claimSlot(companyId, scope.policyId, day, scope.maxRunsPerDay, id, nowIso);
  if (slot == null) { await store.releaseLease(companyId, request.pipelineId, id); return refuseHere('rate_limit'); }
  const approvedRow: MatchRow = { companyId, policyId: scope.policyId, revision: rev.revision, configHash: rev.configHash, initiatorAgentId: run.agentId, issueId, actionId: id, pipelineId: request.pipelineId, adoRunId: null, buildId, scope, expiresAt: scope.expiresAt, outcome: 'approved', refusalCode: null, at: nowIso };
  try {
    // Evidence first: the approval row and its audit are durable before the action row that makes the run dispatchable.
    await store.recordMatch(approvedRow);
    await auditRequired(svc, host, run, 'ado_pipeline_run_create', args, 'standing:approved', issueId, { policyId: scope.policyId, revision: rev.revision, configHash: rev.configHash, actionId: id, slot, day, expiresAt: scope.expiresAt });
    await host.db.execute(
      `INSERT INTO ${NS}.action (id,company_id,issue_id,agent_id,run_id,tool,args_hash,args_redacted,risk_class,status,created_at,expires_at,idempotency_key,gate_mode,approved_at,approved_by_policy_id,approved_by_policy_revision) VALUES ($1,$2,$3,$4,$5,'ado_pipeline_run_create',$6,$7::jsonb,'G','approved',$8,$9,$10,'standing_policy',$8,$11,$12)`,
      [id, companyId, issueId, run.agentId, run.runId, hashArgs(args), JSON.stringify(args), nowIso, new Date(nowMs + ACTION_TTL_MS).toISOString(), `standing:${id}`, scope.policyId, rev.revision]);
  } catch (e) {
    // Nothing dispatchable exists: release the pipeline and let the run take the approver route. The refusal row names the write that failed.
    await store.releaseLease(companyId, request.pipelineId, id).catch(() => {});
    await store.recordMatch({ ...approvedRow, outcome: 'refused', refusalCode: 'dispatch_write_failed', at: now(host) }).catch(() => {});
    host.log.error('standing approval not recorded; the run takes the approver route', { error: String((e as Error)?.message ?? e).slice(0, 200) });
    return null;
  }
  await receipt(host, companyId, issueId, `Standing approval \`${scope.policyId}\` revision ${rev.revision} approved action ${id} for pipeline ${request.pipelineId} (slot ${slot} of ${scope.maxRunsPerDay} for ${day} UTC). The plugin queues it within a minute; no approver card is needed.`);
  return { content: `Standing approval granted: the plugin queues action ${id} within a minute, with no approver card (policy ${scope.policyId}, revision ${rev.revision}).`, data: { actionId: id, status: 'approved', standingPolicy: { policyId: scope.policyId, revision: rev.revision } } };
}

/**
 * Apply time (worker settle, through the gate with actionId). The live facts are read first, then the action is claimed. After the claim this call observes the
 * configuration, reads the bound issue, and writes the queue_started evidence in one statement that checks the authority at that moment: the newest revision,
 * its window, its configuration generation, and the UTC day of the slot, on the host clock and the database clock (ALRAA-3117 iterations 3 and 4). Only then is the queue
 * call made, at the pinned pipeline version; the client checks the authority once more just before the request leaves, and a refusal there is a definite refusal.
 * A refusal before the claim acts only on a row still approved. A refusal after the claim, and every terminal result, is written by the one call that won the
 * claim, so a call that lost the claim changes nothing and releases nothing. A definite refusal by Azure DevOps releases the lease; an uncertain queue call keeps
 * it. The outcome of the queue call itself is Azure DevOps's: a request already sent is never recalled.
 */
export async function applyStandingAction(svc: Service, host: Host, run: RunCtx, id: string): Promise<ToolOut> {
  const companyId = run.companyId;
  const store = new StandingStore(host.db);
  const row = (await host.db.query<StandingRow>(`SELECT id,issue_id,agent_id,status,expires_at,args_redacted,result FROM ${NS}.action WHERE company_id=$1 AND id=$2 AND gate_mode='standing_policy'`, [companyId, id]))[0];
  if (!row) return { content: 'Unknown standing action.', error: 'action_not_found', data: { actionId: id } };
  if (row.agent_id.toLowerCase() !== run.agentId.toLowerCase()) return { content: 'This action was proposed by another agent.', error: 'action_not_yours', data: { actionId: id } };
  // A replay never queues again (ALRAA-3117 iteration 4). It reports what was recorded: an applied action is success only when its effect audit row exists; otherwise
  // the missing audit is named against the run that was queued. A stop between the applied match row and the closing of the action is reported the same way.
  if (row.status === 'applied') {
    const runId = Number(row.result?.runId);
    const queuedRun = Number.isFinite(runId) ? runId : null;
    let audited = false;
    try { audited = await store.effectAuditRecorded(companyId, id); } catch { audited = false; }
    if (audited) return { content: 'Already applied.', data: { actionId: id, status: 'applied' } };
    return { content: `Pipeline run ${queuedRun} was queued and recorded as applied, but its audit row is not recorded (action ${id}). Nothing was queued by this call; a person checks the record.`, error: 'effect_audit_unrecorded', data: { actionId: id, runId: queuedRun, status: 'applied' } };
  }
  if (row.status === 'applying') {
    const effect = await store.appliedRun(companyId, id);
    if (effect) return { content: `Pipeline run ${effect.runId} was queued and its outcome is recorded, but the action is not closed (action ${id}). Nothing was queued by this call; a person checks the record and closes the lease.`, error: 'effect_unrecorded', data: { actionId: id, runId: effect.runId, status: 'applying' } };
  }
  if (row.status !== 'approved') return { content: `This standing action is ${row.status}; nothing was queued by this call.`, error: `action_${row.status}`, data: { actionId: id, status: row.status } };
  const a = row.args_redacted;
  const cfg0 = await svc.cfg(companyId);
  const sa0 = cfg0.platformAdmin.deployApproval.standingApproval;
  // Observe the configuration first: a change since the approval retires the grant before any check reads it.
  const gen0 = await observeConfig(store, host, companyId, cfg0);
  const data = { actionId: id, standingPolicy: { policyId: a.policyId, revision: a.revision } };
  const lostClaim = (): ToolOut => ({ content: 'This standing action was changed by another call; this call changed nothing.', error: 'action_claimed', data: { actionId: id } });
  /** A refusal. Before the claim it acts only on a row still approved; after the claim this call owns the row (applying) and its lease. */
  const refuseApply = async (code: string, revision: number | null, scope: StandingScope | null, claimed: boolean): Promise<ToolOut> => {
    const moved = await host.db.execute(`UPDATE ${NS}.action SET status='failed', result=$4::jsonb WHERE company_id=$1 AND id=$2 AND status=$3`, [companyId, id, claimed ? 'applying' : 'approved', JSON.stringify({ error: code })]);
    if (moved.rowCount !== 1) return lostClaim();
    await store.releaseLease(companyId, a.pipelineId, id);
    await store.recordMatch({ companyId, policyId: a.policyId, revision, configHash: a.configHash, initiatorAgentId: row.agent_id, issueId: row.issue_id, actionId: id, pipelineId: a.pipelineId, adoRunId: null, buildId: a.buildId, scope, expiresAt: scope?.expiresAt ?? null, outcome: 'refused', refusalCode: code, at: now(host) });
    await audit(svc, host, run, 'ado_pipeline_run_create', a, `standing:refused:${code}`, row.issue_id, { ...data, stage: 'apply' });
    return { content: `The standing run was not queued: ${code}. Propose it again through the normal route if it is still needed.`, error: code, data: { ...data, status: 'failed' } };
  };
  if (new Date(row.expires_at).getTime() <= host.now()) return refuseApply('action_expired', a.revision, null, false);
  if (!Number.isSafeInteger(a.definitionRevision)) return refuseApply('definition_unreadable', a.revision, null, false);
  if (dayOf(host.now()) !== a.day) return refuseApply('approval_day_ended', a.revision, null, false);
  if (!(await store.hasApproval(companyId, id))) return refuseApply('evidence_missing', a.revision, null, false);
  if (!(await issueStillBound(host, companyId, row.issue_id, row.agent_id))) return refuseApply('issue_changed', a.revision, null, false);
  const request: StandingRequest = {
    org: cfg0.organization.name, projectName: a.projectName, projectId: a.projectId, pipelineId: a.pipelineId, branch: a.branch, commit: a.commit,
    parameters: a.parameters, initiatorAgentId: row.agent_id, initiatorIsApprover: approverIdsOf(cfg0).includes(lc(row.agent_id)), pinnedRevision: a.definitionRevision,
  };
  const rev = await store.latest(companyId, a.policyId);
  if (!rev || rev.state !== 'active' || rev.revision !== a.revision) return refuseApply(!rev || rev.state !== 'active' ? 'no_active_revision' : 'revision_changed', rev?.revision ?? null, rev?.scope ?? null, false);
  // The live facts, read at the pinned pipeline version. Nothing is queued by these reads.
  const port = standingHooks.port(svc, companyId, cfg0);
  const verdict = await evaluateStandingRun(rev, request, host.now(), { enabled: sa0.enabled, hash: scopeHashOf(scopeOf(cfg0)), generation: gen0 }, () => loadFacts(port, request, rev.scope, a.definitionRevision));
  if (!verdict.ok) return refuseApply(verdict.code, rev.revision, rev.scope, false);
  // The claim: exactly one call moves the action from approved to applying.
  const claimed = await host.db.execute(`UPDATE ${NS}.action SET status='applying' WHERE company_id=$1 AND id=$2 AND status='approved'`, [companyId, id]);
  if (claimed.rowCount !== 1) return lostClaim();
  // The lease moves from this action's approval to applying. A lease that is not this action's, or not in approved state, refuses.
  if (!(await store.markLease(companyId, a.pipelineId, id, 'approved', 'applying'))) return refuseApply('open_action', rev.revision, rev.scope, true);
  // Awaited preparation after the claim: the configuration is observed now (a change retires the grant here), and the bound issue is read again.
  const cfgNow = await svc.cfg(companyId);
  const hashNow = scopeHashOf(scopeOf(cfgNow));
  const genNow = await observeConfig(store, host, companyId, cfgNow);
  if (!(await issueStillBound(host, companyId, row.issue_id, row.agent_id))) return refuseApply('issue_changed', a.revision, rev.scope, true);
  const fresh = await store.latest(companyId, a.policyId);
  const again = cheapChecks(fresh, request, host.now(), { enabled: cfgNow.platformAdmin.deployApproval.standingApproval.enabled, hash: hashNow, generation: genNow });
  if (!again.ok) return refuseApply(again.code, a.revision, rev.scope, true);
  if (fresh?.revision !== a.revision) return refuseApply('revision_changed', a.revision, rev.scope, true);
  // The dispatch boundary (iteration 4): the queue_started evidence is written only if the authority holds when the statement runs, judged on the database clock as
  // well as the host clock. The queue call then checks the same authority again after its credential is prepared, just before the request leaves.
  const dispatch: DispatchRow = { companyId, policyId: a.policyId, revision: a.revision, configHash: a.configHash, configGeneration: a.configGeneration, day: a.day,
    initiatorAgentId: row.agent_id, issueId: row.issue_id, actionId: id, pipelineId: a.pipelineId, buildId: a.buildId, scope: rev.scope, expiresAt: rev.scope.expiresAt, nowIso: now(host) };
  let dispatched: boolean;
  try {
    dispatched = await store.recordDispatch(dispatch);
  } catch {
    return refuseApply('evidence_write_failed', a.revision, rev.scope, true);
  }
  if (!dispatched) {
    // Nothing was written, so nothing was queued. The reason is read again for the refusal record.
    const cur = await store.latest(companyId, a.policyId);
    const why = cheapChecks(cur, request, host.now(), { enabled: cfgNow.platformAdmin.deployApproval.standingApproval.enabled, hash: hashNow, generation: genNow });
    const code = !why.ok ? why.code : dayOf(host.now()) !== a.day ? 'approval_day_ended' : 'authority_changed';
    return refuseApply(code, a.revision, rev.scope, true);
  }
  const common = { companyId, policyId: a.policyId, revision: a.revision, configHash: a.configHash, initiatorAgentId: row.agent_id, issueId: row.issue_id, actionId: id, pipelineId: a.pipelineId, buildId: a.buildId, scope: rev.scope, expiresAt: rev.scope.expiresAt };
  // Runs in the client after the credential is prepared and before the request leaves. A throw here means nothing was sent. A database error counts as refused.
  const sendGuard = async (): Promise<void> => {
    const askedMs = host.now();
    let holds: boolean;
    try { holds = await store.authorityHolds(dispatch, new Date(askedMs).toISOString()); } catch { throw new SendRefused('authority_unreadable'); }
    // Judged after the read has returned, so a late answer is checked against the time at which the request would leave (ALRAA-3117 iteration 5).
    const backMs = host.now();
    if (!holds) throw new SendRefused('authority_changed');
    const horizonMs = backMs + AUTHORITY_CLOCK_MARGIN_MS;
    if (horizonMs >= Date.parse(dispatch.expiresAt) || dayOf(horizonMs) !== dispatch.day || dayOf(backMs) !== dispatch.day) throw new SendRefused('authority_changed');
    if (backMs - askedMs > AUTHORITY_RESULT_MAX_MS) throw new SendRefused('authority_stale');
  };
  let queued: { id: number; state?: string; _links?: { web?: { href?: string } } };
  try {
    queued = await svc.api(companyId, cfgNow, 'author').queueRun(a.projectId, a.pipelineId, a.branch, a.parameters ?? undefined, a.commit, a.definitionRevision, sendGuard);
  } catch (e) {
    if (e instanceof SendRefused) {
      // The request never left: the refusal is definite. The action is failed and the lease released by the call that moved it.
      const moved = await host.db.execute(`UPDATE ${NS}.action SET status='failed', result=$3::jsonb WHERE company_id=$1 AND id=$2 AND status='applying'`, [companyId, id, JSON.stringify({ error: e.code })]);
      if (moved.rowCount === 1) await store.releaseLease(companyId, a.pipelineId, id);
      await store.recordMatch({ ...common, adoRunId: null, outcome: 'refused', refusalCode: e.code, at: now(host) });
      await audit(svc, host, run, 'ado_pipeline_run_create', a, `standing:refused:${e.code}`, row.issue_id, { ...data, stage: 'send' });
      return { content: `The standing run was not sent to Azure DevOps (${e.code}). Nothing was queued, and the pipeline lease is released. Propose it again through the normal route if it is still needed.`, error: e.code, data: { ...data, status: 'failed' } };
    }
    const code = e instanceof AdoError ? e.code : 'error';
    // A 4xx (not 408) or 429 is a definite answer: Azure DevOps did not accept the run. Anything else may have queued it.
    const definite = e instanceof AdoError && e.status >= 400 && e.status < 500 && e.status !== 408;
    if (definite) {
      await store.recordMatch({ ...common, adoRunId: null, outcome: 'failed', refusalCode: code, at: now(host) });
      const moved = await host.db.execute(`UPDATE ${NS}.action SET status='failed', result=$3::jsonb WHERE company_id=$1 AND id=$2 AND status='applying'`, [companyId, id, JSON.stringify({ error: code })]);
      if (moved.rowCount === 1) await store.releaseLease(companyId, a.pipelineId, id);
      await audit(svc, host, run, 'ado_pipeline_run_create', a, `standing:failed:${code}`, row.issue_id, { ...data, stage: 'queue' });
      return { content: `Azure DevOps refused the standing run (${code}). Nothing was queued and the pipeline lease is released.`, error: code, data: { ...data, status: 'failed' } };
    }
    // Uncertain: the request may have reached Azure DevOps. The action is failed (never retried), and the lease stays, so the pipeline stays blocked
    // until someone checks ADO runs for this commit and closes the lease by hand.
    await store.recordMatch({ ...common, adoRunId: null, outcome: 'uncertain', refusalCode: 'queue_uncertain', at: now(host) });
    const closed = await host.db.execute(`UPDATE ${NS}.action SET status='failed', result=$3::jsonb WHERE company_id=$1 AND id=$2 AND status='applying'`, [companyId, id, JSON.stringify({ error: 'queue_uncertain', code })]);
    const held = await store.markLease(companyId, a.pipelineId, id, 'applying', 'uncertain');
    if (closed.rowCount !== 1 || !held) host.log.error('standing uncertain outcome: the action or lease was not in the expected state', { actionId: id, closed: closed.rowCount, held });
    await audit(svc, host, run, 'ado_pipeline_run_create', a, `standing:uncertain:${code}`, row.issue_id, { ...data, stage: 'queue' });
    if (row.issue_id) await receipt(host, companyId, row.issue_id, `Standing action ${id} on pipeline ${a.pipelineId}: the queue call got no definite answer (${code}). The run may or may not exist. Nothing was retried; the pipeline stays blocked for standing runs until someone checks Azure DevOps runs for commit ${a.commit} and closes the lease.`);
    return { content: `The queue call for pipeline ${a.pipelineId} got no definite answer (${code}). Nothing was retried; check Azure DevOps before proposing again.`, error: 'queue_uncertain', data: { ...data, status: 'failed' } };
  }
  const runId = Number(queued.id);
  const adoRunId = Number.isFinite(runId) ? runId : null;
  try {
    // The effect is recorded before the action is closed. A failed write here leaves the action applying and the queue_started row as the evidence.
    await store.recordMatch({ ...common, adoRunId, outcome: 'applied', refusalCode: null, at: now(host) });
    const done = await host.db.execute(`UPDATE ${NS}.action SET status='applied', applied_at=$3::timestamptz, result=$4::jsonb WHERE company_id=$1 AND id=$2 AND status='applying'`, [companyId, id, now(host), JSON.stringify({ runId: adoRunId, state: queued.state ?? null })]);
    if (done.rowCount !== 1) throw new Error('the action was not in applying state');
    await store.releaseLease(companyId, a.pipelineId, id);
  } catch (e) {
    host.log.error('standing run queued but its outcome was not recorded', { error: String((e as Error)?.message ?? e).slice(0, 200), actionId: id });
    return { content: `Pipeline run ${adoRunId} was queued on pipeline ${a.pipelineId}, but its outcome could not be recorded. The pipeline stays blocked for standing runs until someone checks the ADO run and closes the lease (action ${id}).`, error: 'effect_unrecorded', data: { ...data, runId: adoRunId, status: 'applying' } };
  }
  try {
    // The effect audit is required. The applied row above is the record either way; if the audit row cannot be written, the caller is told so and no success is reported.
    await auditRequired(svc, host, run, 'ado_pipeline_run_create', a, 'standing:applied', row.issue_id, { ...data, runId: adoRunId });
  } catch (e) {
    host.log.error('standing run queued and recorded, but its effect audit row was not written', { error: String((e as Error)?.message ?? e).slice(0, 200), actionId: id });
    if (row.issue_id) await receipt(host, companyId, row.issue_id, `Standing action ${id} on pipeline ${a.pipelineId}: ADO run ${adoRunId} was queued and is recorded as applied in the standing policy match table, but its audit row could not be written. Nothing was retried. Check the record.`);
    return { content: `Pipeline run ${adoRunId} was queued on pipeline ${a.pipelineId} and recorded as applied, but its audit row could not be written (action ${id}). Nothing was retried.`, error: 'effect_audit_unrecorded', data: { ...data, runId: adoRunId, status: 'applied' } };
  }
  if (row.issue_id) await receipt(host, companyId, row.issue_id, `Standing approval \`${a.policyId}\` revision ${a.revision} applied to pipeline ${a.pipelineId}: ADO run ${adoRunId} queued without an approver card. Action ${id}.`);
  return { content: `Standing approval applied: pipeline run ${adoRunId} queued on pipeline ${a.pipelineId} without an approver card (policy ${a.policyId}, revision ${a.revision}, action ${id}).`, data: { runId: adoRunId, url: queued._links?.web?.href ?? null, state: queued.state ?? null, actionId: id, status: 'applied', standingPolicy: { policyId: a.policyId, revision: a.revision } } };
}
