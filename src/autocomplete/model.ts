// Scoped, head-bound auto-complete (ALRAA-3157, design ALRAA-3153): the pure rules. No I/O. Live facts are read by engine.ts and passed in as plain values,
// so every rule here is testable without Azure DevOps.
import { AUTOCOMPLETE_FIXED, type ApprovalConfig } from '../config.ts';
import { functionSatisfied, type VerdictFact } from '../tools/approval.ts';

/** completed_unattributed: the pull request completed at the armed head, but this request's own dispatch is not evidenced (it is not attributed to automation). */
export type AutoCompleteState = 'armed' | 'applying' | 'applied' | 'failed' | 'uncertain' | 'retired' | 'cancelled' | 'completed_unattributed';
/** States that count as one open request: the unique index allows one per company, repository and pull request. */
export const OPEN_STATES: readonly AutoCompleteState[] = ['armed', 'applying', 'uncertain'];
/** Codes after which an armed request is retired for good. Any other not-ready code keeps it armed until the next observation. */
export const RETIRING_CODES: ReadonlySet<string> = new Set(['head_changed', 'expired', 'disabled', 'out_of_scope', 'not_active', 'authority_revoked', 'unlinked']);
/** Azure DevOps thread statuses that no longer block: a thread in any other status (or with no status) blocks, so an unknown status fails closed. */
export const RESOLVED_THREAD_STATUSES: ReadonlySet<string> = new Set(['fixed', 'wontfix', 'closed', 'bydesign']);

const lc = (x: string) => x.toLowerCase();
const HOLD_ISSUE_STATES = new Set(['cancelled', 'blocked', 'done']);
const BOUND_ISSUE_STATES = new Set(['in_progress', 'in_review']);

/** The scope of one request, from the live pull request and the pinned repository id. Any mismatch refuses with a stable code. */
export interface ScopeFacts { org: string; projectName: string; repoName: string; repoId: string; pinnedRepoId: string | null; targetRef: string; sourceRef: string; forked: boolean }
export function scopeRefusal(f: ScopeFacts): string | null {
  if (lc(f.org) !== AUTOCOMPLETE_FIXED.org) return 'out_of_scope';
  if (lc(f.projectName) !== AUTOCOMPLETE_FIXED.project) return 'out_of_scope';
  if (lc(f.repoName) !== lc(AUTOCOMPLETE_FIXED.repository)) return 'out_of_scope';
  if (!f.repoId || f.pinnedRepoId === null || lc(f.repoId) !== lc(f.pinnedRepoId)) return 'out_of_scope';
  if (f.targetRef !== AUTOCOMPLETE_FIXED.targetRef) return 'out_of_scope';
  // The source must be a branch of the same repository (no fork) and must not be the target itself.
  if (f.forked || !f.sourceRef.startsWith('refs/heads/') || f.sourceRef === AUTOCOMPLETE_FIXED.targetRef) return 'out_of_scope';
  return null;
}

/** The name-level scope of an arm or cancel call: checked before any Azure DevOps call. */
export function argsScopeRefusal(o: { org: string; project?: string; repository?: string }): string | null {
  if (lc(o.org) !== AUTOCOMPLETE_FIXED.org) return 'out_of_scope';
  if (o.project !== undefined && lc(o.project) !== AUTOCOMPLETE_FIXED.project) return 'out_of_scope';
  if (!o.repository || lc(o.repository) !== lc(AUTOCOMPLETE_FIXED.repository)) return 'out_of_scope';
  return null;
}

