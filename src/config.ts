// Per-company configuration (spec §4). Secrets appear only as { type: 'secret_ref', secretId } objects and are resolved at call time.
import { validSensitiveGlobs, type StagingLightGateConfig } from './gate/staging-policy.ts';
import { DEFAULT_PATTERNS, type LinkPatterns } from './links.ts';

export interface SecretRef { type: 'secret_ref'; secretId: string; version?: string | number }
export interface IdentityConfig {
  kind: 'entra' | 'pat';
  tenantId?: string; clientId?: string; clientIdRef?: SecretRef; clientSecretRef?: SecretRef; patRef?: SecretRef;
  tokenScope?: string; expectedDisplayName?: string;
}
export interface ProjectConfig {
  projectId: string; name: string; repositories: string[]; protectedBranches: string[]; protectedPipelines: number[]; paperclipProjectId?: string;
  /** Repositories where a merge needs a staging gate verdict (posted with ado_pr_gate_post) before approval. */
  stagingGateRepositories: string[];
}
/** Who approves completing a pull request. `board`: a person on the issue (today's behaviour). `approvers`: agents listed here, after the plugin has checked the facts. `both`: an approver first, then a person. */
export interface ApprovalConfig {
  mode: 'board' | 'approvers' | 'both';
  approverAgentIds: string[];
  requiredVerdictFunctions: string[];
  verdictFunctions: Record<string, string[]>;
  stagingLightGate?: StagingLightGateConfig;
  stagingGateAgentIds: string[];
  minVerdictVote: 5 | 10;
  requirePipelinePolicy: boolean;
  /** Repositories with no pipeline to wait for (documentation, handbook): an approved Build policy is not required there. */
  pipelineOptionalRepositories: string[];
  requireNoActiveThreads: boolean;
  allowUnknownAuthor: boolean;
  approvalTimeoutMinutes: number;
  escalateToBoardOnTimeout: boolean;
  /** When no configured approver may decide a given pull request (each is its author, its proposer or a verdict giver), the board decides at once. */
  boardWhenNoApprover: boolean;
  /** Runs of protected pipelines (or on protected branches) are decided by approver agents instead of a person; abandoning a pull request stays with a person. */
  pipelineRunsByApprovers: boolean;
}
export interface DeployApprovalConfig {
  enabled: boolean; approverAgentIds: string[]; environments: string[]; deployPipelineIds: number[]; buildPipelineIds: number[];
  imageRepository: string; sourceBranch: string; releaseVerdictFunctions: { techlead: string[]; qa: string[]; security: string[] };
  /** One human approval for the staging build (140) and deploy (138) pair. Off by default. */
  releaseBundle: ReleaseBundleConfig;
  /** Standing approval for the staging build (140) and deploy (138) pair (ALRAA-3117). Off by default; see docs/standing-policy.md. */
  standingApproval: StandingApprovalConfig;
}
/** A scoped standing approval: while a human-activated revision is in force, proposals by the listed operator agents for 140 and 138 on main are applied without an approver card. */
export interface StandingApprovalConfig {
  enabled: boolean; policyId: string; grantRef: string; grantIssueId: string; projectId: string;
  buildPipelineId: number; deployPipelineId: number; environment: string; environmentId: number; proposerAgentIds: string[]; approverUserIds: string[];
  notBefore: string; expiresAt: string; maxCommitsBehind: number; maxRunsPerDay: number;
}
export const STANDING_MAX_WINDOW_MS = 35 * 24 * 3600_000;
/** The only scope a standing approval can ever grant (ALRAA-3117). Fixed in code: no setting widens it, and the runtime checks use these values, not the configuration. */
export const STANDING_FIXED = { org: 'alroze', project: 'alroze-technologies', buildPipelineId: 140, deployPipelineId: 138, branch: 'refs/heads/main' } as const;
export const STANDING_DEFAULTS = { maxCommitsBehind: 5, maxRunsPerDay: 5 } as const;
export interface ReleaseBundleConfig {
  enabled: boolean; projectId: string; buildPipelineId: number; deployPipelineId: number; proposerAgentIds: string[]; approverUserIds: string[];
  ttlMinutes: number; proposalTtlMinutes: number; maxBuildAttempts: number; maxCommitsBehind: number; maxProposalsPerAgentPerDay: number;
}
/** One Library variable group an agent may ask to create or change. `secrets` binds each allowed secret variable name to a Paperclip secret; agents never choose the secret. */
export interface VariableGroupAdmin { name: string; secrets: Record<string, SecretRef> }
export const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_.]{0,99}$/;
export const PLATFORM_ADMIN_MAX_GROUPS = 20;
export const PLATFORM_ADMIN_MAX_SECRETS_PER_GROUP = 30;
/** Scoped, head-bound auto-complete (ALRAA-3157, design ALRAA-3153). Fixed in code: the only pull requests it may complete. No setting widens it. */
export const AUTOCOMPLETE_FIXED = { org: 'alroze', project: 'alroze-technologies', repository: 'KippiOwl', targetRef: 'refs/heads/main' } as const;
export const AUTOCOMPLETE_DEFAULTS = { armTtlMinutes: 1440, maxCompletionsPerDay: 10, mergeStrategy: 'squash', deleteSourceBranch: true, requiredVerdictFunctions: ['security'] } as const;
export const AUTOCOMPLETE_MAX_TTL_MINUTES = 4320;
export const AUTOCOMPLETE_MAX_PER_DAY = 20;
const KIPPIOWL_REPOSITORY_ID = 'bb36750e-6d69-4ee1-b36a-7b6536c0249c';
/** Pipeline completion notifier (ALRAA-3167, design ALRAA-3156 §5): one native QA issue per verified staging deploy, one TechLead issue per failed or unverifiable one. Shipped off. */
export interface PipelineEventsConfig {
  enabled: boolean; projectId: string; producerPipelineId: number; deployPipelineId: number;
  repositoryId: string; deployRepositoryId: string; parentIssueId: string; qaAgentId: string; techLeadAgentId: string;
}
/** The only scope the notifier may ever watch (ALRAA-3156 §5). Fixed in code, like AUTOCOMPLETE_FIXED: no setting widens it. The deploy pipeline lives in its own repository. */
export const PIPELINE_EVENTS_FIXED = {
  org: 'alroze', project: 'alroze-technologies', producerPipelineId: 140, deployPipelineId: 138,
  repositoryId: KIPPIOWL_REPOSITORY_ID,
} as const;
/** Who may arm a completion (author agents of the pull request, operators) and the readiness settings. Shipped off. */
export interface AutoCompleteConfig {
  enabled: boolean; proposerAgentIds: string[]; requiredVerdictFunctions: string[]; armTtlMinutes: number; maxCompletionsPerDay: number;
  mergeStrategy: 'squash' | 'noFastForward'; deleteSourceBranch: boolean;
}
export interface PlatformAdminConfig { enabled: boolean; environments: string[]; secureFiles: string[]; pipelineIds: number[]; variableGroups: VariableGroupAdmin[]; deployApproval: DeployApprovalConfig; /** Present only when configured; autoCompleteOf gives the off default. */ autoComplete?: AutoCompleteConfig }
export const PLATFORM_ADMIN_MAX_NAMES = 20;
export const PLATFORM_ADMIN_MAX_PIPELINES = 50;
/** Name shape for environments and secure files (same as NAME in tools/explore.ts, without the wildcard use). */
export const ADMIN_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._*-]{0,99}$/;
export interface Config {
  organization: { name: string; hostForm: 'dev.azure.com' | 'visualstudio.com' };
  projects: ProjectConfig[];
  identities: { author: IdentityConfig; reviewer: IdentityConfig; /** Optional, separate, least-privilege identity used only by the platform administration tools. */ admin?: IdentityConfig };
  /** Governed environment-check and Secure File permission tools. Everything is denied unless `enabled` and the name or id is listed. */
  platformAdmin: PlatformAdminConfig;
  /** Pipeline completion notifier (ALRAA-3167). Present only when configured; pipelineEventsOf gives the off default. */
  pipelineEvents?: PipelineEventsConfig;
  webhook: { hookTokenRef?: SecretRef; basicAuthUser: string; basicAuthPasswordRef?: SecretRef; publicBaseUrl?: string };
  roles: { authorAgentIds: string[]; reviewerAgentIds: string[]; operatorAgentIds: string[]; everyoneIsAuthor: boolean };
  review: { publishStatus: boolean; statusGenre: string; statusName: string; requireIndependentReviewer: boolean; maxThreadsPerReview: number };
  links: LinkPatterns & { autoLinkFromBranch: boolean; autoLinkFromTitle: boolean };
  limits: { maxToolCallsPerRun: number };
  /** Agents may ask to create or change pipeline definitions / repositories (always confirmed by a person). Off by default. */
  pipelines: { allowCreate: boolean; allowedQueueIds: number[] };
  repos: { allowCreate: boolean };
  /** Install the Azure DevOps tools natively for agents on the opencode adapter, which the host gives no plugin tools. */
  agentTools: { opencodeNative: boolean };
  approval: ApprovalConfig;
  reconcile: { activeIntervalMinutes: number; dormantIntervalMinutes: number; maxCallsPerTickPerIdentity: number; paused: boolean };
}
/** Roles stored in connection_state (DB CHECK allows only these two). The admin identity is deliberately not a Role. */
export type Role = 'author' | 'reviewer';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown, d = ''): string => (typeof v === 'string' ? v : d);
const bool = (v: unknown, d: boolean): boolean => (typeof v === 'boolean' ? v : d);
const int = (v: unknown, d: number, min: number, max: number): number => (typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.trunc(v))) : d);
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const secret = (v: unknown): SecretRef | undefined => {
  const r = rec(v);
  return r.type === 'secret_ref' && typeof r.secretId === 'string' ? { type: 'secret_ref', secretId: r.secretId, version: r.version as string | number | undefined } : undefined;
};
const identity = (v: unknown): IdentityConfig => {
  const r = rec(v);
  return {
    kind: r.kind === 'pat' ? 'pat' : 'entra', tenantId: str(r.tenantId) || undefined, clientId: str(r.clientId) || undefined, clientIdRef: secret(r.clientIdRef),
    clientSecretRef: secret(r.clientSecretRef), patRef: secret(r.patRef), tokenScope: str(r.tokenScope) || undefined,
    expectedDisplayName: str(r.expectedDisplayName) || undefined,
  };
};

