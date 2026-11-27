// Standing approval policy (ALRAA-3117): the pure rules. No I/O. The live reads are passed in by engine.ts, so every rule here is testable with plain values.
import { STANDING_FIXED, type Config } from '../config.ts';
import { hashArgs } from '../tools/gate.ts';
import { BRANCH, DIGEST, SHA, type Provenance, type RunFacts } from '../bundle/model.ts';
import { readYaml, YamlRefused, type YNode } from './yaml.ts';

export type RevisionState = 'pending' | 'active' | 'rejected' | 'revoked';

/** Everything a policy grants, and nothing else. Its hash is the config hash: any change here is a new revision that a person must activate. */
export interface StandingScope {
  policyId: string; grantRef: string; grantIssueId: string; org: string; projectId: string; projectName: string; buildPipelineId: number; deployPipelineId: number;
  branch: string; environment: string; environmentId: number; imageRepository: string; maxCommitsBehind: number; maxRunsPerDay: number; proposerAgentIds: string[]; approverUserIds: string[];
  notBefore: string; expiresAt: string;
}

export function scopeOf(cfg: Config): StandingScope {
  const sa = cfg.platformAdmin.deployApproval.standingApproval, da = cfg.platformAdmin.deployApproval;
  const project = cfg.projects.find((p) => p.projectId.toLowerCase() === sa.projectId.toLowerCase());
  const iso = (s: string) => { const t = Date.parse(s); return Number.isFinite(t) ? new Date(t).toISOString() : s; };
  return {
    policyId: sa.policyId, grantRef: sa.grantRef, grantIssueId: sa.grantIssueId, org: cfg.organization.name, projectId: (project?.projectId ?? sa.projectId).toLowerCase(),
    projectName: project?.name ?? '', buildPipelineId: sa.buildPipelineId, deployPipelineId: sa.deployPipelineId, branch: BRANCH, environment: sa.environment,
    environmentId: sa.environmentId, imageRepository: da.imageRepository, maxCommitsBehind: sa.maxCommitsBehind, maxRunsPerDay: sa.maxRunsPerDay,
    proposerAgentIds: sa.proposerAgentIds.map((x) => x.toLowerCase()).sort(), approverUserIds: [...sa.approverUserIds].sort(),
    notBefore: iso(sa.notBefore), expiresAt: iso(sa.expiresAt),
  };
}
export const scopeHashOf = (s: StandingScope): string => hashArgs(s);

export interface Revision {
  policyId: string; revision: number; configHash: string; state: RevisionState; scope: StandingScope; grantRef: string;
  interactionId: string | null; approvedByUserId: string | null; approvedAt: string | null; notBefore: string; expiresAt: string; createdAt: string;
  /** The configuration generation the revision was written under. A later generation retires it (engine.observeConfig). */
  configGeneration: number | null;
}

/** The request as the operator agent made it, after the plugin's own argument checks. */
export interface StandingRequest {
  org: string; projectName: string; projectId: string; pipelineId: number; branch: string; commit: string | null; parameters: Record<string, string> | null;
  initiatorAgentId: string; initiatorIsApprover: boolean;
  /** Set when a decision is applied: the pipeline revision the proposal was checked against. The queue and the preview both run at this version. */
  pinnedRevision?: number;
}

/** Live facts. Read by the engine only for a request that passed the cheap checks. */
export interface LiveFacts {
  authorId: string;
  /** Is the commit in main, and how many commits main is ahead of it. Null when unreadable (fails closed). */
  main: { contains: boolean; behind: number } | null;
  /** The latest revision of the pipeline definition. Null when unreadable. */
  latestRevision: number | null;
  /** The expanded YAML of the pinned pipeline version, for these inputs (deploy only). Null when unreadable. Nothing is queued. */
  previewYaml: string | null;
  /** The ADO id of the environment named in the scope. Null when absent, ambiguous or unreadable. */
  environmentId: number | null;
  /** The succeeded build named by buildId, and its parsed provenance artifact. Null entries mean unreadable or absent. */
  build: { run: RunFacts | null; provenance: Provenance | null } | null;
}

/** The configuration as it is now: whether the policy is switched on, the hash of its scope, and the persisted generation. */
export interface CurrentState { enabled: boolean; hash: string; generation?: number }

export type Verdict = { ok: true } | { ok: false; code: string };
const ok: Verdict = { ok: true };
const no = (code: string): Verdict => ({ ok: false, code });