/** Everything a readiness decision reads, from live state at one moment. */
export interface ReadyFacts {
  nowMs: number; expiresAtMs: number;
  /** The head the request was armed on (H0) and the pull request's head now. */
  armedHead: string; headNow: string;
  /** The problems the existing completion gate reports (status, draft, merge, blocking policies, review status, rejecting votes). Empty when none. */
  completionProblems: string[];
  /** Latest verdict per agent on the armed head. The arming agent's own verdict never counts. */
  verdicts: VerdictFact[]; approval: ApprovalConfig; requiredFunctions: string[]; armedBy: string;
  /** Active or pending non-system threads; null when they could not be read. */
  threads: number | null;
  /** Active label names; null when they could not be read. */
  labels: string[] | null;
  /** The bound issue: null when it does not exist or cannot be read. */
  issue: { status: string; assigneeAgentId: string | null } | null;
  /** The arming agent is still an operator, or a proposer that authored this pull request. */
  authorized: boolean;
  /** The pull request is still linked to the bound issue in the ledger. */
  linked: boolean;
  /** The policy evaluations were read and every entry was well formed. */
  policiesReadable: boolean;
  /** Completions already claimed on this UTC day, and the cap. `capCheck` false skips the cap (the claim itself enforces it). */
  dailyUsed: number; dailyMax: number; capCheck: boolean;
}
export interface Readiness { ok: boolean; /** The first failing code, or null. */ code: string | null; /** Every failing condition, as plain text. */ reasons: string[] }

/**
 * Every rule of section 4 of the design, in order. The first code is the one recorded; every failing condition is listed.
 * A changed head or an expired request is always terminal. Unreadable inputs are not ready (fail closed).
 */
export function readiness(f: ReadyFacts): Readiness {
  const hits: Array<{ code: string; reason: string }> = [];
  if (f.nowMs >= f.expiresAtMs) hits.push({ code: 'expired', reason: 'the armed request has expired' });
  if (lc(f.headNow) !== lc(f.armedHead)) hits.push({ code: 'head_changed', reason: `the head moved from ${f.armedHead.slice(0, 7)} to ${f.headNow.slice(0, 7)}` });
  for (const p of f.completionProblems) hits.push({ code: 'not_ready', reason: p });
  for (const fn of f.requiredFunctions) {
    const onHead = f.verdicts.filter((v) => v.agentId.toLowerCase() !== lc(f.armedBy));
    if (!functionSatisfied(fn, onHead, f.approval)) hits.push({ code: 'verdict_missing', reason: `no ${fn} verdict of approved on head ${f.armedHead.slice(0, 7)} from an agent other than the arming agent` });
  }
  if (!f.authorized) hits.push({ code: 'authority_revoked', reason: 'the arming agent is no longer an operator, or a proposer that authored this pull request' });
  if (!f.linked) hits.push({ code: 'unlinked', reason: 'the pull request is no longer linked to the bound issue' });
  if (!f.policiesReadable) hits.push({ code: 'policies_unreadable', reason: 'the policy evaluations could not be read' });
  if (f.threads === null) hits.push({ code: 'threads_unreadable', reason: 'review threads could not be read' });
  else if (f.threads > 0) hits.push({ code: 'threads_active', reason: `${f.threads} review thread(s) are still active` });
  if (f.labels === null) hits.push({ code: 'hold_unreadable', reason: 'labels could not be read' });
  else if (f.labels.some((x) => lc(x) === 'hold')) hits.push({ code: 'hold', reason: 'the pull request has the hold label' });
  if (!f.issue) hits.push({ code: 'issue_unbound', reason: 'the bound issue could not be read' });
  else if (f.issue.assigneeAgentId === null || lc(f.issue.assigneeAgentId) !== lc(f.armedBy)) hits.push({ code: 'hold', reason: 'the bound issue is no longer assigned to the arming agent' });
  else if (HOLD_ISSUE_STATES.has(f.issue.status)) hits.push({ code: 'hold', reason: `the bound issue is ${f.issue.status}` });
  else if (!BOUND_ISSUE_STATES.has(f.issue.status)) hits.push({ code: 'issue_unbound', reason: `the bound issue is ${f.issue.status}, not in progress or in review` });
  if (f.capCheck && f.dailyUsed >= f.dailyMax) hits.push({ code: 'daily_cap', reason: `the daily cap of ${f.dailyMax} completions is reached for this UTC day` });
  return { ok: hits.length === 0, code: hits[0]?.code ?? null, reasons: hits.map((h) => h.reason) };
}

/** The UTC day of an instant, as [start, end) ISO strings. */
export function utcDayBounds(ms: number): { day: string; startIso: string; endIso: string } {
  const d = new Date(ms); const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  return { day: new Date(start).toISOString().slice(0, 10), startIso: new Date(start).toISOString(), endIso: new Date(start + 86400_000).toISOString() };
}