function parseDeployApproval(v: unknown): DeployApprovalConfig {
  const bad = () => { throw new Error('Invalid platformAdmin.deployApproval configuration'); };
  if (v !== undefined && (!v || typeof v !== 'object' || Array.isArray(v))) bad();
  const d = rec(v);
  const keys = ['enabled', 'approverAgentIds', 'environments', 'deployPipelineIds', 'buildPipelineIds', 'imageRepository', 'sourceBranch', 'releaseVerdictFunctions', 'releaseBundle', 'standingApproval'];
  if (Object.keys(d).some(k => !keys.includes(k))) bad();
  if (d.enabled !== undefined && typeof d.enabled !== 'boolean') bad();
  for (const key of ['imageRepository', 'sourceBranch']) if (d[key] !== undefined && (typeof d[key] !== 'string' || (d[key] as string).length > 200)) bad();
  const array = <T>(value: unknown, max: number, kind: 'string' | 'number'): T[] => {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > max || value.some(x => typeof x !== kind)) { bad(); return []; }
    return value as T[];
  };
  const vf = rec(d.releaseVerdictFunctions);
  if (d.releaseVerdictFunctions !== undefined && (!d.releaseVerdictFunctions || typeof d.releaseVerdictFunctions !== 'object' || Array.isArray(d.releaseVerdictFunctions))) bad();
  if (Object.keys(vf).some(k => !['techlead', 'qa', 'security'].includes(k))) bad();
  return {
    enabled: d.enabled === true, approverAgentIds: array<string>(d.approverAgentIds, 1, 'string'), environments: array<string>(d.environments, 20, 'string'),
    deployPipelineIds: array<number>(d.deployPipelineIds, 3, 'number'), buildPipelineIds: array<number>(d.buildPipelineIds, 3, 'number'),
    imageRepository: str(d.imageRepository), sourceBranch: str(d.sourceBranch),
    releaseVerdictFunctions: { techlead: array<string>(vf.techlead, 20, 'string'), qa: array<string>(vf.qa, 20, 'string'), security: array<string>(vf.security, 20, 'string') },
    releaseBundle: parseReleaseBundle(d.releaseBundle),
    standingApproval: parseStandingApproval(d.standingApproval),
  };
}

/** Strict parser for the standing approval block. Range and cross-field rules are returned by validateConfig. */
function parseStandingApproval(v: unknown): StandingApprovalConfig {
  const bad = () => { throw new Error('Invalid platformAdmin.deployApproval.standingApproval configuration'); };
  if (v !== undefined && (!v || typeof v !== 'object' || Array.isArray(v))) bad();
  const r = rec(v);
  const keys = ['enabled', 'policyId', 'grantRef', 'grantIssueId', 'projectId', 'buildPipelineId', 'deployPipelineId', 'environment', 'environmentId', 'proposerAgentIds', 'approverUserIds', 'notBefore', 'expiresAt', 'maxCommitsBehind', 'maxRunsPerDay'];
  if (Object.keys(r).some(k => !keys.includes(k))) bad();
  if (r.enabled !== undefined && typeof r.enabled !== 'boolean') bad();
  for (const k of ['policyId', 'grantRef', 'grantIssueId', 'projectId', 'environment', 'notBefore', 'expiresAt']) if (r[k] !== undefined && (typeof r[k] !== 'string' || (r[k] as string).length > 200)) bad();
  const num = (key: string, d: number): number => { const x = r[key]; if (x === undefined) return d; if (typeof x !== 'number' || !Number.isSafeInteger(x)) { bad(); return d; } return x; };
  const list = (key: string, max: number): string[] => { const x = r[key]; if (x === undefined) return []; if (!Array.isArray(x) || x.length > max || x.some(y => typeof y !== 'string' || y.length > 200)) { bad(); return []; } return x as string[]; };
  return {
    enabled: r.enabled === true, policyId: str(r.policyId), grantRef: str(r.grantRef), grantIssueId: str(r.grantIssueId), projectId: str(r.projectId),
    buildPipelineId: num('buildPipelineId', 0), deployPipelineId: num('deployPipelineId', 0), environment: str(r.environment), environmentId: num('environmentId', 0),
    proposerAgentIds: list('proposerAgentIds', 2), approverUserIds: list('approverUserIds', 10),
    notBefore: str(r.notBefore), expiresAt: str(r.expiresAt),
    maxCommitsBehind: num('maxCommitsBehind', STANDING_DEFAULTS.maxCommitsBehind), maxRunsPerDay: num('maxRunsPerDay', STANDING_DEFAULTS.maxRunsPerDay),
  };
}