export const normalizeBranch = (b: string): string => b.replace(/^refs\/heads\//, '');
const lc = (s: string) => s.toLowerCase();

const NAME = /^[A-Za-z0-9._-]+$/;
/** An environment name as the policy writes it, or null. The whole value must match: a prefix is not enough. */
const nameOf = (s: string): string | null => (NAME.test(s) ? s : null);

/** The deployment targets of an expanded pipeline. `refuse` is a code, never a guess. */
export type DeployTargets = { ok: true; environments: string[]; deployments: number } | { ok: false; code: string };

type MapNode = Extract<YNode, { kind: 'map' }>;
const entry = (m: { entries: Array<[string, YNode]> }, key: string): YNode | undefined => m.entries.find(([k]) => k === key)?.[1];

/** The environment named by the `environment` key of a deployment job: a name, or a mapping with `name` and optionally `resourceType`. Anything else is null. */
function environmentNameOf(n: YNode): string | null {
  if (n.kind === 'scalar') return nameOf(n.text);
  if (n.kind !== 'map' && n.kind !== 'flowmap') return null;
  if (n.entries.some(([k]) => k !== 'name' && k !== 'resourceType')) return null;
  const name = entry(n, 'name');
  const rt = entry(n, 'resourceType');
  if (!name || name.kind !== 'scalar' || (rt !== undefined && rt.kind !== 'scalar')) return null;
  return nameOf(name.text);
}

/** A key named `deployment` may appear only as the key of a deployment job. Anywhere else, a flow form included, it refuses. */
function strayDeployment(n: YNode, jobs: Set<YNode>): boolean {
  switch (n.kind) {
    case 'map': return n.entries.every(([k, v]) => (k === 'deployment' && !jobs.has(n) ? false : strayDeployment(v, jobs)));
    case 'flowmap': return n.entries.every(([k, v]) => k !== 'deployment' && strayDeployment(v, jobs));
    case 'seq': return n.items.every((x) => strayDeployment(x, jobs));
    case 'flow': return !/\bdeployment\b/.test(n.text);
    default: return true;
  }
}

/**
 * Structural read of the deployment targets of an expanded pipeline (ALRAA-3117 round 4). The job containers are the root `jobs` and each stage's `jobs`. A job
 * with a `deployment` key is a deployment job and must name exactly one environment, in a form this reader understands. A `deployment` key anywhere else, a
 * container that is not a block sequence, a job that is not a block mapping, a duplicate key, and any construct the reader refuses all return a code. Text in a
 * block scalar (a script) is never a key. An `environment` key outside a deployment job is not a target.
 */
export function deployTargetsOf(yaml: string): DeployTargets {
  let root: YNode;
  try { root = readYaml(yaml); } catch (e) {
    return { ok: false, code: e instanceof YamlRefused && e.code === 'duplicate_key' ? 'target_ambiguous' : 'target_unparsed' };
  }
  if (root.kind === 'null') return { ok: false, code: 'target_missing' };
  if (root.kind !== 'map') return { ok: false, code: 'target_unparsed' };
  const containers: YNode[] = [];
  const top = entry(root, 'jobs');
  if (top !== undefined) containers.push(top);
  const stages = entry(root, 'stages');
  if (stages !== undefined) {
    if (stages.kind !== 'seq') return { ok: false, code: 'target_unparsed' };
    for (const st of stages.items) {
      if (st.kind !== 'map') return { ok: false, code: 'target_unparsed' };
      const sj = entry(st, 'jobs');
      if (sj !== undefined) containers.push(sj);
    }
  }
  const deployJobs: MapNode[] = [];
  for (const c of containers) {
    if (c.kind !== 'seq') return { ok: false, code: 'target_unparsed' };
    for (const job of c.items) {
      if (job.kind !== 'map') return { ok: false, code: 'target_unparsed' };
      const d = entry(job, 'deployment');
      if (d === undefined) continue;
      if (d.kind !== 'scalar') return { ok: false, code: 'target_unparsed' };
      deployJobs.push(job);
    }
  }
  if (!strayDeployment(root, new Set<YNode>(deployJobs))) return { ok: false, code: 'target_unparsed' };
  if (deployJobs.length === 0) return { ok: false, code: 'target_missing' };
  const environments = new Set<string>();
  for (const job of deployJobs) {
    const env = entry(job, 'environment');
    if (env === undefined) return { ok: false, code: 'target_missing' };
    const name = environmentNameOf(env);
    if (name === null) return { ok: false, code: 'target_unreadable' };
    environments.add(name);
  }
  return { ok: true, environments: [...environments], deployments: deployJobs.length };
}

/** Pure checks before any live read. The first failure is the refusal. */
export function cheapChecks(rev: Revision | null, req: StandingRequest, nowMs: number, current: CurrentState): Verdict {
  if (!rev || rev.state !== 'active') return no('no_active_revision');
  if (!current.enabled) return no('disabled');
  if (nowMs < Date.parse(rev.scope.notBefore)) return no('not_yet_active');
  if (nowMs >= Date.parse(rev.scope.expiresAt)) return no('expired');
  if (current.hash !== rev.configHash) return no('config_changed');
  if (current.generation !== undefined && rev.configGeneration !== current.generation) return no('config_generation_changed');
  // The org, project and pipelines are the fixed scope in code, not whatever the configuration says now.
  if (lc(req.org) !== lc(STANDING_FIXED.org) || lc(req.projectName) !== lc(STANDING_FIXED.project) || lc(req.projectId) !== rev.scope.projectId) return no('org_or_project');
  if (!rev.scope.proposerAgentIds.includes(lc(req.initiatorAgentId))) return no('not_proposer');
  if (req.initiatorIsApprover) return no('approver_initiator');
  if (normalizeBranch(req.branch) !== normalizeBranch(STANDING_FIXED.branch)) return no('branch');
  if (req.pipelineId !== STANDING_FIXED.buildPipelineId && req.pipelineId !== STANDING_FIXED.deployPipelineId) return no('pipeline_out_of_scope');
  if (!req.commit || !SHA.test(req.commit)) return no('commit_required');
  const p = req.parameters ?? {};
  if (req.pipelineId === STANDING_FIXED.buildPipelineId) return Object.keys(p).length === 0 ? ok : no('parameters');
  // Deploy (138): exactly the three names deploy approval control 4 reads, each a plain string, the commit equal to the sourceCommit.
  const keys = Object.keys(p).sort();
  if (keys.join(',') !== 'buildId,imageReference,sourceCommit') return no('parameters');
  if (Object.values(p).some((v) => typeof v !== 'string')) return no('parameters');
  if (p.sourceCommit !== req.commit) return no('commit_mismatch');
  if (!/^[1-9][0-9]{0,14}$/.test(p.buildId!)) return no('parameters');
  const at = p.imageReference!.lastIndexOf('@');
  if (at < 0 || p.imageReference!.slice(0, at) !== rev.scope.imageRepository || !DIGEST.test(p.imageReference!.slice(at + 1))) return no('parameters');
  return ok;
}

/** Live checks after the cheap ones. `live` is read only when the cheap checks pass, so an out-of-scope request costs no ADO call. */
export function liveChecks(rev: Revision, req: StandingRequest, live: LiveFacts): Verdict {
  const s = rev.scope;
  if (!live.main) return no('main_unreadable');
  if (!live.main.contains) return no('commit_not_in_main');
  if (live.main.behind > s.maxCommitsBehind) return no('commit_too_far_behind');
  if (live.latestRevision == null) return no('definition_unreadable');
  if (req.pinnedRevision !== undefined && live.latestRevision !== req.pinnedRevision) return no('definition_changed');
  if (req.pipelineId === s.buildPipelineId) return ok;
  // Deploy: the expansion of the pinned version names exactly one environment, the private staging one, and it is that environment's id.
  if (live.previewYaml == null) return no('environment_unreadable');
  const targets = deployTargetsOf(live.previewYaml);
  if (!targets.ok) return no(targets.code);
  if (targets.environments.length !== 1 || targets.environments[0] !== s.environment) return no('environment_mismatch');
  if (live.environmentId == null) return no('environment_unreadable');
  if (live.environmentId !== s.environmentId) return no('environment_identity_mismatch');
  if (!live.build) return no('build_unreadable');
  const run = live.build.run;
  if (!run) return no('build_not_found');
  if (run.definitionId !== s.buildPipelineId) return no('build_definition');
  if (run.requestedForId !== live.authorId.toLowerCase()) return no('build_foreign');
  if (run.status !== 'completed') return no('build_not_completed');
  if (run.result !== 'succeeded') return no('build_not_succeeded');
  if (run.sourceBranch !== BRANCH) return no('build_branch');
  if (run.sourceVersion !== req.commit) return no('build_commit');
  const prov = live.build.provenance;
  if (!prov) return no('provenance_missing');
  if (!prov.ok) return no(`provenance_${prov.reason}`);
  if (prov.imageReference !== req.parameters!.imageReference) return no('provenance_reference_mismatch');
  return ok;
}

/** The whole rule set: cheap checks, then (only then) the live reads, then the live checks. */
export async function evaluateStandingRun(rev: Revision | null, req: StandingRequest, nowMs: number, current: CurrentState, load: () => Promise<LiveFacts>): Promise<Verdict & { revision?: number }> {
  const cheap = cheapChecks(rev, req, nowMs, current);
  if (!cheap.ok) return { ...cheap, revision: rev?.revision };
  const live = await load();
  return { ...liveChecks(rev!, req, live), revision: rev!.revision };
}
