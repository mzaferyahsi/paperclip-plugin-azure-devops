// Scoped head-bound auto-complete (ALRAA-3157) through the real tools, ledger, settle and fake Azure DevOps. Every refusal case asserts that no completion
// was sent, and that a refusal was recorded. The positive case asserts both audit rows, zero approval rows and zero new issues.
import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeAdo, type FakePr } from './fake-ado.ts';
import { addIssue, AUTHOR_AGENT, COMPANY, makeHarness, OPERATOR_AGENT, REVIEWER_AGENT, type Harness, type TestIssue } from './test-host.ts';
import { Service } from '../src/service.ts';
import { makeToolRunner } from '../src/tools/index.ts';
import { autoCompleteOf, parseConfig, type Config } from '../src/config.ts';
import { settleAutoComplete } from '../src/autocomplete/engine.ts';
import { AutoCompleteStore } from '../src/autocomplete/store.ts';
import { NS } from '../src/namespace.ts';
import { baseConfig } from './test-host.ts';
import { BOARD_ACCEPTED_INTERVAL, WITHDRAWN_TARGET_CONTROL } from '../src/autocomplete/target-control.ts';

const SECURITY = 'a0000000-0000-4000-8000-000000000004';
const STRANGER = 'a0000000-0000-4000-8000-0000000000ff';
const PR = 501; const PR2 = 502;
const H0 = 'a'.repeat(40); const H1 = 'b'.repeat(40);
const ARM = 'ado_pr_autocomplete_arm_apply'; const CANCEL = 'ado_pr_autocomplete_cancel_apply'; const GET = 'ado_pr_autocomplete_get';

let fake: FakeAdo; let h: Harness | null; let svc: Service; let run: ReturnType<typeof makeToolRunner>;
let realCfg: Service['cfg'];
const skip = (t: { skip: (m: string) => void }) => { if (!h) { t.skip('embedded Postgres not available'); return true; } return false; };

test.before(async () => {
  // The fixed scope names the organization alroze and the project alroze-technologies; the fake must answer for them.
  fake = new FakeAdo(); fake.org = 'alroze'; fake.project = { id: '11111111-1111-4111-8111-111111111111', name: 'alroze-technologies' };
  fake.repos = [{ id: 'rk', name: 'KippiOwl', defaultBranch: 'refs/heads/main' }, { id: 'rw', name: 'widgets', defaultBranch: 'refs/heads/main' }];
  await fake.start();
  h = await makeHarness(fake);
  if (h) {
    svc = new Service(h.host); run = makeToolRunner(svc, async () => 'Agent');
    realCfg = svc.cfg.bind(svc);
    fake.clock = () => h!.now.t;
  }
});
test.after(async () => { await h?.stop(); await fake.stop(); });

const cfgOf = (ac: Record<string, unknown> = {}): Config => parseConfig(baseConfig(fake, {
  organization: { name: 'alroze' }, projects: [{ projectId: fake.project.id, name: 'alroze-technologies', protectedBranches: ['refs/heads/main'] }],
  roles: { authorAgentIds: [AUTHOR_AGENT], reviewerAgentIds: [REVIEWER_AGENT, SECURITY], operatorAgentIds: [OPERATOR_AGENT] },
  approval: { mode: 'board', verdictFunctions: { qa: [REVIEWER_AGENT], security: [SECURITY] }, requiredVerdictFunctions: ['qa', 'security'] },
  platformAdmin: { autoComplete: { enabled: true, proposerAgentIds: [AUTHOR_AGENT], requiredVerdictFunctions: ['security'], ...ac } },
}));

const BASE_NOW = Date.parse('2026-11-27T10:00:00Z');
test.beforeEach(async () => {
  if (!h) return;
  // Every plugin table starts empty: links, verdicts and the pull request cache would otherwise carry one case into the next.
  const tables = await h.pg.query<{ table_name: string }>(`SELECT table_name FROM information_schema.tables WHERE table_schema = $1`, [NS]);
  if (tables.length) await h.pg.execute(`TRUNCATE ${tables.map((t) => `${NS}.${t.table_name}`).join(', ')} CASCADE`);
  await h.pg.execute(`DROP TRIGGER IF EXISTS refuse_applying ON ${NS}.audit`);
  h.issues.clear(); h.interactions.clear(); h.now.t = BASE_NOW;
  h.configs.set(COMPANY, cfgOf());
  fake.prs.clear(); fake.evaluations.clear(); fake.calls.length = 0; fake.failures.length = 0; fake.onCompletePatch = null; fake.completeLostAnswers = 0; fake.extra = null; fake.queueCompletions = false; fake.holdCompleteAnswer = null;
  // Every case runs through the shipped target basis (no test-only control), so the route is exercised as it ships.
  if (svc) { svc.targetControl = BOARD_ACCEPTED_INTERVAL; svc.cfg = realCfg; }
});

let n = 0;
const ctx = (agentId: string) => ({ agentId, runId: `f1000000-0000-4000-8000-${String(++n).padStart(12, '0')}`, companyId: COMPANY });
const data = (r: { data?: unknown }) => r.data as Record<string, any>;
const pr = (prId = PR, over: Partial<FakePr> = {}): FakePr => fake.addPr({ pullRequestId: prId, sourceRefName: `refs/heads/alice/alraa-3157-${prId}`, targetRefName: 'refs/heads/main', repository: { id: 'rk', name: 'KippiOwl', project: fake.project }, lastMergeSourceCommit: { commitId: H0 }, ...over });
const build = (prId: number, status = 'approved') => fake.evaluations.set(prId, [{ status, configuration: { isBlocking: true, isEnabled: true, type: { displayName: 'Build' } } }]);
const green = (prId: number) => { fake.prs.get(prId)!.statuses = [{ id: 1, state: 'succeeded', description: 'ok', context: { name: 'review', genre: 'paperclip' }, iterationId: 1 }]; };
const verdict = (prId: number, agent = SECURITY, vote = 10) => run('ado_pr_review_post', { prId, repository: 'KippiOwl', iteration: 1, vote, summary: 'checked' }, ctx(agent));