export const RELEASE_BUNDLE_DEFAULTS = { ttlMinutes: 120, proposalTtlMinutes: 30, maxBuildAttempts: 2, maxCommitsBehind: 5, maxProposalsPerAgentPerDay: 5 } as const;
/** Strict parser: unknown keys and wrong types throw. Range and cross-field violations are returned by validateConfig; nothing is clamped. */
function parseReleaseBundle(v: unknown): ReleaseBundleConfig {
  const bad = () => { throw new Error('Invalid platformAdmin.deployApproval.releaseBundle configuration'); };
  if (v !== undefined && (!v || typeof v !== 'object' || Array.isArray(v))) bad();
  const r = rec(v);
  const keys = ['enabled', 'projectId', 'buildPipelineId', 'deployPipelineId', 'proposerAgentIds', 'approverUserIds', 'ttlMinutes', 'proposalTtlMinutes', 'maxBuildAttempts', 'maxCommitsBehind', 'maxProposalsPerAgentPerDay'];
  if (Object.keys(r).some(k => !keys.includes(k))) bad();
  if (r.enabled !== undefined && typeof r.enabled !== 'boolean') bad();
  if (r.projectId !== undefined && (typeof r.projectId !== 'string' || r.projectId.length > 100)) bad();
  const num = (key: string, d: number): number => { const x = r[key]; if (x === undefined) return d; if (typeof x !== 'number' || !Number.isSafeInteger(x)) { bad(); return d; } return x; };
  const list = (key: string, max: number): string[] => { const x = r[key]; if (x === undefined) return []; if (!Array.isArray(x) || x.length > max || x.some(y => typeof y !== 'string' || y.length > 200)) { bad(); return []; } return x as string[]; };
  return {
    enabled: r.enabled === true, projectId: str(r.projectId), buildPipelineId: num('buildPipelineId', 0), deployPipelineId: num('deployPipelineId', 0),
    proposerAgentIds: list('proposerAgentIds', 5), approverUserIds: list('approverUserIds', 10),
    ttlMinutes: num('ttlMinutes', RELEASE_BUNDLE_DEFAULTS.ttlMinutes), proposalTtlMinutes: num('proposalTtlMinutes', RELEASE_BUNDLE_DEFAULTS.proposalTtlMinutes),
    maxBuildAttempts: num('maxBuildAttempts', RELEASE_BUNDLE_DEFAULTS.maxBuildAttempts), maxCommitsBehind: num('maxCommitsBehind', RELEASE_BUNDLE_DEFAULTS.maxCommitsBehind),
    maxProposalsPerAgentPerDay: num('maxProposalsPerAgentPerDay', RELEASE_BUNDLE_DEFAULTS.maxProposalsPerAgentPerDay),
  };
}

/** Strict parser for the auto-complete block (ALRAA-3157): unknown keys and wrong types throw; ranges and cross-field rules are returned by validateConfig. */
function parseAutoComplete(v: unknown): AutoCompleteConfig {
  const bad = () => { throw new Error('Invalid platformAdmin.autoComplete configuration'); };
  if (v !== undefined && (!v || typeof v !== 'object' || Array.isArray(v))) bad();
  const r = rec(v);
  const keys = ['enabled', 'proposerAgentIds', 'requiredVerdictFunctions', 'armTtlMinutes', 'maxCompletionsPerDay', 'mergeStrategy', 'deleteSourceBranch'];
  if (Object.keys(r).some((k) => !keys.includes(k))) bad();
  if (r.enabled !== undefined && typeof r.enabled !== 'boolean') bad();
  if (r.deleteSourceBranch !== undefined && typeof r.deleteSourceBranch !== 'boolean') bad();
  if (r.mergeStrategy !== undefined && r.mergeStrategy !== 'squash' && r.mergeStrategy !== 'noFastForward') bad();
  const num = (key: string, d: number): number => { const x = r[key]; if (x === undefined) return d; if (typeof x !== 'number' || !Number.isSafeInteger(x)) { bad(); return d; } return x; };
  const list = (key: string, max: number, d: readonly string[]): string[] => { const x = r[key]; if (x === undefined) return [...d]; if (!Array.isArray(x) || x.length > max || x.some((y) => typeof y !== 'string' || y.length > 100)) { bad(); return []; } return x as string[]; };
  return {
    enabled: r.enabled === true, proposerAgentIds: list('proposerAgentIds', 10, []),
    requiredVerdictFunctions: list('requiredVerdictFunctions', 10, AUTOCOMPLETE_DEFAULTS.requiredVerdictFunctions).map((x) => x.toLowerCase()),
    armTtlMinutes: num('armTtlMinutes', AUTOCOMPLETE_DEFAULTS.armTtlMinutes), maxCompletionsPerDay: num('maxCompletionsPerDay', AUTOCOMPLETE_DEFAULTS.maxCompletionsPerDay),
    mergeStrategy: r.mergeStrategy === 'noFastForward' ? 'noFastForward' : 'squash', deleteSourceBranch: r.deleteSourceBranch !== false,
  };
}