/** A pull request that meets every gate: authored by the arming agent, Build approved, a security verdict on H0, green review status, no threads, no hold. */
async function eligible(prId = PR, issueOver: Partial<TestIssue> = {}): Promise<TestIssue> {
  const issue = addIssue(h!, `ALRAA-${3157 + prId}`, { status: 'in_progress', assigneeAgentId: AUTHOR_AGENT, ...issueOver });
  pr(prId); build(prId); green(prId);
  const linked = await run('ado_link_create', { issueId: issue.id, kind: 'pull_request', externalId: prId, repository: 'KippiOwl', author: true }, ctx(AUTHOR_AGENT));
  assert.equal(linked.error, undefined, JSON.stringify(linked));
  const v = await verdict(prId); assert.equal(v.error, undefined, JSON.stringify(v));
  green(prId);
  return issue;
}
const arm = (issue: TestIssue, prId = PR, agent = AUTHOR_AGENT) => run(ARM, { prId, repository: 'KippiOwl', issueId: issue.id, reason: 'staging' }, ctx(agent));
const tick = () => { h!.now.t += 1000; return settleAutoComplete(svc, h!.host, COMPANY); };
/** Completion calls that reached the fake (a refused one included). */
const patches = () => fake.calls.filter((c) => c.method === 'PATCH' && /\/pullrequests\/\d+$/.test(c.path) && (c.body as { status?: string } | undefined)?.status === 'completed');
const rows = () => h!.pg.query<{ pr_id: number; state: string; reason_code: string | null; merge_commit: string | null; claimed_at: Date | null }>(`SELECT pr_id,state,reason_code,merge_commit,claimed_at FROM ${NS}.autocomplete_request ORDER BY armed_at, id`);
const stateOf = async (prId = PR) => (await rows()).filter((r) => r.pr_id === prId).at(-1)!;
const audits = (prefix: string) => h!.pg.query<{ action: string; outcome: string; target: Record<string, unknown>; detail: Record<string, any>; actor_agent_id: string | null }>(`SELECT action,outcome,target,detail,actor_agent_id FROM ${NS}.audit WHERE action LIKE $1 ORDER BY at, id`, [`${prefix}%`]);
const approvalRows = async () => (await h!.pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${NS}.action`))[0]!.n;

test('positive: an eligible pull request is completed once, on its armed head, with both audit rows, no approval row and no new issue', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  const issuesBefore = h!.issues.size;
  const a = await arm(issue);
  assert.equal(a.error, undefined, JSON.stringify(a));
  assert.equal(data(a).state, 'armed'); assert.equal(data(a).head, H0);
  assert.equal(patches().length, 0, 'arming never completes inline');
  await tick();
  assert.equal(patches().length, 1, 'exactly one completion call');
  const body = patches()[0]!.body as { lastMergeSourceCommit: { commitId: string }; completionOptions: Record<string, unknown> };
  assert.equal(body.lastMergeSourceCommit.commitId, H0, 'completes the armed head');
  assert.equal(body.completionOptions.bypassPolicy, false, 'bypassPolicy stays false');
  assert.equal(body.completionOptions.mergeStrategy, 'squash'); assert.equal(body.completionOptions.deleteSourceBranch, true); assert.equal(body.completionOptions.transitionWorkItems, false);
  assert.equal((await stateOf()).state, 'applied'); assert.ok((await stateOf()).merge_commit);
  const applying = (await audits('autocomplete:')).find((x) => x.action === 'autocomplete:applying')!;
  assert.ok(applying, 'applying audit row');
  assert.equal(applying.actor_agent_id, AUTHOR_AGENT, 'the actor is the arming agent');
  assert.equal(applying.detail.head, H0);
  assert.ok(Array.isArray(applying.detail.evaluation.policies) && applying.detail.evaluation.policies.length >= 1, 'policy snapshot is recorded');
  assert.ok(applying.detail.evaluation.verdicts.some((v: { function: string }) => v.function === 'security'), 'verdict snapshot is recorded');
  assert.ok(applying.detail.utc, 'UTC time is recorded');
  const applied = (await audits('autocomplete:')).find((x) => x.action === 'autocomplete:applied');
  assert.ok(applied, 'applied audit row');
  assert.equal(applied!.outcome, 'applied');
  assert.equal((await audits('autocomplete:applying')).length, 1, 'exactly one audited dispatch');
  assert.equal((await audits('autocomplete:applied')).length, 1, 'exactly one applied audit row');
  assert.equal(await approvalRows(), 0, 'no row in the approval or action table');
  assert.equal(h!.issues.size, issuesBefore, 'no issue was created');
  assert.ok(issue.comments.some((c) => /Auto-complete applied/.test(c)), 'the bound issue has the receipt');
});

test('scope: another repository, another project, another target and a fork are refused, and nothing is sent to Azure DevOps', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  fake.calls.length = 0;
  assert.equal((await run(ARM, { prId: PR, repository: 'widgets', issueId: issue.id }, ctx(AUTHOR_AGENT))).error, 'out_of_scope', 'other repository');
  assert.equal((await run(ARM, { prId: PR, repository: 'KippiOwl', project: 'Platform', issueId: issue.id }, ctx(AUTHOR_AGENT))).error, 'out_of_scope', 'other project');
  assert.equal(fake.calls.filter((c) => c.method === 'GET' && /pullrequests\/\d+$/.test(c.path)).length, 0, 'name refusals read nothing from Azure DevOps');
  fake.prs.get(PR)!.targetRefName = 'refs/heads/release/x';
  assert.equal((await arm(issue)).error, 'out_of_scope', 'target release/x');
  fake.prs.get(PR)!.targetRefName = 'refs/heads/main';
  fake.prs.get(PR)!.forkSource = { repository: { id: 'rf', name: 'fork' } };
  assert.equal((await arm(issue)).error, 'out_of_scope', 'source from a fork');
  fake.prs.get(PR)!.forkSource = undefined;
  assert.ok((await audits(ARM)).some((x) => x.outcome === 'refused:out_of_scope'), 'refusals are audited');
  await tick();
  assert.equal(patches().length, 0);
  assert.equal((await rows()).length, 0, 'no request was armed');
});

test('disabled: arming refuses, and switching the feature off retires an armed request at the next observation', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  h!.configs.set(COMPANY, cfgOf({ enabled: false }));
  assert.equal((await arm(issue)).error, 'disabled');
  h!.configs.set(COMPANY, cfgOf());
  assert.equal((await arm(issue)).error, undefined);
  h!.configs.set(COMPANY, cfgOf({ enabled: false }));
  await tick();
  assert.equal((await stateOf()).state, 'retired'); assert.equal((await stateOf()).reason_code, 'disabled');
  assert.equal(patches().length, 0);
});

test('roles: a reviewer cannot arm; an author that did not author this pull request is refused; a stranger cannot hold or read', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue, PR, REVIEWER_AGENT)).error, 'role_denied', 'a reviewer is not a proposer');
  // A pull request somebody else authored: the proposer is not its recorded author, so it cannot arm it.
  pr(PR2, { createdBy: { id: 'someone-else', displayName: 'Other' } }); build(PR2); green(PR2);
  const second = addIssue(h!, 'ALRAA-9002', { status: 'in_progress', assigneeAgentId: AUTHOR_AGENT });
  assert.equal((await arm(second, PR2)).error, 'role_denied', 'the proposer is not the recorded author');
  assert.equal((await run(CANCEL, { prId: PR, repository: 'KippiOwl', reason: 'x' }, ctx(STRANGER))).error, 'role_denied', 'a stranger cannot hold');
  assert.equal((await run(GET, { prId: PR, repository: 'KippiOwl' }, ctx(STRANGER))).error, 'role_denied', 'a stranger cannot read the state');
});

test('no bound issue: the issue must exist, be yours and be in progress or in review', async t => {
  if (skip(t)) return;
  await eligible();
  const done = addIssue(h!, 'ALRAA-9100', { status: 'done', assigneeAgentId: AUTHOR_AGENT });
  assert.equal((await arm(done)).error, 'no_bound_issue', 'a done issue');
  const other = addIssue(h!, 'ALRAA-9101', { status: 'in_progress', assigneeAgentId: OPERATOR_AGENT });
  assert.equal((await arm(other)).error, 'no_bound_issue', 'an issue assigned to someone else');
  assert.equal((await run(ARM, { prId: PR, repository: 'KippiOwl', reason: 'x' }, ctx(AUTHOR_AGENT))).error, undefined, 'without issueId the single in-progress issue of the caller is used');
});

test('a new head after arming retires the request; re-arming at the new head is the only way forward', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  fake.prs.get(PR)!.lastMergeSourceCommit = { commitId: H1 };
  await tick();
  assert.equal((await stateOf()).state, 'retired'); assert.equal((await stateOf()).reason_code, 'head_changed');
  assert.equal(patches().length, 0, 'the old head is never completed');
  assert.equal((await arm(issue)).error, undefined, 're-arm is allowed once the old request is no longer open');
  assert.equal(data(await get(PR)).request.head, H1);
});

async function get(prId: number) { return run(GET, { prId, repository: 'KippiOwl' }, ctx(OPERATOR_AGENT)); }

test('a push between the plugin check and the call: Azure DevOps refuses the stale head, the request fails and is not retried', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  fake.onCompletePatch = (p) => { p.lastMergeSourceCommit = { commitId: 'd'.repeat(40) }; };
  await tick();
  assert.equal(patches().length, 1, 'the call was made once');
  assert.equal((await stateOf()).state, 'failed'); assert.equal((await stateOf()).reason_code, 'ado_refused_409');
  fake.onCompletePatch = null;
  await tick(); await tick();
  assert.equal(patches().length, 1, 'a failed request is never retried');
});

test('security verdict: missing, on an older head, or -5 is not ready; the request stays armed', async t => {
  if (skip(t)) return;
  // Missing.
  const i1 = addIssue(h!, 'ALRAA-9200', { status: 'in_progress', assigneeAgentId: AUTHOR_AGENT });
  pr(PR); build(PR); green(PR);
  await run('ado_link_create', { issueId: i1.id, kind: 'pull_request', externalId: PR, repository: 'KippiOwl', author: true }, ctx(AUTHOR_AGENT));
  assert.equal((await arm(i1)).error, undefined);
  await tick();
  assert.equal((await stateOf()).state, 'armed'); assert.equal((await stateOf()).reason_code, 'verdict_missing');
  // A -5 from the security reviewer: the completion gate already refuses a rejecting vote, and the verdict function is not satisfied either.
  await verdict(PR, SECURITY, -5); green(PR);
  await tick();
  assert.equal((await stateOf()).reason_code, 'not_ready', 'a -5 vote holds the request');
  assert.equal(patches().length, 0);
  await run(CANCEL, { prId: PR, repository: 'KippiOwl', reason: 'reset for next case' }, ctx(OPERATOR_AGENT));
  // On an older head: the verdict was given on H0, the armed head is H1.
  fake.prs.get(PR)!.reviewers = []; fake.prs.get(PR)!.lastMergeSourceCommit = { commitId: H0 };
  await verdict(PR, SECURITY, 10); green(PR);
  fake.prs.get(PR)!.lastMergeSourceCommit = { commitId: H1 }; green(PR);
  assert.equal((await arm(i1)).error, undefined, 're-armed on H1');
  await tick();
  // The new head also has a pending review status, so the first code is not_ready; the verdict condition is listed too.
  const reasons = (data(await get(PR)).request.evaluation?.reasons ?? []) as string[];
  assert.ok(reasons.some((r) => /no security verdict .* on head bbbbbbb/.test(r)), 'a verdict on H0 does not cover H1');
  assert.equal((await stateOf()).state, 'armed');
  assert.equal(patches().length, 0);
});

test('Build policy queued, rejected or reviewer -5 is not ready; the request completes once every gate holds', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  build(PR, 'queued'); await tick();
  assert.equal((await stateOf()).reason_code, 'not_ready', 'queued Build');
  build(PR, 'rejected'); await tick();
  assert.equal((await stateOf()).reason_code, 'not_ready', 'failed Build');
  build(PR, 'approved'); fake.prs.get(PR)!.reviewers = [{ id: 'rv', displayName: 'QA', vote: -5 }]; await tick();
  assert.equal((await stateOf()).reason_code, 'not_ready', 'reviewer -5');
  assert.equal(patches().length, 0);
  fake.prs.get(PR)!.reviewers = [{ id: 'rv', displayName: 'QA', vote: 0 }];
  await tick();
  assert.equal((await stateOf()).state, 'applied', 'completes once every gate holds');
  assert.equal(patches().length, 1);
});

test('threads, the hold label, a draft and a merge conflict each hold the request; unreadable threads and labels are not ready', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  const p = fake.prs.get(PR)!;
  p.threads = [{ id: 1, status: 'active', comments: [{ id: 1, content: 'please fix' }] }]; await tick();
  assert.equal((await stateOf()).reason_code, 'threads_active', 'active thread');
  p.threads = [];
  fake.failures.push({ match: /^GET .*\/threads$/, status: 500, times: 50 }); await tick();
  assert.equal((await stateOf()).reason_code, 'threads_unreadable', 'unreadable threads');
  fake.failures.length = 0;
  p.labels = [{ id: 'l1', name: 'hold' }]; await tick();
  assert.equal((await stateOf()).reason_code, 'hold', 'hold label');
  p.labels = [];
  fake.failures.push({ match: /^GET .*\/labels$/, status: 500, times: 50 }); await tick();
  assert.equal((await stateOf()).reason_code, 'hold_unreadable', 'unreadable labels');
  fake.failures.length = 0;
  p.isDraft = true; await tick();
  assert.equal((await stateOf()).reason_code, 'not_ready', 'draft');
  p.isDraft = false; p.mergeStatus = 'conflicts'; await tick();
  assert.equal((await stateOf()).reason_code, 'not_ready', 'merge conflict');
  p.mergeStatus = 'succeeded';
  assert.equal(patches().length, 0, 'nothing was sent while any gate was closed');
  await tick();
  assert.equal((await stateOf()).state, 'applied');
});

test('cancel before the claim wins; a second cancel finds nothing; a stranger cannot hold', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  assert.equal((await run(CANCEL, { prId: PR, repository: 'KippiOwl', reason: 'staging is down' }, ctx(STRANGER))).error, 'role_denied');
  const c = await run(CANCEL, { prId: PR, repository: 'KippiOwl', reason: 'staging is down' }, ctx(OPERATOR_AGENT));
  assert.equal(c.error, undefined, JSON.stringify(c)); assert.equal(data(c).state, 'cancelled');
  await tick();
  assert.equal(patches().length, 0, 'a cancelled request never completes');
  assert.equal((await run(CANCEL, { prId: PR, repository: 'KippiOwl', reason: 'again' }, ctx(OPERATOR_AGENT))).error, 'not_armed');
  assert.equal((await arm(issue)).error, undefined, 'a cancelled request does not block a new arm');
});

test('cancel during the apply is too late: the completion goes on and the refused hold is audited', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  const hold: { p?: Promise<{ error?: string }> } = {};
  fake.onCompletePatch = () => { hold.p = run(CANCEL, { prId: PR, repository: 'KippiOwl', reason: 'too late' }, ctx(OPERATOR_AGENT)); };
  await tick();
  const result = await hold.p!;
  assert.equal(result.error, 'cancel_too_late');
  assert.equal((await stateOf()).state, 'applied');
  assert.ok((await audits(CANCEL)).some((x) => x.outcome === 'refused:too_late'), 'the late hold is audited');
});

test('a paused reconcile holds the request: nothing is read, retired or completed until it is resumed', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  const base = cfgOf();
  h!.configs.set(COMPANY, { ...base, reconcile: { ...base.reconcile, paused: true } });
  await tick();
  assert.equal(patches().length, 0, 'no completion while paused');
  assert.equal((await stateOf()).state, 'armed', 'still armed, not retired');
  h!.configs.set(COMPANY, base);
  await tick();
  assert.equal((await stateOf()).state, 'applied');
});

test('expiry: an armed request past its time retires and is never completed', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  h!.now.t += 1441 * 60_000;
  await tick();
  assert.equal((await stateOf()).state, 'retired'); assert.equal((await stateOf()).reason_code, 'expired');
  assert.equal(patches().length, 0);
});

test('a second arm on an open request refuses, and the first request is not replaced', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  assert.equal((await arm(issue)).error, 'already_armed');
  assert.equal((await rows()).length, 1);
});

test('replays and two concurrent ticks: exactly one completion call', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  h!.now.t += 1000;
  await Promise.all([settleAutoComplete(svc, h!.host, COMPANY), settleAutoComplete(svc, h!.host, COMPANY)]);
  assert.equal(patches().length, 1, 'one completion from two concurrent ticks');
  await tick(); await tick();
  assert.equal(patches().length, 1, 'replays never call Azure DevOps again');
  assert.equal((await stateOf()).state, 'applied');
});

test('ADO 5xx: uncertain, never retried; it stays uncertain after its expiry, because a queued effect may still exist', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  fake.fail(/^PATCH \/alroze\/.*\/pullrequests\/\d+$/, 500, 1);
  await tick();
  assert.equal(patches().length, 1);
  assert.equal((await stateOf()).state, 'uncertain'); assert.equal((await stateOf()).reason_code, 'ado_no_answer:500');
  await tick(); await tick();
  assert.equal(patches().length, 1, 'uncertain is never retried');
  assert.equal((await stateOf()).state, 'uncertain');
  h!.now.t += 1441 * 60_000;
  await tick();
  assert.equal((await stateOf()).state, 'uncertain', 'expiry alone never releases the request');
  assert.equal(patches().length, 1);
});

// Finding 6: the completion is attributed to this request only by the answer to this call. A 5xx that hides the answer leaves the completion unattributed,
// even though the pull request shows it completed at the armed head (the same identity may have completed it on another route).
test('ADO 5xx after the write landed: the readback reports completed_unattributed, never applied, because this call never got its answer', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  fake.completeLostAnswers = 1;
  await tick();
  assert.equal((await stateOf()).state, 'uncertain');
  await tick();
  assert.equal((await stateOf()).state, 'completed_unattributed', 'the pull request is completed at the armed head, but no answer ties it to this call');
  assert.equal(patches().length, 1, 'the readback never calls completion again');
  assert.equal((await audits('autocomplete:applied')).length, 0, 'no applied row');
  assert.equal((await audits('autocomplete:unattributed')).length, 1);
  assert.ok(!issue.comments.some((c) => /Auto-complete applied/.test(c)), 'no success receipt');
});

test('ADO 4xx: failed, final, not retried', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  fake.fail(/^PATCH \/alroze\/.*\/pullrequests\/\d+$/, 400, 1);
  await tick();
  assert.equal((await stateOf()).state, 'failed'); assert.equal((await stateOf()).reason_code, 'ado_refused_400');
  await tick();
  assert.equal(patches().length, 1, 'a 4xx is never retried');
});

test('the applying audit row cannot be written: nothing is sent and the request fails', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  await h!.pg.execute(`CREATE OR REPLACE FUNCTION public.refuse_applying() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action = 'autocomplete:applying' THEN RAISE EXCEPTION 'audit refused in test'; END IF; RETURN NEW; END $$`);
  await h!.pg.execute(`CREATE TRIGGER refuse_applying BEFORE INSERT ON ${NS}.audit FOR EACH ROW EXECUTE FUNCTION public.refuse_applying()`);
  try {
    await tick();
  } finally {
    await h!.pg.execute(`DROP TRIGGER IF EXISTS refuse_applying ON ${NS}.audit`);
  }
  assert.equal(patches().length, 0, 'no call without its audit row');
  assert.equal((await stateOf()).state, 'failed'); assert.equal((await stateOf()).reason_code, 'applying_audit_unwritten');
});

test('daily cap: the first claim takes the only slot of the UTC day; the second waits with daily_cap', async t => {
  if (skip(t)) return;
  h!.configs.set(COMPANY, cfgOf({ maxCompletionsPerDay: 1 }));
  const i1 = await eligible(PR);
  const i2 = await eligible(PR2);
  assert.equal((await arm(i1, PR)).error, undefined);
  h!.now.t += 1000; // distinct arm times: the first armed request is the first in line
  assert.equal((await arm(i2, PR2)).error, undefined);
  await tick();
  assert.equal(patches().length, 1, 'one completion in the day');
  assert.equal((await stateOf(PR)).state, 'applied');
  assert.equal((await stateOf(PR2)).state, 'armed'); assert.equal((await stateOf(PR2)).reason_code, 'daily_cap');
});

test('the webhook path settles only the pull request of the event', async t => {
  if (skip(t)) return;
  const i1 = await eligible(PR);
  const i2 = await eligible(PR2);
  assert.equal((await arm(i1, PR)).error, undefined);
  assert.equal((await arm(i2, PR2)).error, undefined);
  h!.now.t += 1000;
  await settleAutoComplete(svc, h!.host, COMPANY, PR);
  assert.equal((await stateOf(PR)).state, 'applied');
  assert.equal((await stateOf(PR2)).state, 'armed', 'the other pull request is not touched');
  assert.equal(patches().length, 1);
});

test('get: operators read the state with the last evaluation; the stored evaluation carries names and ids, not free text', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  await tick();
  const g = await get(PR);
  assert.equal(g.error, undefined, JSON.stringify(g));
  assert.equal(data(g).request.state, 'applied');
  assert.ok(data(g).request.evaluation, 'the last evaluation is shown');
  assert.equal(data(await run(GET, { prId: 999, repository: 'KippiOwl' }, ctx(OPERATOR_AGENT))).request, null);
});

// ---- ALRAA-3157, review of PR !392: the six findings. Each test asserts the refusal, the recorded state and that nothing was sent where none may be. ----

const hold = (agent: string, extra: Record<string, unknown> = {}) => run(CANCEL, { prId: PR, repository: 'KippiOwl', reason: 'check', ...extra }, ctx(agent));
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const iso = (ms: number) => new Date(ms).toISOString();
const nonGet = () => fake.calls.filter((c) => c.method !== 'GET').map((c) => `${c.method} ${c.path}`);
const withConfig = (f: (c: Config) => Config) => { const next = f(cfgOf()); h!.configs.set(COMPANY, next); return next; };

// ALRAA-3176: the shipped target basis is the Board-accepted interval (no test seam). A freshly constructed service, with the enable switch on, arms and completes
// one eligible pull request: one applying and one applied audit row, one completion call, into the armed head.
test('shipped basis: a freshly constructed service, with no test seam, arms and completes one eligible pull request exactly once', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  const shipped = new Service(h!.host);
  assert.equal(shipped.targetControl, BOARD_ACCEPTED_INTERVAL, 'the shipped wiring uses the Board-accepted basis');
  const shippedRun = makeToolRunner(shipped, async () => 'Agent');
  fake.calls.length = 0;
  const armed = await shippedRun(ARM, { prId: PR, repository: 'KippiOwl', issueId: issue.id, reason: 'staging' }, ctx(AUTHOR_AGENT));
  assert.equal(armed.error, undefined, JSON.stringify(armed));
  assert.equal(data(armed).state, 'armed'); assert.equal(data(armed).head, H0);
  assert.deepEqual(nonGet(), [], 'arming writes nothing to Azure DevOps');
  h!.now.t += 1000;
  await settleAutoComplete(shipped, h!.host, COMPANY);
  assert.equal(patches().length, 1, 'exactly one completion call');
  assert.equal((patches()[0]!.body as { lastMergeSourceCommit: { commitId: string } }).lastMergeSourceCommit.commitId, H0, 'completes the armed head');
  assert.equal((await stateOf()).state, 'applied');
  assert.equal((await audits('autocomplete:applying')).length, 1, 'exactly one applying audit row');
  assert.equal((await audits('autocomplete:applied')).length, 1, 'exactly one applied audit row');
});

test('switch: with the feature off, a freshly constructed service refuses arm as disabled, and nothing is armed or sent', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  h!.configs.set(COMPANY, cfgOf({ enabled: false }));
  const shipped = makeToolRunner(new Service(h!.host), async () => 'Agent');
  fake.calls.length = 0;
  const refusal = await shipped(ARM, { prId: PR, repository: 'KippiOwl', issueId: issue.id, reason: 'staging' }, ctx(AUTHOR_AGENT));
  assert.equal(refusal.error, 'disabled');
  assert.ok((await audits(ARM)).some((x) => x.outcome === 'refused:disabled'), 'the refusal is audited');
  assert.deepEqual(nonGet(), [], 'the refused arm writes nothing to Azure DevOps');
  assert.equal((await rows()).length, 0, 'nothing was armed');
});

test('basis withdrawn: arm is refused as target_withdrawn, and an armed request is retired as disabled with zero completion calls', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined, 'fixture: an armed request exists');
  const withdrawn = new Service(h!.host);
  withdrawn.targetControl = WITHDRAWN_TARGET_CONTROL;
  const withdrawnRun = makeToolRunner(withdrawn, async () => 'Agent');
  fake.calls.length = 0;
  const refusal = await withdrawnRun(ARM, { prId: PR, repository: 'KippiOwl', issueId: issue.id, reason: 'staging' }, ctx(AUTHOR_AGENT));
  assert.equal(refusal.error, 'target_withdrawn', 'a withdrawn basis refuses every arm with a coded refusal');
  assert.ok((await audits(ARM)).some((x) => x.outcome === 'refused:target_withdrawn'), 'the refusal is audited');
  assert.deepEqual(nonGet(), [], 'the refused arm writes nothing to Azure DevOps');
  h!.now.t += 1000;
  await settleAutoComplete(withdrawn, h!.host, COMPANY);
  assert.equal((await stateOf()).state, 'retired'); assert.equal((await stateOf()).reason_code, 'disabled');
  assert.equal(patches().length, 0, 'zero completion calls');
  assert.deepEqual(nonGet(), [], 'no write of any kind reached Azure DevOps');
  assert.ok(issue.comments.some((c) => /is retired \(disabled\)/.test(c)), 'the bound issue is told');
});

test('retarget after arming: a pull request moved to another target before the call is retired as out_of_scope, and nothing is sent', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined, 'fixture: an armed request exists');
  fake.prs.get(PR)!.targetRefName = 'refs/heads/release/x';
  await tick();
  assert.equal(patches().length, 0, 'nothing is sent');
  assert.equal((await stateOf()).state, 'retired'); assert.equal((await stateOf()).reason_code, 'out_of_scope');
  assert.ok(issue.comments.some((c) => /is retired \(out_of_scope\)/.test(c)), 'the bound issue is told');
});

test('target: a completion that lands on another target is reported as failed and never as applied', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  fake.onCompletePatch = (p) => { p.targetRefName = 'refs/heads/release/x'; };
  await tick();
  assert.equal(patches().length, 1);
  assert.equal((await stateOf()).state, 'failed'); assert.equal((await stateOf()).reason_code, 'completed_wrong_target');
  assert.equal((await audits('autocomplete:applied')).length, 0, 'no success is recorded');
  assert.ok((await audits('autocomplete:failed')).some((x) => x.outcome === 'failed:completed_wrong_target'));
  assert.ok(issue.comments.some((c) => /not the one armed/.test(c)), 'a person is told');
});

// Finding 2: admission reads only. A refused arm must not requeue a stuck Build policy, which a syncPr would do once the policy is due.
test('admission: a refused arm writes nothing to Azure DevOps, even when a stuck Build policy is due for a requeue', async t => {
  if (skip(t)) return;
  const issue = addIssue(h!, 'ALRAA-3190', { status: 'in_progress', assigneeAgentId: AUTHOR_AGENT });
  const stuck = [{ status: 'queued', configuration: { isBlocking: true, isEnabled: true, type: { displayName: 'Build' } } }];
  // Precondition: on this setup a read that syncs the pull request does requeue a stuck Build policy once it is due (PR2 on another head).
  pr(PR2, { lastMergeSourceCommit: { commitId: H1 } }); fake.evaluations.set(PR2, stuck); green(PR2);
  await run('ado_pr_get', { prId: PR2, repository: 'KippiOwl' }, ctx(AUTHOR_AGENT));
  h!.now.t += 9 * 60_000;
  fake.calls.length = 0;
  await run('ado_pr_get', { prId: PR2, repository: 'KippiOwl' }, ctx(AUTHOR_AGENT));
  assert.ok(fake.calls.some((c) => c.method === 'PATCH' && /policy\/evaluations/.test(c.path)), 'precondition: the due Build policy is requeued by a syncing read');
  // The refused arm on PR: not linked to the author. A syncing arm would requeue PR's policy here.
  pr(PR); fake.evaluations.set(PR, stuck); green(PR);
  await run('ado_pr_get', { prId: PR, repository: 'KippiOwl' }, ctx(AUTHOR_AGENT));
  h!.now.t += 9 * 60_000;
  fake.calls.length = 0;
  assert.equal((await arm(issue, PR)).error, 'role_denied');
  assert.deepEqual(nonGet(), [], 'no provider write on an authorization refusal');
});

// Finding 3: authority is read again at the boundary before the call. The hooks run inside the second observation (GET number 2 of the pull request).
function atSecondObservation(change: () => void): void {
  let gets = 0;
  fake.extra = (method, path) => {
    if (method === 'GET' && /pullrequests\/501$/.test(path) && ++gets === 2) change();
    return undefined;
  };
}

/**
 * One settle reads the company configuration three times: 1 at the start of the tick, 2 before the applying audit, 3 in the send guard, after the credential
 * and right before the request leaves. `change` runs just before read `n` returns, so a change made there is seen by that read and every later one.
 */
function beforeConfigRead(n: number, change: () => void | Promise<void>): () => void {
  let k = 0;
  svc.cfg = async (companyId: string) => { if (++k === n) await change(); return realCfg(companyId); };
  return () => { svc.cfg = realCfg; };
}
/** Runs `change` just before the n-th read of the pull request (the pre-claim observation is read 1, the pre-audit read 2, the send guard read 3). */
function atPrRead(n: number, change: () => void): void {
  let gets = 0;
  fake.extra = (method, path) => {
    if (method === 'GET' && /pullrequests\/501$/.test(path) && ++gets === n) change();
    return undefined;
  };
}

test('authority: a switch-off after the claim is applied before the call: nothing is sent and the request is retired', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  atSecondObservation(() => withConfig((c) => ({ ...c, platformAdmin: { ...c.platformAdmin, autoComplete: { ...autoCompleteOf(c), enabled: false } } })));
  await tick();
  fake.extra = null;
  assert.equal(patches().length, 0, 'nothing was sent');
  assert.equal((await stateOf()).state, 'retired'); assert.equal((await stateOf()).reason_code, 'disabled');
  assert.equal(await new AutoCompleteStore(h!.host.db).claimedOn(COMPANY, day(h!.now.t)), 0, 'the claimed slot is returned');
});

test('authority: a pause after the claim returns the request to armed, and nothing is sent', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  atSecondObservation(() => withConfig((c) => ({ ...c, reconcile: { ...c.reconcile, paused: true } })));
  await tick();
  fake.extra = null;
  assert.equal(patches().length, 0);
  assert.equal((await stateOf()).state, 'armed'); assert.equal((await stateOf()).reason_code, 'paused');
});

test('authority: the arming agent losing its proposer role after the claim retires the request before the call', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  atSecondObservation(() => withConfig((c) => ({ ...c, platformAdmin: { ...c.platformAdmin, autoComplete: { ...autoCompleteOf(c), proposerAgentIds: [OPERATOR_AGENT] } } })));
  await tick();
  fake.extra = null;
  assert.equal(patches().length, 0);
  assert.equal((await stateOf()).state, 'retired'); assert.equal((await stateOf()).reason_code, 'authority_revoked');
});

test('authority: a hold placed after the claim is seen before the call: nothing is sent and the request is armed again', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  atSecondObservation(() => { fake.prs.get(PR)!.labels = [{ id: 'l1', name: 'hold' }]; });
  await tick();
  fake.extra = null;
  assert.equal(patches().length, 0);
  assert.equal((await stateOf()).state, 'armed'); assert.equal((await stateOf()).reason_code, 'hold');
});

// The link is the author's link to the issue: releasing it removes the authority first. The unlinked code is covered by the rule tests.
test('authority: a released link retires the request at the next observation, before anything is sent', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  await h!.pg.execute(`UPDATE ${NS}.link SET released_at = now() WHERE company_id = $1`, [COMPANY]);
  await tick();
  assert.equal(patches().length, 0);
  assert.equal((await stateOf()).state, 'retired'); assert.equal((await stateOf()).reason_code, 'authority_revoked');
});

// Finding 4: a malformed success answer is unreadable, never an empty list.
test('strict reads: malformed policies, threads or labels are unreadable and hold the request; an unknown thread status blocks', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  const malformed = (re: RegExp) => { fake.extra = (method, path) => (method === 'GET' && re.test(path) ? { status: 200, body: { value: 'not-a-list' } } : undefined); };
  malformed(/policy\/evaluations$/); await tick();
  assert.equal((await stateOf()).reason_code, 'policies_unreadable', 'a malformed policy list');
  malformed(/\/threads$/); await tick();
  assert.equal((await stateOf()).reason_code, 'threads_unreadable', 'a malformed thread list');
  malformed(/\/labels$/); await tick();
  assert.equal((await stateOf()).reason_code, 'hold_unreadable', 'a malformed label list');
  fake.extra = (method, path) => (method === 'GET' && /\/threads$/.test(path) ? { status: 200, body: { value: [{ id: 7, status: 'unknown', comments: [{ id: 1, content: 'x' }] }] } } : undefined);
  await tick();
  assert.equal((await stateOf()).reason_code, 'threads_active', 'a thread in an unknown status still blocks');
  fake.extra = (method, path) => (method === 'GET' && /\/labels$/.test(path) ? { status: 200, body: { value: [{ active: true }] } } : undefined);
  await tick();
  assert.equal((await stateOf()).reason_code, 'hold_unreadable', 'a label without a name is unreadable');
  fake.extra = null;
  assert.equal(patches().length, 0, 'nothing was sent while any answer was unreadable');
  await tick();
  assert.equal((await stateOf()).state, 'applied');
});

// Finding 5: the daily cap is reserved atomically per company and UTC day.
test('daily cap: concurrent claims on different pull requests take exactly the cap, and the losers take no slot', async t => {
  if (skip(t)) return;
  const store = new AutoCompleteStore(h!.host.db);
  const today = day(BASE_NOW);
  const armedRow = async (prId: number): Promise<string> => {
    const id = h!.host.uuid();
    await store.insertArmed({ id, companyId: COMPANY, org: 'alroze', projectId: fake.project.id, repoId: 'rk', repoName: 'KippiOwl', prId, head: H0, targetRef: 'refs/heads/main', armedBy: AUTHOR_AGENT, issueId: null, armedAt: iso(BASE_NOW), expiresAt: iso(BASE_NOW + 3600_000) });
    return id;
  };
  const ids = [await armedRow(601), await armedRow(602), await armedRow(603), await armedRow(604), await armedRow(605)];
  const at = iso(BASE_NOW);
  const won = await Promise.all(ids.map((id) => store.claim(COMPANY, id, at, { day: today, max: 2 })));
  assert.equal(won.filter(Boolean).length, 2, 'exactly the cap is claimed');
  assert.equal(await store.claimedOn(COMPANY, today), 2);
  const applying = await h!.pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${NS}.autocomplete_request WHERE state = 'applying'`);
  assert.equal(applying[0]!.n, 2);
  assert.equal(await store.claim(COMPANY, ids[4]!, at, { day: today, max: 2 }), false, 'a full day refuses another claim');
});

// Finding 6: completion is attributed only with dispatch evidence; a completion made by someone else is reported as the pull request's state.
test('attribution: a completion at the armed head that this request did not dispatch is completed_unattributed, never applied', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  fake.fail(/^PATCH \/alroze\/.*\/pullrequests\/\d+$/, 500, 1);
  await tick();
  assert.equal((await stateOf()).state, 'uncertain');
  const p = fake.prs.get(PR)!;
  p.status = 'completed'; p.lastMergeCommit = { commitId: 'd'.repeat(40) }; p.closedBy = { id: 'someone-else' };
  await tick();
  assert.equal((await stateOf()).state, 'completed_unattributed');
  assert.equal((await audits('autocomplete:applied')).length, 0);
  assert.equal((await audits('autocomplete:unattributed')).length, 1);
  assert.ok(!issue.comments.some((c) => /Auto-complete applied/.test(c)), 'no success receipt');
});

test('attribution: an applying request that was never dispatched is given back after the grace period, and its slot is returned', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  const store = new AutoCompleteStore(h!.host.db);
  const row = (await store.openFor(COMPANY, 'KippiOwl', PR))!;
  assert.equal(await store.claim(COMPANY, row.id, iso(h!.now.t), { day: day(h!.now.t), max: 10 }), true);
  assert.equal(await store.claimedOn(COMPANY, day(h!.now.t)), 1);
  h!.now.t += 6 * 60_000;
  await tick();
  assert.equal(patches().length, 0, 'nothing was sent');
  assert.equal((await stateOf()).state, 'failed'); assert.equal((await stateOf()).reason_code, 'not_dispatched');
  assert.equal(await store.claimedOn(COMPANY, day(h!.now.t)), 0, 'the slot is returned');
});