/** Strict parser for the pipeline events block (ALRAA-3167): unknown keys and wrong types throw; ranges and cross-field rules are returned by validateConfig. */
function parsePipelineEvents(v: unknown): PipelineEventsConfig {
  const bad = () => { throw new Error('Invalid pipelineEvents configuration'); };
  if (v !== undefined && (!v || typeof v !== 'object' || Array.isArray(v))) bad();
  const r = rec(v);
  const keys = ['enabled', 'projectId', 'producerPipelineId', 'deployPipelineId', 'repositoryId', 'deployRepositoryId', 'parentIssueId', 'qaAgentId', 'techLeadAgentId'];
  if (Object.keys(r).some(k => !keys.includes(k))) bad();
  if (r.enabled !== undefined && typeof r.enabled !== 'boolean') bad();
  for (const k of ['projectId', 'repositoryId', 'deployRepositoryId', 'parentIssueId', 'qaAgentId', 'techLeadAgentId']) if (r[k] !== undefined && (typeof r[k] !== 'string' || (r[k] as string).length > 100)) bad();
  const num = (key: string, d: number): number => { const x = r[key]; if (x === undefined) return d; if (typeof x !== 'number' || !Number.isSafeInteger(x)) { bad(); return d; } return x; };
  if (r.enabled === true) { // an enabled notifier with a missing or malformed id never parses: it must refuse, not fall back (ALRAA-3167 review)
    for (const k of ['projectId', 'repositoryId', 'deployRepositoryId', 'parentIssueId', 'qaAgentId', 'techLeadAgentId']) if (!UUID.test(String(r[k] ?? ''))) bad();
    if (String(r.deployRepositoryId).toLowerCase() === String(r.repositoryId).toLowerCase()) bad();
  }
  return {
    enabled: r.enabled === true, projectId: str(r.projectId), producerPipelineId: num('producerPipelineId', PIPELINE_EVENTS_FIXED.producerPipelineId), deployPipelineId: num('deployPipelineId', PIPELINE_EVENTS_FIXED.deployPipelineId),
    repositoryId: str(r.repositoryId), deployRepositoryId: str(r.deployRepositoryId), parentIssueId: str(r.parentIssueId), qaAgentId: str(r.qaAgentId), techLeadAgentId: str(r.techLeadAgentId),
  };
}

/** The pipeline events block as it applies: the configured one, or the default (off). */
export function pipelineEventsOf(cfg: Config): PipelineEventsConfig { return cfg.pipelineEvents ?? parsePipelineEvents(undefined); }

function parsePlatformAdmin(v: unknown): PlatformAdminConfig {
  const p = rec(v);
  return {
    enabled: p.enabled === true, deployApproval: parseDeployApproval(p.deployApproval), ...(p.autoComplete !== undefined ? { autoComplete: parseAutoComplete(p.autoComplete) } : {}),
    environments: strs(p.environments).slice(0, 200), secureFiles: strs(p.secureFiles).slice(0, 200),
    pipelineIds: Array.isArray(p.pipelineIds) ? (p.pipelineIds as unknown[]).slice(0, 200).filter((x): x is number => typeof x === 'number') : [],
    variableGroups: Array.isArray(p.variableGroups) ? (p.variableGroups as unknown[]).slice(0, 100).map((g) => {
      const r = rec(g); const secrets: Record<string, SecretRef> = {};
      for (const [k, v] of Object.entries(rec(r.secrets))) { const s = secret(v); if (s) secrets[k] = s; else secrets[k] = { type: 'secret_ref', secretId: '' }; }
      return { name: str(r.name), secrets };
    }) : [],
  };
}

const FN = /^[a-z][a-z0-9_-]{0,30}$/;
export function stagingLightGateOf(cfg: Pick<Config, 'approval'>): StagingLightGateConfig {
  return cfg.approval.stagingLightGate ?? { enabled: false, sensitiveGlobs: [] };
}

function parseStagingLightGate(v: unknown): StagingLightGateConfig {
  const bad = () => { throw new Error('Invalid approval.stagingLightGate configuration'); };
  if (v !== undefined && (!v || typeof v !== 'object' || Array.isArray(v))) bad();
  const r = rec(v);
  if (Object.keys(r).some((k) => k !== 'enabled' && k !== 'sensitiveGlobs' && k !== 'autoRequestReviews')) bad();
  if (r.enabled !== undefined && typeof r.enabled !== 'boolean') bad();
  if (r.autoRequestReviews !== undefined && typeof r.autoRequestReviews !== 'boolean') bad();
  const globs = r.sensitiveGlobs ?? [];
  if (r.sensitiveGlobs === null || !validSensitiveGlobs(globs)) bad();
  return { enabled: r.enabled === true, sensitiveGlobs: globs as string[],
    ...(r.autoRequestReviews === undefined ? {} : { autoRequestReviews: r.autoRequestReviews === true }) };
}

function parseApproval(v: unknown): ApprovalConfig {
  const a = rec(v); const vf = rec(a.verdictFunctions);
  const verdictFunctions: Record<string, string[]> = {};
  for (const [k, ids] of Object.entries(vf)) if (FN.test(k.toLowerCase())) verdictFunctions[k.toLowerCase()] = strs(ids);
  const fns = strs(a.requiredVerdictFunctions).map((x) => x.toLowerCase()).filter((x) => FN.test(x));
  return {
    mode: a.mode === 'approvers' || a.mode === 'both' ? a.mode : 'board',
    approverAgentIds: strs(a.approverAgentIds), requiredVerdictFunctions: Array.isArray(a.requiredVerdictFunctions) ? fns : ['qa', 'security'], verdictFunctions,
    ...(a.stagingLightGate === undefined ? {} : { stagingLightGate: parseStagingLightGate(a.stagingLightGate) }),
    stagingGateAgentIds: strs(a.stagingGateAgentIds), minVerdictVote: a.minVerdictVote === 10 ? 10 : 5,
    requirePipelinePolicy: bool(a.requirePipelinePolicy, true), pipelineOptionalRepositories: strs(a.pipelineOptionalRepositories).filter((x) => x.length <= 100), requireNoActiveThreads: bool(a.requireNoActiveThreads, true), allowUnknownAuthor: bool(a.allowUnknownAuthor, false),
    approvalTimeoutMinutes: int(a.approvalTimeoutMinutes, 240, 15, 10080), escalateToBoardOnTimeout: bool(a.escalateToBoardOnTimeout, true), boardWhenNoApprover: bool(a.boardWhenNoApprover, true), pipelineRunsByApprovers: bool(a.pipelineRunsByApprovers, true),
  };
}