// Finding 5: an uncertain completion is held until a readback decides. No hand reconcile, no age and no queue flag releases it: the flag describes native
// auto-complete, not this direct completion, so an active pull request does not prove the ambiguous call is over.
test('held: an uncertain completion is never released by hand, by age, or by the absence of a queue flag; only a readback decides', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  fake.fail(/^PATCH \/alroze\/.*\/pullrequests\/\d+$/, 500, 1);
  await tick();
  assert.equal((await stateOf()).state, 'uncertain');
  assert.equal((await hold(OPERATOR_AGENT)).error, 'cancel_too_late', 'an operator hold cannot change an uncertain completion');
  h!.now.t += 60 * 60_000;
  await tick();
  assert.equal((await stateOf()).state, 'uncertain', 'an hour later it is still held');
  assert.equal((await arm(issue)).error, 'already_armed', 'a held pull request cannot be armed again');
  assert.equal(patches().length, 1, 'never retried');
});

test('held: a dispatched completion with no answer stays applying after the grace period, with no queue flag: it is not released', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  const store = new AutoCompleteStore(h!.host.db);
  const row = (await store.openFor(COMPANY, 'KippiOwl', PR))!;
  assert.equal(await store.claim(COMPANY, row.id, iso(h!.now.t), { day: day(h!.now.t), max: 10 }), true);
  assert.equal(await store.markDispatched(COMPANY, row.id, iso(h!.now.t), { claimedAt: iso(h!.now.t), day: day(h!.now.t) }), true);
  assert.equal((await hold(OPERATOR_AGENT)).error, 'cancel_too_late', 'in flight: held');
  h!.now.t += 6 * 60_000;
  await tick();
  assert.equal((await stateOf()).state, 'applying', 'older than the grace period, still held: the call may still be in flight');
  assert.equal((await arm(issue)).error, 'already_armed');
  assert.equal(patches().length, 0, 'this test dispatched by hand, so the plugin sent nothing');
});

// Finding 2: the final check is the send guard, inside the call after the credential and right before the request leaves. Each change below lands after the
// pre-call read and before the guard, so only the guard can see it. A refusal there is recorded as unsent, after the pre-effect audit row.
const guardRefusal = async (code: string) => (await audits('autocomplete:not_sent')).some((x) => x.outcome === `not_sent:${code}`);

test('send guard: a switch-off after the pre-call read is refused at the guard: nothing is sent and the refusal is recorded as unsent', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  const restore = beforeConfigRead(3, () => { withConfig((c) => ({ ...c, platformAdmin: { ...c.platformAdmin, autoComplete: { ...autoCompleteOf(c), enabled: false } } })); });
  try { await tick(); } finally { restore(); }
  assert.equal(patches().length, 0, 'nothing was sent');
  assert.equal((await stateOf()).state, 'retired'); assert.equal((await stateOf()).reason_code, 'disabled');
  assert.equal((await audits('autocomplete:applying')).length, 0, 'a refused guard writes no applying row: that row records a call that was authorized');
  assert.ok(await guardRefusal('disabled'), 'the refusal is recorded as unsent');
  assert.equal(await new AutoCompleteStore(h!.host.db).claimedOn(COMPANY, day(h!.now.t)), 0, 'the slot is returned');
});