export function parseConfig(raw: unknown): Config {
  const c = rec(raw);
  const org = rec(c.organization), wh = rec(c.webhook), roles = rec(c.roles), rev = rec(c.review), links = rec(c.links), rec_ = rec(c.reconcile), ids = rec(c.identities);
  return {
    organization: { name: str(org.name), hostForm: org.hostForm === 'visualstudio.com' ? 'visualstudio.com' : 'dev.azure.com' },
    projects: (Array.isArray(c.projects) ? c.projects : []).map((p) => {
      const r = rec(p);
      return {
        projectId: str(r.projectId), name: str(r.name), repositories: strs(r.repositories),
        protectedBranches: Array.isArray(r.protectedBranches) ? strs(r.protectedBranches) : ['refs/heads/main'],
        protectedPipelines: Array.isArray(r.protectedPipelines) ? r.protectedPipelines.filter((x): x is number => Number.isInteger(x)) : [],
        stagingGateRepositories: strs(r.stagingGateRepositories),
        paperclipProjectId: str(r.paperclipProjectId) || undefined,
      };
    }),
    identities: { author: identity(ids.author), reviewer: identity(ids.reviewer), ...(ids.admin && typeof ids.admin === 'object' && !Array.isArray(ids.admin) ? { admin: identity(ids.admin) } : {}) },
    platformAdmin: parsePlatformAdmin(c.platformAdmin),
    ...(c.pipelineEvents !== undefined ? { pipelineEvents: parsePipelineEvents(c.pipelineEvents) } : {}),
    webhook: { hookTokenRef: secret(wh.hookTokenRef), basicAuthUser: str(wh.basicAuthUser, 'paperclip'), basicAuthPasswordRef: secret(wh.basicAuthPasswordRef), publicBaseUrl: str(wh.publicBaseUrl) || undefined },
    roles: { authorAgentIds: strs(roles.authorAgentIds), reviewerAgentIds: strs(roles.reviewerAgentIds), operatorAgentIds: strs(roles.operatorAgentIds), everyoneIsAuthor: roles.everyoneIsAuthor === true },
    review: { publishStatus: bool(rev.publishStatus, true), statusGenre: str(rev.statusGenre, 'paperclip'), statusName: str(rev.statusName, 'review'), requireIndependentReviewer: bool(rev.requireIndependentReviewer, true), maxThreadsPerReview: int(rev.maxThreadsPerReview, 40, 1, 200) },
    links: { branchPattern: str(links.branchPattern, DEFAULT_PATTERNS.branchPattern), titleTokenPattern: str(links.titleTokenPattern, DEFAULT_PATTERNS.titleTokenPattern), autoLinkFromBranch: bool(links.autoLinkFromBranch, true), autoLinkFromTitle: bool(links.autoLinkFromTitle, true) },
    pipelines: { allowCreate: rec(c.pipelines).allowCreate === true, allowedQueueIds: Array.isArray(rec(c.pipelines).allowedQueueIds) ? (rec(c.pipelines).allowedQueueIds as unknown[]).filter((x): x is number => Number.isInteger(x) && (x as number) > 0).slice(0, 200) : [] },
    repos: { allowCreate: rec(c.repos).allowCreate === true },
    agentTools: { opencodeNative: rec(c.agentTools).opencodeNative === true },
    approval: parseApproval(c.approval),
    limits: { maxToolCallsPerRun: int(rec(c.limits).maxToolCallsPerRun, 60, 5, 1000) },
    reconcile: { activeIntervalMinutes: int(rec_.activeIntervalMinutes, 10, 5, 1440), dormantIntervalMinutes: int(rec_.dormantIntervalMinutes, 360, 60, 10080), maxCallsPerTickPerIdentity: int(rec_.maxCallsPerTickPerIdentity, 60, 5, 150), paused: bool(rec_.paused, false) },
  };
}

/** Semantic checks beyond the JSON schema. Returns errors (block save) and warnings. */
export function validateConfig(cfg: Config): { ok: boolean; errors: string[]; warnings: string[] } {
  const errors: string[] = [], warnings: string[] = [];
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,49}$/.test(cfg.organization.name)) errors.push('organization.name is required (letters, digits, hyphen)');
  // Saving without projects is how discovery starts (the identities must be saved before projects can be listed): a warning, not an error.
  if (cfg.projects.length === 0) warnings.push('No project is selected yet: nothing is in scope until you discover and tick projects');
  const seen = new Set<string>();
  for (const p of cfg.projects) {
    if (!UUID.test(p.projectId)) errors.push(`project "${p.name || p.projectId}" has an invalid project id`);
    if (seen.has(p.projectId.toLowerCase())) errors.push(`project ${p.projectId} is listed twice`);
    seen.add(p.projectId.toLowerCase());
  }
  const check = (role: Role | 'admin') => {
    const i = cfg.identities[role]!;
    if (i.kind === 'entra') {
      if (!i.tenantId || !UUID.test(i.tenantId)) errors.push(`${role}: tenantId is required for entra`);
      if (i.clientId ? !UUID.test(i.clientId) : !i.clientIdRef) errors.push(`${role}: a client id (or a secret holding it) is required for entra`);
      if (!i.clientSecretRef) errors.push(`${role}: clientSecretRef is required for entra`);
    } else if (!i.patRef) errors.push(`${role}: patRef is required for pat`);
  };
  check('author'); check('reviewer');
  const a = cfg.identities.author, r = cfg.identities.reviewer;
  const same = (a.kind === 'entra' && r.kind === 'entra' && ((a.clientId && a.clientId === r.clientId) || (a.clientIdRef && r.clientIdRef && a.clientIdRef.secretId === r.clientIdRef.secretId))) || (a.patRef && r.patRef && a.patRef.secretId === r.patRef.secretId);
  if (same) errors.push('author and reviewer must be different identities');
  const bound = new Map<string, string>();
  const bind = (name: string, ref?: SecretRef) => { if (!ref) return; const prev = bound.get(ref.secretId); if (prev) errors.push(`${name} reuses the secret of ${prev}; use a dedicated secret`); else bound.set(ref.secretId, name); };
  bind('webhook.hookTokenRef', cfg.webhook.hookTokenRef); bind('webhook.basicAuthPasswordRef', cfg.webhook.basicAuthPasswordRef);
  const pa = cfg.platformAdmin;
  if (cfg.identities.admin) check('admin');
  else if (pa.enabled) errors.push('platformAdmin is enabled but identities.admin is not configured');
  const nameList = (label: string, list: string[]) => {
    if (list.length > PLATFORM_ADMIN_MAX_NAMES) errors.push(`platformAdmin.${label} may hold at most ${PLATFORM_ADMIN_MAX_NAMES} names`);
    const lower = new Set<string>();
    for (const n of list) {
      if (!ADMIN_NAME.test(n) || n.includes('*')) errors.push(`platformAdmin.${label} holds an invalid name`);
      else if (lower.has(n.toLowerCase())) errors.push(`platformAdmin.${label} lists a name twice`);
      lower.add(n.toLowerCase());
    }
  };
  nameList('environments', pa.environments); nameList('secureFiles', pa.secureFiles);
  nameList('variableGroups', pa.variableGroups.map((g) => g.name));
  if (pa.pipelineIds.length > PLATFORM_ADMIN_MAX_PIPELINES) errors.push(`platformAdmin.pipelineIds may hold at most ${PLATFORM_ADMIN_MAX_PIPELINES} ids`);
  if (pa.pipelineIds.some((x) => !Number.isInteger(x) || x <= 0)) errors.push('platformAdmin.pipelineIds must be positive integers');
  if (new Set(pa.pipelineIds).size !== pa.pipelineIds.length) errors.push('platformAdmin.pipelineIds lists an id twice');
  if (pa.enabled && !pa.environments.length && !pa.secureFiles.length) warnings.push('platformAdmin is enabled but no environment or secure file is listed: nothing is allowed');
  for (const role of ['author', 'reviewer', 'admin'] as const) { if (!cfg.identities[role]) continue; const id = cfg.identities[role]!; bind(`${role}.clientSecretRef`, id.clientSecretRef); bind(`${role}.clientIdRef`, id.clientIdRef); bind(`${role}.patRef`, id.patRef); }
  for (const g of pa.variableGroups) {
    const keys = Object.keys(g.secrets);
    if (keys.length > PLATFORM_ADMIN_MAX_SECRETS_PER_GROUP) errors.push(`platformAdmin.variableGroups: a group may bind at most ${PLATFORM_ADMIN_MAX_SECRETS_PER_GROUP} secret variables`);
    for (const k of keys) {
      if (!VARIABLE_NAME.test(k)) errors.push('platformAdmin.variableGroups holds an invalid secret variable name');
      else if (!g.secrets[k]!.secretId) errors.push(`platformAdmin.variableGroups: secret variable ${k} needs a valid secret reference`);
      else if (bound.has(g.secrets[k]!.secretId)) errors.push(`platformAdmin.variableGroups: secret variable ${k} reuses the secret of ${bound.get(g.secrets[k]!.secretId)}; the plugin's own credentials may not be pushed into Azure DevOps`);
    }
  }
  if (!cfg.webhook.hookTokenRef) warnings.push('No webhook token configured: events are ignored, the reconciler is the only source (latency up to the active interval)');
  for (const id of [...cfg.roles.authorAgentIds, ...cfg.roles.reviewerAgentIds, ...cfg.roles.operatorAgentIds]) if (!UUID.test(id)) errors.push(`role list holds an invalid agent id: ${id}`);
  const both = cfg.roles.authorAgentIds.filter((x) => cfg.roles.reviewerAgentIds.includes(x));
  if (both.length && cfg.review.requireIndependentReviewer) errors.push('an agent cannot be both author and reviewer while independent review is required');
  const ap = cfg.approval;
  for (const id of [...ap.approverAgentIds, ...ap.stagingGateAgentIds, ...Object.values(ap.verdictFunctions).flat()]) if (!UUID.test(id)) errors.push(`approval lists an invalid agent id: ${id}`);
  if (ap.mode !== 'board') {
    if (!ap.approverAgentIds.length) errors.push('approval: choose at least one approver agent, or set the mode back to board');
    for (const f of ap.requiredVerdictFunctions) if (!(ap.verdictFunctions[f] ?? []).length) errors.push(`approval: no agent is assigned to the "${f}" verdict function`);
    if (!ap.requiredVerdictFunctions.length) errors.push('approval: at least one verdict function (for example qa) must be required');
    const verdictAgents = new Set(Object.values(ap.verdictFunctions).flat().map((x) => x.toLowerCase()));
    const seenIn = new Map<string, string>();
    for (const [fn, ids] of Object.entries(ap.verdictFunctions)) for (const id of ids) { const k = id.toLowerCase(); const prev = seenIn.get(k); if (prev && prev !== fn) errors.push(`approval: one agent cannot give both the ${prev} and the ${fn} verdict`); seenIn.set(k, fn); }
    for (const id of ap.approverAgentIds) if (verdictAgents.has(id.toLowerCase())) errors.push('approval: an approver cannot also give a verdict (separation of duties)');
    for (const id of verdictAgents) if (!cfg.roles.reviewerAgentIds.some((x) => x.toLowerCase() === id)) errors.push('approval: every verdict agent must be a reviewer');
    if (cfg.projects.some((p) => p.stagingGateRepositories.length) && !ap.stagingGateAgentIds.length) errors.push('approval: a staging gate is set for a repository but no agent may post the gate result');
  }
  const da = pa.deployApproval;
  const deployError = (message: string) => errors.push(`platformAdmin.deployApproval: ${message}`);
  const sameAgent = (ids: string[], id: string) => ids.some(x => x.toLowerCase() === id.toLowerCase());
  if (da.enabled && (!pa.enabled || !cfg.identities.admin)) deployError('enabled requires platformAdmin.enabled and identities.admin');
  if (da.approverAgentIds.length > 1 || (da.enabled && da.approverAgentIds.length !== 1)) deployError('choose exactly one approver when enabled');
  nameList('deployApproval.environments', da.environments);
  if (da.environments.some(n => /prod/i.test(n) || !pa.environments.includes(n))) deployError('environments must be non-production exact members of platformAdmin.environments');
  const assigned = new Set<string>();
  for (const [fn, ids] of Object.entries(da.releaseVerdictFunctions)) {
    if (ids.length > 20 || (da.enabled && !ids.length)) deployError(`invalid ${fn} agent count`);
    for (const id of ids) {
      if (!UUID.test(id)) deployError('invalid verdict agent id');
      if (assigned.has(id.toLowerCase())) deployError('each agent may hold only one release function, without duplicates');
      assigned.add(id.toLowerCase());
      if (!sameAgent(cfg.roles.reviewerAgentIds, id)) deployError('every verdict agent must be a reviewer');
    }
  }
  for (const id of da.approverAgentIds) {
    if (!UUID.test(id)) deployError('invalid approver agent id');
    if (cfg.roles.everyoneIsAuthor || sameAgent(cfg.roles.authorAgentIds, id) || sameAgent(cfg.roles.reviewerAgentIds, id) || assigned.has(id.toLowerCase()) || Object.values(ap.verdictFunctions).some(ids => sameAgent(ids, id))) deployError('approver must not be an author, reviewer or verdict agent');
  }
  for (const ids of [da.deployPipelineIds, da.buildPipelineIds]) if (ids.length > 3 || (da.enabled && !ids.length) || ids.some(id => !Number.isSafeInteger(id) || id <= 0) || new Set(ids).size !== ids.length) deployError('pipeline lists require 1..3 distinct positive integers when enabled');
  if (da.enabled && !da.environments.length) deployError('at least one environment is required');
  if ((da.enabled || da.imageRepository) && !/^[a-z0-9]+(?:[.-][a-z0-9]+)*(?::[0-9]+)?\/[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*$/.test(da.imageRepository)) deployError('imageRepository must be an exact registry/repository, without tags, digests or wildcards');
  if ((da.enabled || da.sourceBranch) && (!/^refs\/heads\/[A-Za-z0-9._/-]+$/.test(da.sourceBranch) || da.sourceBranch.includes('..') || da.sourceBranch.endsWith('/'))) deployError('sourceBranch must be an exact refs/heads branch');
  validateReleaseBundle(cfg, errors);
  validateStandingApproval(cfg, errors);
  validateStagingLightGate(cfg, errors);
  validateAutoComplete(cfg, errors);
  validatePipelineEvents(cfg, errors);
  return { ok: errors.length === 0, errors, warnings };
}