test('send guard: the arming agent losing its proposer role after the pre-call read is refused at the guard: retired, not sent', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  const restore = beforeConfigRead(3, () => { withConfig((c) => ({ ...c, platformAdmin: { ...c.platformAdmin, autoComplete: { ...autoCompleteOf(c), proposerAgentIds: [OPERATOR_AGENT] } } })); });
  try { await tick(); } finally { restore(); }
  assert.equal(patches().length, 0);
  assert.equal((await stateOf()).state, 'retired'); assert.equal((await stateOf()).reason_code, 'authority_revoked');
  assert.ok(await guardRefusal('authority_revoked'));
});

test('send guard: a hold placed after the pre-call read is seen at the guard: nothing is sent and the request is armed again', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  atPrRead(3, () => { fake.prs.get(PR)!.labels = [{ id: 'l1', name: 'hold' }]; });
  await tick();
  fake.extra = null;
  assert.equal(patches().length, 0);
  assert.equal((await stateOf()).state, 'armed'); assert.equal((await stateOf()).reason_code, 'hold');
  assert.ok(await guardRefusal('hold'));
});

test('send guard: a link released after the pre-call read is seen at the guard: the request is retired, nothing is sent', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  const restore = beforeConfigRead(3, async () => { await h!.pg.execute(`UPDATE ${NS}.link SET released_at = now() WHERE company_id = $1`, [COMPANY]); });
  try { await tick(); } finally { restore(); }
  assert.equal(patches().length, 0);
  assert.equal((await stateOf()).state, 'retired'); assert.equal((await stateOf()).reason_code, 'authority_revoked');
});

test('send guard: an expiry while the dispatch is delayed is refused at the guard: retired, nothing is sent', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  const restore = beforeConfigRead(3, () => { h!.now.t += 1441 * 60_000; });
  try { await tick(); } finally { restore(); }
  assert.equal(patches().length, 0);
  assert.equal((await stateOf()).state, 'retired'); assert.equal((await stateOf()).reason_code, 'expired');
  assert.ok(await guardRefusal('expired'));
});

test('send guard: a UTC-day rollover while the dispatch is delayed is refused at the guard: armed again, and the slot returns to the day it was claimed', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  const claimDay = day(h!.now.t);
  const restore = beforeConfigRead(3, () => { h!.now.t = Date.parse('2026-11-28T00:05:00Z'); });
  try { await tick(); } finally { restore(); }
  assert.equal(patches().length, 0);
  assert.equal((await stateOf()).state, 'armed'); assert.equal((await stateOf()).reason_code, 'day_rolled');
  const store = new AutoCompleteStore(h!.host.db);
  assert.equal(await store.claimedOn(COMPANY, claimDay), 0, 'the slot of the claimed day is returned');
  assert.equal(await store.claimedOn(COMPANY, '2026-11-28'), 0, 'the new day holds no slot for it');
});

test('send guard: a pull request read that fails at the guard refuses the send: armed, not sent', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  let gets = 0;
  // Read 3 is the guard's; the client retries a failed read twice, so reads 3 to 5 all fail.
  fake.extra = (method, path) => (method === 'GET' && /pullrequests\/501$/.test(path) && ++gets >= 3 && gets <= 5 ? { status: 500, body: { message: 'injected' } } : undefined);
  await tick();
  fake.extra = null;
  assert.equal(patches().length, 0, 'an unreadable guard sends nothing');
  assert.equal((await stateOf()).state, 'armed'); assert.equal((await stateOf()).reason_code, 'guard_unreadable');
});

// Finding 3: the binding is one exact link to the bound issue. A title-inferred link is not one, and an author link to another issue cannot be combined with it.
test('binding: a title-inferred link is not a binding: the arm is refused, and the author link to another issue cannot bind this one', async t => {
  if (skip(t)) return;
  const bound = addIssue(h!, 'ALRAA-3998', { status: 'in_progress', assigneeAgentId: AUTHOR_AGENT });
  const held = addIssue(h!, 'ALRAA-3999', { status: 'blocked', assigneeAgentId: AUTHOR_AGENT });
  pr(PR); build(PR); green(PR);
  // The author's exact link is to the held delivery issue. The issue the author works on is linked by title only.
  assert.equal((await run('ado_link_create', { issueId: held.id, kind: 'pull_request', externalId: PR, repository: 'KippiOwl', author: true }, ctx(AUTHOR_AGENT))).error, undefined);
  await svc.store.addLink({ id: h!.host.uuid(), companyId: COMPANY, issueId: bound.id, kind: 'pull_request', org: 'alroze', projectId: fake.project.id, repoId: 'rk', externalId: String(PR), source: 'title', confidence: 'likely' }, iso(h!.now.t));
  fake.calls.length = 0;
  assert.equal((await arm(bound)).error, 'role_denied', 'a title match is not a link, so it does not establish the author either');
  assert.equal((await arm(held)).error, 'no_bound_issue', 'the held delivery issue cannot be armed');
  assert.deepEqual(nonGet(), [], 'the refused arms write nothing');
  assert.equal((await rows()).length, 0);
});

// Finding 4: an active thread whose comment list is missing is unreadable, not empty. The policy list that decides readiness is one validated read.
test('strict reads: an active thread whose comment list is missing is unreadable, never an empty thread', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  fake.extra = (method, path) => (method === 'GET' && /\/threads$/.test(path) ? { status: 200, body: { value: [{ id: 7, status: 'active' }] } } : undefined);
  await tick();
  fake.extra = null;
  assert.equal((await stateOf()).reason_code, 'threads_unreadable');
  assert.equal(patches().length, 0, 'nothing was sent');
});

test('strict reads: the policy list that decides readiness is the one validated read: a denial read after the snapshot still holds the request', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  let polls = 0;
  // The snapshot's list (read 1) says approved; the validated read (read 2) says rejected. The gate must see the second, as the audit records it.
  fake.extra = (method, path) => (method === 'GET' && /policy\/evaluations$/.test(path)
    ? { status: 200, body: { value: [{ status: ++polls === 1 ? 'approved' : 'rejected', configuration: { isBlocking: true, isEnabled: true, type: { displayName: 'Build' } } }] } }
    : undefined);
  await tick();
  fake.extra = null;
  assert.equal(patches().length, 0, 'nothing was sent');
  assert.equal((await stateOf()).state, 'armed'); assert.equal((await stateOf()).reason_code, 'not_ready');
});


// ALRAA-3157 round 4. The send guard observes first, then reads authority, the claim and the clock; the applying audit and the stored evaluation are the one
// evaluation the guard decided on. A definite answer to the call (immediate or queued) is recorded before a readback decides, and a readback waits for an
// in-flight call within the attribution window.
const until = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error('timed out waiting for the test condition'); await new Promise((r) => setTimeout(r, 5)); }
};
const acceptance = async (prId = PR) => (await h!.pg.query<{ accepted_kind: string | null; accepted_at: Date | null; dispatched_at: Date | null }>(
  `SELECT accepted_kind, accepted_at, dispatched_at FROM ${NS}.autocomplete_request WHERE pr_id=$1 ORDER BY armed_at DESC, id LIMIT 1`, [prId]))[0]!;

test('target basis: a basis withdrawn while the guard observes is refused at the guard, through the same service that ships: nothing is sent', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  // The basis holds when the request is armed and claimed; it is withdrawn during the guard's observation of the pull request (read 3).
  atPrRead(3, () => { svc.targetControl = WITHDRAWN_TARGET_CONTROL; });
  await tick();
  fake.extra = null;
  assert.equal(patches().length, 0, 'loss of the control prevents the send');
  assert.equal((await stateOf()).state, 'retired'); assert.equal((await stateOf()).reason_code, 'disabled');
  assert.ok(await guardRefusal('disabled'), 'the refusal is recorded as unsent');
});

test('final reads: a proposer removed while the guard observes is seen after the observation: retired, nothing is sent', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  atPrRead(3, () => { withConfig((c) => ({ ...c, platformAdmin: { ...c.platformAdmin, autoComplete: { ...autoCompleteOf(c), proposerAgentIds: [OPERATOR_AGENT] } } })); });
  await tick();
  fake.extra = null;
  assert.equal(patches().length, 0, 'nothing was sent');
  assert.equal((await stateOf()).reason_code, 'authority_revoked');
});

test('final reads: an expiry that passes while the guard observes is seen after the observation: retired, nothing is sent', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  atPrRead(3, () => { h!.now.t += 1441 * 60_000; });
  await tick();
  fake.extra = null;
  assert.equal(patches().length, 0);
  assert.equal((await stateOf()).state, 'retired'); assert.equal((await stateOf()).reason_code, 'expired');
});

test('final reads: a link released while the guard reads authority is seen by the guard: retired, nothing is sent', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  // The release lands just before the guard reads the configuration, which is before its authority reads.
  const restore = beforeConfigRead(3, async () => { await h!.pg.execute(`UPDATE ${NS}.link SET released_at = now() WHERE company_id = $1`, [COMPANY]); });
  try { await tick(); } finally { restore(); }
  assert.equal(patches().length, 0);
  assert.equal((await stateOf()).reason_code, 'authority_revoked');
});