/** Pipeline events rules (ALRAA-3167). The bounds always hold; the scope and the ids are checked when enabled. */
function validatePipelineEvents(cfg: Config, errors: string[]): void {
  const pe = pipelineEventsOf(cfg);
  const e = (m: string) => errors.push(`pipelineEvents: ${m}`);
  if (!Number.isSafeInteger(pe.producerPipelineId) || pe.producerPipelineId <= 0 || !Number.isSafeInteger(pe.deployPipelineId) || pe.deployPipelineId <= 0) e('pipeline ids must be positive integers');
  if (pe.enabled && pe.producerPipelineId === pe.deployPipelineId) e('producerPipelineId and deployPipelineId must differ');
  if (!pe.enabled) return;
  if (cfg.organization.name.toLowerCase() !== PIPELINE_EVENTS_FIXED.org) e(`organization must be ${PIPELINE_EVENTS_FIXED.org}`);
  const project = cfg.projects.find((p) => p.projectId.toLowerCase() === pe.projectId.toLowerCase());
  if (!pe.projectId || !project) e('projectId must be one of projects[]');
  if (project && project.name.toLowerCase() !== PIPELINE_EVENTS_FIXED.project) e(`projectId must be the ${PIPELINE_EVENTS_FIXED.project} project`);
  if (pe.producerPipelineId !== PIPELINE_EVENTS_FIXED.producerPipelineId || pe.deployPipelineId !== PIPELINE_EVENTS_FIXED.deployPipelineId) e(`pipelines are fixed: build ${PIPELINE_EVENTS_FIXED.producerPipelineId}, deploy ${PIPELINE_EVENTS_FIXED.deployPipelineId}`);
  if (!UUID.test(pe.repositoryId)) e('repositoryId must be a UUID');
  if (pe.enabled && pe.repositoryId.toLowerCase() !== PIPELINE_EVENTS_FIXED.repositoryId) e(`repositoryId must be the approved KippiOwl repository ${PIPELINE_EVENTS_FIXED.repositoryId}`);
  if (!UUID.test(pe.deployRepositoryId)) e('deployRepositoryId must be the UUID of the repository the deploy pipeline (138) lives in');
  if (pe.enabled && pe.deployRepositoryId.toLowerCase() === pe.repositoryId.toLowerCase()) e('deployRepositoryId must differ from repositoryId');
  if (!UUID.test(pe.parentIssueId)) e('parentIssueId must be the id of the parent issue created issues are filed under');
  if (!UUID.test(pe.qaAgentId) || !UUID.test(pe.techLeadAgentId)) e('qaAgentId and techLeadAgentId must be agent ids');
  if (pe.qaAgentId.toLowerCase() === pe.techLeadAgentId.toLowerCase()) e('qaAgentId and techLeadAgentId must differ');
}

/** The auto-complete block as it applies: the configured one, or the default (off). */
export function autoCompleteOf(cfg: Config): AutoCompleteConfig { return cfg.platformAdmin.autoComplete ?? parseAutoComplete(undefined); }

function validateStagingLightGate(cfg: Config, errors: string[]): void {
  const light = stagingLightGateOf(cfg);
  const ap = cfg.approval;
  const e = (m: string) => errors.push(`approval.stagingLightGate: ${m}`);
  const has = (ids: string[], id: string) => ids.some((x) => x.toLowerCase() === id.toLowerCase());
  for (const id of ap.verdictFunctions.techlead ?? []) {
    if (!has(cfg.roles.reviewerAgentIds, id)) e('every TechLead verdict agent must be a reviewer');
    if (has(ap.approverAgentIds, id) || has(ap.verdictFunctions.security ?? [], id)) e('a TechLead verdict agent cannot also be an approver or a Security verdict agent');
  }
  if (!light.enabled) return;
  if (!light.sensitiveGlobs.length) e('enabled requires at least one sensitive glob');
  if (cfg.organization.name.toLowerCase() !== AUTOCOMPLETE_FIXED.org || !cfg.projects.some((p) =>
    p.name.toLowerCase() === AUTOCOMPLETE_FIXED.project && (!p.repositories.length || p.repositories.some((r) => [AUTOCOMPLETE_FIXED.repository.toLowerCase(), KIPPIOWL_REPOSITORY_ID].includes(r.toLowerCase()))))) {
    e('enabled requires the fixed KippiOwl repository scope in projects[]');
  }
  for (const fn of ['techlead', 'security']) {
    const ids = ap.verdictFunctions[fn] ?? [];
    if (!ids.length || ids.some((id) => !has(cfg.roles.reviewerAgentIds, id))) e(`enabled requires reviewer agents for ${fn}`);
  }
}

/** Auto-complete rules (ALRAA-3157). Bounds always hold; the scope and the agents are checked when enabled. */
function validateAutoComplete(cfg: Config, errors: string[]): void {
  const ac = autoCompleteOf(cfg);
  const e = (m: string) => errors.push(`platformAdmin.autoComplete: ${m}`);
  const within = (name: string, x: number, min: number, max: number) => { if (!Number.isInteger(x) || x < min || x > max) e(`${name} must be between ${min} and ${max}`); };
  within('armTtlMinutes', ac.armTtlMinutes, 15, AUTOCOMPLETE_MAX_TTL_MINUTES); within('maxCompletionsPerDay', ac.maxCompletionsPerDay, 1, AUTOCOMPLETE_MAX_PER_DAY);
  if (!stagingLightGateOf(cfg).enabled && !ac.requiredVerdictFunctions.includes('security')) e('requiredVerdictFunctions must include security');
  if (!ac.enabled) return;
  if (cfg.organization.name.toLowerCase() !== AUTOCOMPLETE_FIXED.org) e(`organization must be ${AUTOCOMPLETE_FIXED.org}`);
  if (!cfg.projects.some((p) => p.name.toLowerCase() === AUTOCOMPLETE_FIXED.project)) e(`the ${AUTOCOMPLETE_FIXED.project} project must be in projects[]`);
  if (!ac.proposerAgentIds.length) e('proposerAgentIds needs at least one author or operator agent');
  const is = (ids: string[], id: string) => ids.some((x) => x.toLowerCase() === id.toLowerCase());
  for (const id of ac.proposerAgentIds) {
    if (!UUID.test(id)) e('proposerAgentIds holds an invalid agent id');
    if (!is([...cfg.roles.authorAgentIds, ...cfg.roles.operatorAgentIds], id)) e('every proposer must be an author or an operator agent');
    if (is(cfg.roles.reviewerAgentIds, id) || is(cfg.approval.approverAgentIds, id)) e('a proposer cannot be a reviewer or an approver');
  }
  for (const fn of ac.requiredVerdictFunctions) if (!(cfg.approval.verdictFunctions[fn] ?? []).length) e(`no agent is assigned to the "${fn}" verdict function`);
}