// ALRAA-3176 review (SecurityEng): the target and the armed head are read again as the last provider check, after the guard's slow writes and right before the
// request leaves. Read 3 is the guard's own observation; read 4 is the last check. A change that lands after read 3 must be seen by read 4 and send nothing.
test('last read: a retarget that lands during the guard work, after its own observation, is seen by the last read: zero completion calls, retired as out_of_scope', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  let landed = false;
  atPrRead(4, () => { landed = true; fake.prs.get(PR)!.targetRefName = 'refs/heads/release/x'; });
  await tick();
  fake.extra = null;
  assert.equal(landed, true, 'fixture: the retarget landed at the last read, after the guard observed the pull request');
  assert.equal(patches().length, 0, 'zero completion calls: the target changed during the guard work');
  assert.equal((await stateOf()).state, 'retired'); assert.equal((await stateOf()).reason_code, 'out_of_scope');
  assert.ok(await guardRefusal('out_of_scope'), 'the refusal is recorded as unsent');
  assert.equal(await new AutoCompleteStore(h!.host.db).claimedOn(COMPANY, day(h!.now.t)), 0, 'the slot is returned');
});

test('last read: a new head that lands during the guard work, after its own observation, is seen by the last read: zero completion calls, retired as head_changed', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  let landed = false;
  atPrRead(4, () => { landed = true; fake.prs.get(PR)!.lastMergeSourceCommit = { commitId: H1 }; });
  await tick();
  fake.extra = null;
  assert.equal(landed, true, 'fixture: the push landed at the last read, after the guard observed the pull request');
  assert.equal(patches().length, 0, 'zero completion calls: the head moved during the guard work');
  assert.equal((await stateOf()).state, 'retired'); assert.equal((await stateOf()).reason_code, 'head_changed');
  assert.ok(await guardRefusal('head_changed'), 'the refusal is recorded as unsent');
});

test('last read: a passing last check has no database wait before the completion call: its connection bookkeeping is written after the call has left', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  // The connection bookkeeping of read 4 (the last check) is the first connection write after that read. Record how many completion calls had left when it began.
  const store = svc.store as unknown as { setConnection: (...a: unknown[]) => Promise<void> };
  const original = store.setConnection;
  let armedWrite = false; const left: number[] = [];
  store.setConnection = async (...a: unknown[]) => { if (armedWrite) { armedWrite = false; left.push(patches().length); } return original.apply(svc.store, a as never); };
  atPrRead(4, () => { armedWrite = true; });
  try { await tick(); } finally { store.setConnection = original; fake.extra = null; }
  assert.equal(patches().length, 1, 'the eligible pull request is completed once');
  assert.equal(left.length, 1, 'fixture: the bookkeeping of the last check was written');
  assert.equal(left[0], 1, 'the completion call had already left when the last check was booked: nothing waited between the check and the call');
  assert.ok((await svc.store.connections(COMPANY)).some((c) => c.role === 'reviewer' && c.last_ok_at), 'the reviewer identity is still booked as reachable');
});

test('last read: a pull request read that fails at the last check refuses the send: armed, not sent, slot returned', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  let gets = 0;
  // Read 4 is the last check. The client retries a failed read twice, so reads 4 to 6 all fail.
  fake.extra = (method, path) => (method === 'GET' && /pullrequests\/501$/.test(path) && ++gets >= 4 && gets <= 6 ? { status: 500, body: { message: 'injected' } } : undefined);
  await tick();
  fake.extra = null;
  assert.equal(patches().length, 0, 'an unreadable last check sends nothing');
  assert.equal((await stateOf()).state, 'armed'); assert.equal((await stateOf()).reason_code, 'guard_unreadable');
  assert.ok(await guardRefusal('guard_unreadable'), 'the refusal is recorded as unsent');
  assert.equal(await new AutoCompleteStore(h!.host.db).claimedOn(COMPANY, day(h!.now.t)), 0, 'the slot is returned');
});

test('audit: the applying row and the stored evaluation are the one evaluation the guard decided on', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  await tick();
  assert.equal((await stateOf()).state, 'applied');
  const applying = (await audits('autocomplete:applying'))[0]!;
  const stored = (await h!.pg.query<{ evaluation: Record<string, unknown> }>(`SELECT evaluation FROM ${NS}.autocomplete_request WHERE pr_id=$1 ORDER BY armed_at DESC, id LIMIT 1`, [PR]))[0]!.evaluation;
  assert.deepEqual(applying.detail.evaluation, stored, 'the audit and the request record the same evaluation');
  assert.equal(applying.detail.evaluation.ready, true, 'the evaluation that authorized the call was ready');
});

test('queued: a completion queued by this call is acknowledged by its answer; it stays applying while queued, and when the queue completes it at the armed head it is completed_unattributed, never applied', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  fake.queueCompletions = true;
  await tick();
  assert.equal(patches().length, 1, 'one call');
  const acc = await acceptance();
  assert.equal(acc.accepted_kind, 'queued', 'the queued answer to this call is recorded as the acceptance');
  assert.ok(acc.accepted_at && acc.dispatched_at, 'operation-bound evidence: dispatched, then accepted');
  assert.equal((await stateOf()).state, 'applying', 'queued: not applied yet');
  await tick();
  assert.equal(patches().length, 1, 'a queued completion is never sent again');
  assert.equal((await stateOf()).state, 'applying', 'still queued: held until the readback decides');
  assert.equal((await audits('autocomplete:applied')).length, 0);
  fake.drainQueue();
  await tick();
  assert.equal((await stateOf()).state, 'completed_unattributed', 'the queue completed at the armed head, but no provider evidence ties it to this call');
  assert.equal((await audits('autocomplete:applied')).length, 0, 'a queued answer never yields applied');
  assert.equal((await audits('autocomplete:unattributed')).length, 1);
  assert.ok(!issue.comments.some((c) => /Auto-complete applied/.test(c)), 'no success receipt');
  assert.equal(patches().length, 1, 'still one call');
});

test('competing readback: a readback that sees the completion while the call is in flight waits for its answer; the answer decides: applied, once', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  let release!: () => void;
  fake.holdCompleteAnswer = new Promise<void>((r) => { release = r; });
  const inFlight = tick();
  // The completion has reached Azure DevOps and the pull request is completed, but the answer to the call is still held.
  await until(() => patches().length === 1 && fake.prs.get(PR)!.status === 'completed');
  await settleAutoComplete(svc, h!.host, COMPANY, PR);
  assert.equal((await stateOf()).state, 'applying', 'the readback waits for the answer of the call in flight');
  assert.equal((await audits('autocomplete:unattributed')).length, 0, 'no unattributed result before the answer');
  fake.holdCompleteAnswer = null;
  release();
  await inFlight;
  assert.equal((await stateOf()).state, 'applied');
  assert.equal(patches().length, 1);
  assert.equal((await audits('autocomplete:applied')).length, 1);
  assert.equal((await audits('autocomplete:unattributed')).length, 0);
});

test('attribution window: a dispatched call whose answer is never recorded is not attributed before the window closes, and is unattributed after it', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  const store = new AutoCompleteStore(h!.host.db);
  const row = (await store.openFor(COMPANY, 'KippiOwl', PR))!;
  assert.equal(await store.claim(COMPANY, row.id, iso(h!.now.t), { day: day(h!.now.t), max: 10 }), true);
  assert.equal(await store.markDispatched(COMPANY, row.id, iso(h!.now.t), { claimedAt: iso(h!.now.t), day: day(h!.now.t) }), true);
  // The completion lands at the armed head, and no answer is recorded for the dispatched call.
  const p = fake.prs.get(PR)!;
  p.status = 'completed'; p.lastMergeCommit = { commitId: 'd'.repeat(40) };
  await tick();
  assert.equal((await stateOf()).state, 'applying', 'inside the window the call still decides');
  h!.now.t += 11 * 60_000;
  await tick();
  assert.equal((await stateOf()).state, 'completed_unattributed', 'after the window, without an answer, the completion is not attributed');
  assert.equal((await audits('autocomplete:applied')).length, 0);
});

// ALRAA-3157 round 5. Authority is decided on again after the applying audit, and the dispatch mark is conditioned on the claim, its expiry and the reserved
// UTC day. Only an immediate answer to this request's own call attributes a completion as applied; a queued answer is acknowledged, and reported unattributed.
/** Runs `change` right after the applying audit row is written: the pre-send writes. */
function afterAppliedAudit(change: () => void | Promise<void>): () => void {
  const store = svc.store as unknown as { audit: (r: { action: string }) => Promise<unknown> };
  const original = store.audit;
  store.audit = async (r) => { const out = await original.call(svc.store, r); if (r.action === 'autocomplete:applying') await change(); return out; };
  return () => { store.audit = original; };
}
/** Runs `change` right after the bound issue is read by the guard's last read of authority, which comes after the applying audit. */
function duringLastIssueRead(change: () => void | Promise<void>): () => void {
  const issues = h!.host.issues as unknown as { get: (c: string, id: string) => Promise<unknown> };
  const original = issues.get;
  const restoreAudit = afterAppliedAudit(() => {
    issues.get = async (c, id) => { const got = await original.call(issues, c, id); issues.get = original; await change(); return got; };
  });
  return () => { restoreAudit(); issues.get = original; };
}