/** Standing approval rules (ALRAA-3117). Checked only when enabled, except the bounds, which always hold. */
function validateStandingApproval(cfg: Config, errors: string[]): void {
  const sa = cfg.platformAdmin.deployApproval.standingApproval, da = cfg.platformAdmin.deployApproval;
  const e = (m: string) => errors.push(`platformAdmin.deployApproval.standingApproval: ${m}`);
  const within = (name: string, x: number, min: number, max: number) => { if (!Number.isInteger(x) || x < min || x > max) e(`${name} must be between ${min} and ${max}`); };
  within('maxCommitsBehind', sa.maxCommitsBehind, 0, 20); within('maxRunsPerDay', sa.maxRunsPerDay, 1, 20);
  if (!sa.enabled) return;
  if (!cfg.platformAdmin.enabled || !da.enabled || !cfg.identities.admin) e('enabled requires platformAdmin.enabled, deployApproval.enabled and identities.admin');
  if (!cfg.identities.author) e('enabled requires identities.author');
  if (!/^[a-z0-9][a-z0-9-]{2,63}$/.test(sa.policyId)) e('policyId must be 3 to 64 lower-case letters, digits or hyphens');
  if (!sa.grantRef.trim()) e('grantRef is required: the decision revision that grants this policy');
  if (!UUID.test(sa.grantIssueId)) e('grantIssueId must be the id of the issue that carries the activation card');
  const project = cfg.projects.find(p => p.projectId.toLowerCase() === sa.projectId.toLowerCase());
  if (!sa.projectId || !project) e('projectId must be one of projects[]');
  // Fixed scope: any other organization, project or pipeline is refused here, even when it is in the general allowlists.
  if (cfg.organization.name.toLowerCase() !== STANDING_FIXED.org) e(`organization must be ${STANDING_FIXED.org}`);
  if (project && project.name.toLowerCase() !== STANDING_FIXED.project) e(`projectId must be the ${STANDING_FIXED.project} project`);
  if (sa.buildPipelineId !== STANDING_FIXED.buildPipelineId || sa.deployPipelineId !== STANDING_FIXED.deployPipelineId) e(`pipelines are fixed: build ${STANDING_FIXED.buildPipelineId}, deploy ${STANDING_FIXED.deployPipelineId}`);
  if (!da.imageRepository) e('deployApproval.imageRepository is required');
  if (da.sourceBranch !== 'refs/heads/main') e('deployApproval.sourceBranch must be refs/heads/main');
  for (const [name, id, list] of [['buildPipelineId', sa.buildPipelineId, da.buildPipelineIds], ['deployPipelineId', sa.deployPipelineId, da.deployPipelineIds]] as const) {
    if (!Number.isSafeInteger(id) || id <= 0) e(`${name} is required`);
    else if (!list.includes(id)) e(`${name} must be in deployApproval.${name === 'buildPipelineId' ? 'buildPipelineIds' : 'deployPipelineIds'}`);
  }
  if (sa.buildPipelineId === sa.deployPipelineId) e('buildPipelineId and deployPipelineId must differ');
  if (!da.environments.includes(sa.environment)) e('environment must be one of deployApproval.environments (the private staging environment)');
  // The environment is pinned by its Azure DevOps id as well as its name: the id is what the run's target is checked against (ALRAA-3117 round 2).
  if (!Number.isSafeInteger(sa.environmentId) || sa.environmentId <= 0) e('environmentId is required: the Azure DevOps id of the private staging environment');
  if (!sa.proposerAgentIds.length) e('proposerAgentIds needs one or two operator agents');
  if (new Set(sa.proposerAgentIds.map(x => x.toLowerCase())).size !== sa.proposerAgentIds.length) e('proposerAgentIds lists an agent twice');
  const releaseAgents = Object.values(da.releaseVerdictFunctions).flat();
  const is = (ids: string[], id: string) => ids.some(x => x.toLowerCase() === id.toLowerCase());
  for (const id of sa.proposerAgentIds) {
    if (!UUID.test(id)) e('proposerAgentIds holds an invalid agent id');
    if (!is(cfg.roles.operatorAgentIds, id)) e('every proposer must be in roles.operatorAgentIds (only operators may queue runs)');
    if (is(cfg.roles.reviewerAgentIds, id) || is(releaseAgents, id) || is(da.approverAgentIds, id)) e('a proposer cannot be a reviewer, a release attestation agent or an approver');
  }
  if (!sa.approverUserIds.length || sa.approverUserIds.some(x => !x.trim())) e('approverUserIds is required: the people who may activate the policy');
  const from = Date.parse(sa.notBefore), until = Date.parse(sa.expiresAt);
  if (!Number.isFinite(from) || !Number.isFinite(until)) e('notBefore and expiresAt must be ISO 8601 times');
  else {
    if (until <= from) e('expiresAt must be after notBefore');
    if (until - from > STANDING_MAX_WINDOW_MS) e('the validity window may be at most 35 days');
  }
}

function validateReleaseBundle(cfg: Config, errors: string[]): void {
  const rb = cfg.platformAdmin.deployApproval.releaseBundle, da = cfg.platformAdmin.deployApproval;
  const e = (m: string) => errors.push(`platformAdmin.deployApproval.releaseBundle: ${m}`);
  const within = (name: string, x: number, min: number, max: number) => { if (!Number.isInteger(x) || x < min || x > max) e(`${name} must be between ${min} and ${max}`); };
  within('ttlMinutes', rb.ttlMinutes, 1, 120); within('proposalTtlMinutes', rb.proposalTtlMinutes, 1, 60); within('maxBuildAttempts', rb.maxBuildAttempts, 1, 2);
  within('maxCommitsBehind', rb.maxCommitsBehind, 0, 20); within('maxProposalsPerAgentPerDay', rb.maxProposalsPerAgentPerDay, 1, 20);
  if (!rb.enabled) return;
  if (!cfg.platformAdmin.enabled || !da.enabled || !cfg.identities.admin) e('enabled requires platformAdmin.enabled, deployApproval.enabled and identities.admin');
  if (!cfg.identities.author) e('enabled requires identities.author');
  const project = cfg.projects.find(p => p.projectId.toLowerCase() === rb.projectId.toLowerCase());
  if (!rb.projectId || !project) e('projectId must be one of projects[]');
  for (const [name, id, list] of [['buildPipelineId', rb.buildPipelineId, da.buildPipelineIds], ['deployPipelineId', rb.deployPipelineId, da.deployPipelineIds]] as const) {
    if (!Number.isSafeInteger(id) || id <= 0) e(`${name} is required`);
    else {
      if (!list.includes(id)) e(`${name} must be in deployApproval.${name === 'buildPipelineId' ? 'buildPipelineIds' : 'deployPipelineIds'}`);
      if (cfg.projects.some(p => p.protectedPipelines.includes(id))) e(`${name} is a protected pipeline; a bundle never lifts a protected pipeline`);
    }
  }
  if (rb.buildPipelineId === rb.deployPipelineId) e('buildPipelineId and deployPipelineId must differ');
  if (da.sourceBranch !== 'refs/heads/main') e('deployApproval.sourceBranch must be refs/heads/main');
  if (!rb.proposerAgentIds.length || rb.proposerAgentIds.length > 5) e('proposerAgentIds needs 1 to 5 agents');
  if (new Set(rb.proposerAgentIds.map(x => x.toLowerCase())).size !== rb.proposerAgentIds.length) e('proposerAgentIds lists an agent twice');
  const releaseAgents = Object.values(da.releaseVerdictFunctions).flat();
  for (const id of rb.proposerAgentIds) {
    const is = (ids: string[]) => ids.some(x => x.toLowerCase() === id.toLowerCase());
    if (!UUID.test(id)) e('proposerAgentIds holds an invalid agent id');
    if (!is(cfg.roles.authorAgentIds)) e('every proposer must be in roles.authorAgentIds');
    if (is(cfg.roles.reviewerAgentIds) || is(releaseAgents) || is(da.approverAgentIds)) e('a proposer cannot be a reviewer, a release attestation agent or the deploy approver');
  }
  if (!rb.approverUserIds.length || rb.approverUserIds.some(x => !x.trim())) e('approverUserIds is required and non-empty (the host does not expose the board role of a person who accepts a card)');
}