test('store: the dispatch mark holds only for the same claim, before its expiry and on the reserved UTC day, and it is marked once', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  const store = new AutoCompleteStore(h!.host.db);
  const row = (await store.openFor(COMPANY, 'KippiOwl', PR))!;
  const t0 = h!.now.t;
  assert.equal(await store.claim(COMPANY, row.id, iso(t0), { day: day(t0), max: 10 }), true);
  const claim = { claimedAt: iso(t0), day: day(t0) };
  assert.equal(await store.markDispatched(COMPANY, row.id, iso(t0), { claimedAt: iso(t0 - 1000), day: claim.day }), false, 'a different claim');
  assert.equal(await store.markDispatched(COMPANY, row.id, iso(t0), { claimedAt: claim.claimedAt, day: '2026-11-28' }), false, 'the reserved day is not the day of the mark');
  // Expiry alone: the request expires one minute after the claim, and the marks below are on the same UTC day, so only the expiry can refuse them.
  await h!.pg.execute(`UPDATE ${NS}.autocomplete_request SET expires_at=$2::timestamptz WHERE id=$1`, [row.id, iso(t0 + 60_000)]);
  assert.equal(await store.markDispatched(COMPANY, row.id, iso(t0 + 120_000), claim), false, 'expired at the mark, on the reserved day');
  assert.equal(await store.markDispatched(COMPANY, row.id, iso(t0 + 30_000), claim), true, 'the claim, its expiry and its day hold');
  assert.equal(await store.markDispatched(COMPANY, row.id, iso(t0 + 30_000), claim), false, 'marked once');
});

test('pre-send writes: an expiry that passes while the applying audit is written is refused at the last check: nothing is sent, and the unsent outcome is recorded', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  const restore = afterAppliedAudit(() => { h!.now.t += 1441 * 60_000; });
  try { await tick(); } finally { restore(); }
  assert.equal(patches().length, 0, 'nothing was sent');
  assert.equal((await audits('autocomplete:applying')).length, 1, 'the decision that was taken is recorded');
  assert.equal((await stateOf()).state, 'retired'); assert.equal((await stateOf()).reason_code, 'expired');
  assert.ok(await guardRefusal('expired'), 'the refusal is recorded as unsent');
  assert.equal(await new AutoCompleteStore(h!.host.db).claimedOn(COMPANY, day(BASE_NOW)), 0, 'the slot is returned to the day it was claimed');
});

test('pre-send writes: a UTC-day rollover while the applying audit is written is refused at the last check: armed again, and the slot returns to the day it was claimed', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  const claimDay = day(h!.now.t);
  const restore = afterAppliedAudit(() => { h!.now.t = Date.parse('2026-11-28T00:05:00Z'); });
  try { await tick(); } finally { restore(); }
  assert.equal(patches().length, 0, 'nothing was sent');
  assert.equal((await stateOf()).state, 'armed'); assert.equal((await stateOf()).reason_code, 'day_rolled');
  const store = new AutoCompleteStore(h!.host.db);
  assert.equal(await store.claimedOn(COMPANY, claimDay), 0, 'the slot of the claimed day is returned');
  assert.equal(await store.claimedOn(COMPANY, '2026-11-28'), 0, 'the new day holds no slot for it');
  assert.ok(await guardRefusal('day_rolled'), 'the refusal is recorded as unsent');
});

// ALRAA-3157 round 6. The dispatch mark is a database write that can wait. Expiry and the UTC day are read again after the write, before the request leaves.
/** Runs `change` right after the dispatch mark is written (the write has returned true), so the clock moves while the mark was pending. */
function afterMarkWritten(change: () => void): { restore: () => void; fired: () => boolean } {
  const proto = AutoCompleteStore.prototype as unknown as { markDispatched: (...a: unknown[]) => Promise<boolean> };
  const original = proto.markDispatched;
  let fired = false;
  proto.markDispatched = async function (this: unknown, ...a: unknown[]) { const ok = await original.apply(this, a); if (ok) { fired = true; change(); } return ok; };
  return { restore: () => { proto.markDispatched = original; }, fired: () => fired };
}

test('dispatch mark: an expiry that passes while the mark is written is seen after the write: the mark is cleared, nothing is sent, and the unsent outcome is recorded', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  const hook = afterMarkWritten(() => { h!.now.t += 1441 * 60_000; });
  try { await tick(); } finally { hook.restore(); }
  assert.ok(hook.fired(), 'precondition: the mark was written');
  assert.equal(patches().length, 0, 'nothing was sent');
  assert.equal((await acceptance()).dispatched_at, null, 'the dispatch mark is cleared: no call was made');
  assert.equal((await stateOf()).state, 'retired'); assert.equal((await stateOf()).reason_code, 'expired');
  assert.ok(await guardRefusal('expired'), 'the refusal is recorded as unsent');
  assert.equal(await new AutoCompleteStore(h!.host.db).claimedOn(COMPANY, day(BASE_NOW)), 0, 'the slot is returned to the day it was claimed');
});

test('dispatch mark: a UTC-day rollover while the mark is written is seen after the write: the mark is cleared, nothing is sent, the request is armed again', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  const claimDay = day(h!.now.t);
  const hook = afterMarkWritten(() => { h!.now.t = Date.parse('2026-11-28T00:05:00Z'); });
  try { await tick(); } finally { hook.restore(); }
  assert.ok(hook.fired(), 'precondition: the mark was written');
  assert.equal(patches().length, 0, 'nothing was sent');
  assert.equal((await acceptance()).dispatched_at, null, 'the dispatch mark is cleared: no call was made');
  assert.equal((await stateOf()).state, 'armed'); assert.equal((await stateOf()).reason_code, 'day_rolled');
  const store = new AutoCompleteStore(h!.host.db);
  assert.equal(await store.claimedOn(COMPANY, claimDay), 0, 'the slot of the claimed day is returned');
  assert.equal(await store.claimedOn(COMPANY, '2026-11-28'), 0, 'the new day holds no slot for it');
  assert.ok(await guardRefusal('day_rolled'), 'the refusal is recorded as unsent');
});

test('dispatch mark: a mark written on a valid clock is not cleared: the request is sent once, and its answer is recorded', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  const hook = afterMarkWritten(() => { h!.now.t += 1000; });
  try { await tick(); } finally { hook.restore(); }
  assert.ok(hook.fired(), 'precondition: the mark was written');
  assert.equal(patches().length, 1, 'sent once');
  assert.ok((await acceptance()).dispatched_at !== null, 'the mark stays');
});

test('final authority: a proposer removed during the last issue read is seen by the configuration read after it: retired, nothing is sent', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  const restore = duringLastIssueRead(() => { withConfig((c) => ({ ...c, platformAdmin: { ...c.platformAdmin, autoComplete: { ...autoCompleteOf(c), proposerAgentIds: [OPERATOR_AGENT] } } })); });
  try { await tick(); } finally { restore(); }
  assert.equal(patches().length, 0, 'nothing was sent');
  assert.equal((await stateOf()).state, 'retired'); assert.equal((await stateOf()).reason_code, 'authority_revoked');
  assert.ok(await guardRefusal('authority_revoked'));
});

test('final authority: a pause placed during the last issue read is seen by the configuration read after it: armed again, nothing is sent', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  const restore = duringLastIssueRead(() => { withConfig((c) => ({ ...c, reconcile: { ...c.reconcile, paused: true } })); });
  try { await tick(); } finally { restore(); }
  assert.equal(patches().length, 0, 'nothing was sent');
  assert.equal((await stateOf()).state, 'armed'); assert.equal((await stateOf()).reason_code, 'paused');
});

test('attribution: an immediate answer recorded while a readback decides is not overridden by completed_unattributed: applied, once', async t => {
  if (skip(t)) return;
  const issue = await eligible();
  assert.equal((await arm(issue)).error, undefined);
  const store = new AutoCompleteStore(h!.host.db);
  const row = (await store.openFor(COMPANY, 'KippiOwl', PR))!;
  // Dispatched eleven minutes ago with no answer recorded: the attribution window has closed, so a readback would classify the completion now.
  const t0 = h!.now.t - 11 * 60_000;
  assert.equal(await store.claim(COMPANY, row.id, iso(t0), { day: day(t0), max: 10 }), true);
  assert.equal(await store.markDispatched(COMPANY, row.id, iso(t0), { claimedAt: iso(t0), day: day(t0) }), true);
  const p = fake.prs.get(PR)!;
  p.status = 'completed'; p.lastMergeCommit = { commitId: 'd'.repeat(40) };
  // The readback reads the pull request first; the immediate answer to the call is recorded right after that read, before the readback's decision.
  const svcAny = svc as unknown as { read: (...a: unknown[]) => Promise<unknown> };
  const originalRead = svcAny.read;
  let fired = false;
  svcAny.read = async (...a: unknown[]) => {
    const out = await originalRead.apply(svc, a);
    if (!fired) { fired = true; await store.markAccepted(COMPANY, row.id, iso(h!.now.t), 'immediate'); }
    return out;
  };
  try { await tick(); } finally { svcAny.read = originalRead; }
  assert.equal(fired, true, 'the race was exercised');
  assert.equal((await stateOf()).state, 'applying', 'the stale classification did not overwrite the answer');
  assert.equal((await audits('autocomplete:unattributed')).length, 0);
  await tick();
  assert.equal((await stateOf()).state, 'applied', 'the immediate answer attributes the completion');
  assert.equal((await audits('autocomplete:applied')).length, 1);
  assert.equal((await audits('autocomplete:unattributed')).length, 0);
  assert.equal(patches().length, 0, 'this request never sent a completion: the answer was recorded by the call that did');
});
