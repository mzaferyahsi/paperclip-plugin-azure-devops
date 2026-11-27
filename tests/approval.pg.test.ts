// Merge approval inside the organisation: verdict ledger, mechanical preconditions, approver tools, escalation, dual control.
import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeAdo } from './fake-ado.ts';
import { addIssue, AUTHOR_AGENT, baseConfig, COMPANY, makeHarness, OPERATOR_AGENT, REVIEWER_AGENT, type Harness } from './test-host.ts';
import { Service } from '../src/service.ts';
import { makeToolRunner, settleApprovedActions } from '../src/tools/index.ts';
import { parseConfig, validateConfig } from '../src/config.ts';
import { NS } from '../src/namespace.ts';

const SECURITY = 'a0000000-0000-4000-8000-000000000004';
const CEO = 'a0000000-0000-4000-8000-000000000005';
const TECH_LEAD = 'a0000000-0000-4000-8000-000000000006';
const approval = (over: Record<string, unknown> = {}) => ({ mode: 'approvers', approverAgentIds: [CEO, TECH_LEAD], verdictFunctions: { qa: [REVIEWER_AGENT], security: [SECURITY] }, requiredVerdictFunctions: ['qa', 'security'], ...over });
const cfgWith = (fake: FakeAdo, ap: Record<string, unknown>, extra: Record<string, unknown> = {}) => parseConfig(baseConfig(fake, {
  roles: { authorAgentIds: [AUTHOR_AGENT], reviewerAgentIds: [REVIEWER_AGENT, SECURITY], operatorAgentIds: [OPERATOR_AGENT] }, approval: ap, ...extra }));

let fake: FakeAdo; let h: Harness | null; let svc: Service; let run: ReturnType<typeof makeToolRunner>;
test.before(async () => {
  fake = await new FakeAdo().start(); h = await makeHarness(fake); if (!h) return;
  svc = new Service(h.host); run = makeToolRunner(svc, async (_c, id) => ({ [AUTHOR_AGENT]: 'Alice', [REVIEWER_AGENT]: 'QA', [SECURITY]: 'Sec', [CEO]: 'Chief', [TECH_LEAD]: 'Lead', [OPERATOR_AGENT]: 'Operator' } as Record<string, string>)[id] ?? 'Agent');
});
test.after(async () => { await h?.stop(); await fake.stop(); });
let n = 0; const ctx = (agentId: string) => ({ agentId, runId: `e0000000-0000-4000-8000-${String(++n).padStart(12, '0')}`, companyId: COMPANY });
const ok = (name: string, fn: () => Promise<void>) => test(name, async (t) => { if (!h) return t.skip('embedded Postgres not available'); await fn(); });
const data = (r: { data?: unknown }) => r.data as Record<string, any>;
const setMode = (ap: Record<string, unknown>, extra: Record<string, unknown> = {}) => h!.configs.set(COMPANY, cfgWith(fake, ap, extra));

async function readyPr(key: string, branch: string) {
  const issue = addIssue(h!, key);
  const created = await run('ado_pr_create', { repository: 'widgets', sourceBranch: branch, title: key, issueId: issue.id }, ctx(AUTHOR_AGENT));
  assert.equal(created.error, undefined, JSON.stringify(created));
  const prId = data(created).prId; const pr = fake.prs.get(prId)!;
  fake.evaluations.set(prId, [{ status: 'approved', configuration: { isBlocking: true, isEnabled: true, type: { displayName: 'Build' } } }]);
  return { issue, prId, pr };
}
const review = (prId: number, agent: string, vote = 10, iteration = 1) => run('ado_pr_review_post', { prId, repository: 'widgets', iteration, vote, summary: 'checked' }, ctx(agent));

ok('approvers mode: not ready without verdicts, then proposal, facts, approval and apply by the plugin; nobody from the board is asked', async () => {
  setMode(approval());
  const { issue, prId, pr } = await readyPr('ENG-300', 'alice/eng-300-merge');
  pr.statuses = [{ id: 1, state: 'succeeded', description: 'ok', context: { name: 'review', genre: 'paperclip' }, iterationId: 1 }];
  const early = await run('ado_pr_complete_apply', { prId, repository: 'widgets', mergeStrategy: 'squash', reason: 'ready' }, ctx(OPERATOR_AGENT));
  assert.equal(early.error, 'not_ready'); assert.match(String(early.content), /no qa verdict/);
  assert.equal((await review(prId, REVIEWER_AGENT)).error, undefined);
  assert.equal((await review(prId, SECURITY, 5)).error, undefined);
  const p = await run('ado_pr_complete_apply', { prId, repository: 'widgets', mergeStrategy: 'squash', reason: 'ready' }, ctx(OPERATOR_AGENT));
  assert.equal(p.error, undefined, JSON.stringify(p)); assert.equal(data(p).status, 'awaiting_approval');
  assert.equal(h!.interactions.size, 0, 'no human card in approvers mode');
  const task = [...h!.issues.values()].find((i) => i.parentId === issue.id); assert.ok(task, 'an approval task exists'); assert.equal(task!.assigneeAgentId, CEO);
  const facts = await run('ado_pr_approval_get', { actionId: data(p).actionId }, ctx(CEO));
  assert.equal(data(facts).ready, true, JSON.stringify(facts)); assert.equal(data(facts).verdicts.length, 2);
  const head = data(facts).headCommit as string;
  assert.equal((await run('ado_pr_approval_post', { actionId: data(p).actionId, decision: 'approve', headCommit: '1234567' }, ctx(CEO))).error, 'commit_mismatch');
  assert.equal((await run('ado_pr_approval_post', { actionId: data(p).actionId, decision: 'approve', headCommit: head }, ctx(AUTHOR_AGENT))).error, 'role_denied');
  assert.equal((await run('ado_pr_approval_post', { actionId: data(p).actionId, decision: 'approve', headCommit: head }, ctx(OPERATOR_AGENT))).error, 'role_denied', 'the proposer is not an approver');
  assert.equal(pr.status, 'active');
  const a = await run('ado_pr_approval_post', { actionId: data(p).actionId, decision: 'approve', headCommit: head }, ctx(CEO));
  assert.equal(a.error, undefined, JSON.stringify(a)); assert.equal(data(a).status, 'approved');
  assert.equal((await run('ado_pr_approval_post', { actionId: data(p).actionId, decision: 'approve', headCommit: head }, ctx(CEO))).error, undefined, 'idempotent');
  assert.equal(await settleApprovedActions(svc, run), 1);
  assert.equal(pr.status, 'completed'); assert.notEqual(pr.completionOptions?.bypassPolicy, true);
  assert.ok(issue.comments.some((c) => /Approved by Chief/.test(c)));
  const act = (await h!.pg.query<{ status: string; approved_by_agent_id: string }>(`SELECT status,approved_by_agent_id FROM ${NS}.action WHERE id=$1`, [data(p).actionId]))[0]!;
  assert.deepEqual([act.status, act.approved_by_agent_id], ['applied', CEO]);
});

ok('a push after the verdicts empties them; an approval for an older commit is refused; a later negative vote cancels a verdict', async () => {
  setMode(approval());
  const { prId, pr } = await readyPr('ENG-301', 'alice/eng-301-push');
  await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
  const p = await run('ado_pr_complete_apply', { prId, repository: 'widgets', mergeStrategy: 'squash' }, ctx(OPERATOR_AGENT));
  assert.equal(data(p).status, 'awaiting_approval');
  const head = data(await run('ado_pr_approval_get', { prId, repository: 'widgets' }, ctx(CEO))).headCommit as string;
  pr.lastMergeSourceCommit = { commitId: 'e'.repeat(40) };
  const r = await run('ado_pr_approval_post', { actionId: data(p).actionId, decision: 'approve', headCommit: head }, ctx(CEO));
  assert.equal(r.error, 'commit_changed');
  const facts = await run('ado_pr_approval_get', { prId, repository: 'widgets' }, ctx(CEO));
  assert.equal(data(facts).ready, false); assert.match(String(facts.content), /no qa verdict/);
});

ok('separation of duties: the author, a verdict giver and an unknown author cannot be approved around', async () => {
  const { prId } = await readyPr('ENG-302', 'alice/eng-302-sep');
  await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
  // the approver authored the pull request
  setMode(approval({ approverAgentIds: [AUTHOR_AGENT, CEO] }));
  const asAuthor = await run('ado_pr_approval_get', { prId, repository: 'widgets' }, ctx(AUTHOR_AGENT));
  assert.match(String(asAuthor.content), /you authored this pull request/);
  // a verdict giver as approver is a config error
  const bad = validateConfig(cfgWith(fake, approval({ approverAgentIds: [REVIEWER_AGENT] })));
  assert.equal(bad.ok, false); assert.ok(bad.errors.some((e) => /cannot also give a verdict/.test(e)));
  const noFn = validateConfig(cfgWith(fake, approval({ verdictFunctions: { qa: [REVIEWER_AGENT] } })));
  assert.ok(noFn.errors.some((e) => /"security" verdict function/.test(e)));
  assert.ok(validateConfig(cfgWith(fake, approval({ approverAgentIds: [] }))).errors.some((e) => /at least one approver/.test(e)));
  assert.equal(validateConfig(cfgWith(fake, approval())).ok, true);
  // PR with no recorded author agent
  const other = fake.addPr({ pullRequestId: 777, title: 'x', sourceRefName: 'refs/heads/other/x' });
  fake.evaluations.set(other.pullRequestId, [{ status: 'approved', configuration: { isBlocking: true, isEnabled: true, type: { displayName: 'Build' } } }]);
  setMode(approval());
  const unknown = await run('ado_pr_approval_get', { prId: 777, repository: 'widgets' }, ctx(CEO));
  assert.match(String(unknown.content), /author agent of this pull request is not recorded/);
  setMode(approval({ allowUnknownAuthor: true }));
  assert.doesNotMatch(String((await run('ado_pr_approval_get', { prId: 777, repository: 'widgets' }, ctx(CEO))).content), /not recorded/);
});

ok('reject needs a reason and ends the request; the board mode default is untouched', async () => {
  setMode(approval());
  const { prId } = await readyPr('ENG-303', 'alice/eng-303-rej');
  await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
  const p = await run('ado_pr_complete_apply', { prId, repository: 'widgets', mergeStrategy: 'squash' }, ctx(OPERATOR_AGENT));
  assert.equal((await run('ado_pr_approval_post', { actionId: data(p).actionId, decision: 'reject' }, ctx(CEO))).error, 'bad_request');
  assert.equal((await run('ado_pr_approval_post', { actionId: data(p).actionId, decision: 'reject', reason: 'not now' }, ctx(CEO))).error, undefined);
  const row = (await h!.pg.query<{ status: string; reject_reason: string }>(`SELECT status,reject_reason FROM ${NS}.action WHERE id=$1`, [data(p).actionId]))[0]!;
  assert.deepEqual([row.status, row.reject_reason], ['rejected', 'not now']);
  setMode({ mode: 'board' });
  assert.equal(parseConfig({}).approval.mode, 'board');
});

ok('no approver in time: escalated to the board as a human-only card, and the board decision applies it', async () => {
  setMode(approval({ approvalTimeoutMinutes: 15 }));
  const { issue, prId, pr } = await readyPr('ENG-304', 'alice/eng-304-late');
  await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
  const p = await run('ado_pr_complete_apply', { prId, repository: 'widgets', mergeStrategy: 'squash' }, ctx(OPERATOR_AGENT));
  assert.equal(await settleApprovedActions(svc, run), 0, 'nothing to do before the deadline');
  h!.now.t += 16 * 60_000;
  await settleApprovedActions(svc, run);
  const row = (await h!.pg.query<{ status: string; interaction_id: string }>(`SELECT status,interaction_id FROM ${NS}.action WHERE id=$1`, [data(p).actionId]))[0]!;
  assert.equal(row.status, 'escalated'); assert.ok(h!.interactions.get(row.interaction_id));
  assert.ok(issue.comments.some((c) => /escalated to the board/.test(c)));
  const card = h!.interactions.get(row.interaction_id)!; card.status = 'resolved'; card.outcome = 'accepted'; card.resolvedByUserId = 'gX9MVIvukHQLc5Lz3dvW8go3YSHnrkOE';
  assert.equal(await settleApprovedActions(svc, run), 1);
  assert.equal(pr.status, 'completed');
});

ok('both mode: an approver and then a person; an agent cannot stand in for the person', async () => {
  setMode(approval({ mode: 'both' }));
  const { prId, pr } = await readyPr('ENG-305', 'alice/eng-305-both');
  await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
  const p = await run('ado_pr_complete_apply', { prId, repository: 'widgets', mergeStrategy: 'squash' }, ctx(OPERATOR_AGENT));
  const head = data(await run('ado_pr_approval_get', { prId, repository: 'widgets' }, ctx(TECH_LEAD))).headCommit as string;
  const a = await run('ado_pr_approval_post', { actionId: data(p).actionId, decision: 'approve', headCommit: head }, ctx(TECH_LEAD));
  assert.equal(data(a).status, 'awaiting_confirmation');
  assert.equal(await settleApprovedActions(svc, run), 0, 'waits for the person');
  const row = (await h!.pg.query<{ interaction_id: string }>(`SELECT interaction_id FROM ${NS}.action WHERE id=$1`, [data(p).actionId]))[0]!;
  const card = h!.interactions.get(row.interaction_id)!; card.status = 'resolved'; card.outcome = 'accepted'; card.resolvedByAgentId = CEO;
  await settleApprovedActions(svc, run); assert.equal(pr.status, 'active', 'an agent-accepted card does not count');
});

ok('staging gate: required for listed repositories, posted by gate agents only, per commit', async () => {
  setMode(approval({ stagingGateAgentIds: [OPERATOR_AGENT] }), { projects: [{ projectId: fake.project.id, name: fake.project.name, protectedBranches: ['refs/heads/main'], stagingGateRepositories: ['widgets'] }] });
  const { prId } = await readyPr('ENG-306', 'alice/eng-306-gate');
  await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
  assert.match(String((await run('ado_pr_complete_apply', { prId, repository: 'widgets', mergeStrategy: 'squash' }, ctx(OPERATOR_AGENT))).content), /staging gate has no result/);
  const g = { prId, repository: 'widgets', state: 'succeeded', evidenceUrl: 'https://ci.example/run/1' };
  assert.equal((await run('ado_pr_gate_post', g, ctx(CEO))).error, 'role_denied');
  assert.equal((await run('ado_pr_gate_post', g, ctx(OPERATOR_AGENT))).error, undefined);
  const p = await run('ado_pr_complete_apply', { prId, repository: 'widgets', mergeStrategy: 'squash' }, ctx(OPERATOR_AGENT));
  assert.equal(data(p).status, 'awaiting_approval', JSON.stringify(p));
});

ok('without the issues.create capability the approvers are asked by a comment and a wake-up', async () => {
  setMode(approval()); h!.childIssues.allowed = false;
  try {
    const { issue, prId } = await readyPr('ENG-307', 'alice/eng-307-nocap');
    await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
    const p = await run('ado_pr_complete_apply', { prId, repository: 'widgets', mergeStrategy: 'squash' }, ctx(OPERATOR_AGENT));
    assert.equal(p.error, undefined, JSON.stringify(p));
    assert.ok(issue.comments.some((c) => /Merge approval needed/.test(c)) && issue.wakes.some((w) => w.reason === 'approval_requested'));
  } finally { h!.childIssues.allowed = true; }
});

ok('config holes are closed: empty or shared verdict functions, approvers who are authors, reviewers or gate agents', async () => {
  const errs = (ap: Record<string, unknown>, roles?: Record<string, unknown>) => validateConfig(cfgWith(fake, approval(ap), roles ? { roles } : {})).errors.join(' | ');
  assert.match(errs({ requiredVerdictFunctions: [] }), /at least one verdict function/);
  assert.match(errs({ verdictFunctions: { qa: [REVIEWER_AGENT], security: [REVIEWER_AGENT] } }), /both the qa and the security verdict/);
  assert.doesNotMatch(errs({ approverAgentIds: [CEO, AUTHOR_AGENT] }), /author/, 'an approver may be an author: the per-pull-request refusal does the work');
  assert.match(errs({ approverAgentIds: [CEO, SECURITY] }), /cannot also give a verdict/);
  assert.doesNotMatch(errs({ stagingGateAgentIds: [CEO] }), /staging/, 'an approver may be a gate agent; the per-commit refusal does the work');
  assert.equal(parseConfig({ approval: { requiredVerdictFunctions: ['QA'], verdictFunctions: { QA: [REVIEWER_AGENT] } } }).approval.requiredVerdictFunctions[0], 'qa', 'names are lower-cased');
});

ok('a status policy alone is not a passing pipeline; a push between approval and apply is not merged; the approver is woken; proposers see facts', async () => {
  setMode(approval());
  const { issue, prId, pr } = await readyPr('ENG-308', 'alice/eng-308-late-push');
  fake.evaluations.set(prId, [{ status: 'approved', configuration: { isBlocking: true, isEnabled: true, type: { displayName: 'Status' } } }]);
  await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
  assert.match(String((await run('ado_pr_complete_apply', { prId, repository: 'widgets', mergeStrategy: 'squash' }, ctx(OPERATOR_AGENT))).content), /no blocking Build policy/);
  fake.evaluations.set(prId, [{ status: 'approved', configuration: { isBlocking: true, isEnabled: true, type: { displayName: 'Build' } } }]);
  const p = await run('ado_pr_complete_apply', { prId, repository: 'widgets', mergeStrategy: 'squash' }, ctx(OPERATOR_AGENT));
  assert.equal(data(p).status, 'awaiting_approval');
  const task = [...h!.issues.values()].find((i) => i.parentId === issue.id)!;
  assert.ok(task.wakes.some((w) => w.reason === 'approval_requested'), 'the approver is woken');
  const view = await run('ado_pr_approval_get', { actionId: data(p).actionId }, ctx(OPERATOR_AGENT));
  assert.doesNotMatch(String(view.content), /not a configured approver/);
  const head = data(await run('ado_pr_approval_get', { prId, repository: 'widgets' }, ctx(CEO))).headCommit as string;
  assert.equal((await run('ado_pr_approval_post', { actionId: data(p).actionId, decision: 'approve', headCommit: head }, ctx(CEO))).error, undefined);
  pr.lastMergeSourceCommit = { commitId: 'd'.repeat(40) };
  await settleApprovedActions(svc, run);
  assert.equal(pr.status, 'active', 'the new commit was not merged');
  assert.equal(task.status, 'done', 'the plugin closes the approval task once the approver has decided');
});

ok('an author-role agent may ask for approval of its own pull request only', async () => {
  setMode(approval());
  const { prId } = await readyPr('ENG-309', 'alice/eng-309-own');
  await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
  const other = 'a0000000-0000-4000-8000-000000000007';
  h!.configs.set(COMPANY, cfgWith(fake, approval(), { roles: { authorAgentIds: [AUTHOR_AGENT, other], reviewerAgentIds: [REVIEWER_AGENT, SECURITY], operatorAgentIds: [OPERATOR_AGENT] } }));
  assert.equal((await run('ado_pr_complete_apply', { prId, repository: 'widgets', mergeStrategy: 'squash' }, ctx(other))).error, 'role_denied');
  assert.equal((await run('ado_pr_complete_apply', { prId, repository: 'widgets', mergeStrategy: 'squash' }, ctx(AUTHOR_AGENT))).error, undefined);
});

ok('an approver who tries to propose is told who to ask instead of the board', async () => {
  setMode(approval());
  const { prId } = await readyPr('ENG-310', 'alice/eng-310-ask');
  const r = await run('ado_pr_complete_apply', { prId, repository: 'widgets', mergeStrategy: 'squash' }, ctx(CEO));
  assert.equal(r.error, 'role_denied'); assert.match(String(r.content), /Ask an operator or the pull request's author/);
});

ok('a hand-opened pull request can be adopted once by the author agent of the issue; then it can be updated, reviewed and approved like any other', async () => {
  setMode(approval({ allowUnknownAuthor: false }));
  const issue = addIssue(h!, 'ENG-311', { assigneeAgentId: AUTHOR_AGENT });
  const pr = fake.addPr({ pullRequestId: 911, title: 'hand opened', sourceRefName: 'refs/heads/alice/eng-311-manual', isDraft: true });
  fake.evaluations.set(911, [{ status: 'approved', configuration: { isBlocking: true, isEnabled: true, type: { displayName: 'Build' } } }]);
  const link = { kind: 'pull_request', externalId: 911, repository: 'widgets', issueId: issue.id };
  assert.ok(['role_denied', 'not_your_issue'].includes(String((await run('ado_link_create', { ...link, author: true }, ctx(CEO))).error)), 'an approver cannot claim');
  assert.equal((await run('ado_pr_update', { prId: 911, repository: 'widgets', draft: false }, ctx(AUTHOR_AGENT))).error, 'not_plugin_pr');
  const c = await run('ado_link_create', { ...link, author: true }, ctx(AUTHOR_AGENT));
  assert.equal(c.error, undefined, JSON.stringify(c)); assert.equal(data(c).authorRecorded, true);
  const other = addIssue(h!, 'ENG-312', { assigneeAgentId: AUTHOR_AGENT });
  assert.equal((await run('ado_link_create', { ...link, issueId: other.id, author: true }, ctx(AUTHOR_AGENT))).error, 'author_already_recorded', 'one author per pull request');
  assert.equal((await run('ado_pr_update', { prId: 911, repository: 'widgets', draft: false }, ctx(AUTHOR_AGENT))).error, undefined);
  assert.equal(pr.isDraft, false);
  const facts = await run('ado_pr_approval_get', { prId: 911, repository: 'widgets' }, ctx(CEO));
  assert.doesNotMatch(String(facts.content), /author agent of this pull request is not recorded/);
  assert.match(String(facts.content), /no qa verdict/);
});

ok('a hand-opened draft can be published (and only that) by the author agent or operator who has it linked to their issue', async () => {
  setMode(approval({ allowUnknownAuthor: true }));
  const issue = addIssue(h!, 'ENG-313', { assigneeAgentId: AUTHOR_AGENT });
  const pr = fake.addPr({ pullRequestId: 913, title: 'by hand', sourceRefName: 'refs/heads/alice/eng-313-hand', isDraft: true });
  fake.evaluations.set(913, [{ status: 'approved', configuration: { isBlocking: true, isEnabled: true, type: { displayName: 'Build' } } }]);
  await run('ado_link_create', { kind: 'pull_request', externalId: 913, repository: 'widgets', issueId: issue.id }, ctx(OPERATOR_AGENT));
  assert.equal((await run('ado_pr_update', { prId: 913, repository: 'widgets', draft: false }, ctx(REVIEWER_AGENT))).error, 'role_denied', 'reviewers do not publish');
  assert.equal((await run('ado_pr_update', { prId: 913, repository: 'widgets', title: 'new title', draft: false }, ctx(AUTHOR_AGENT))).error, 'not_plugin_pr', 'text stays the opener\'s');
  const stranger = 'a0000000-0000-4000-8000-000000000008';
  h!.configs.set(COMPANY, cfgWith(fake, approval({ allowUnknownAuthor: true }), { roles: { authorAgentIds: [AUTHOR_AGENT, stranger], reviewerAgentIds: [REVIEWER_AGENT, SECURITY], operatorAgentIds: [OPERATOR_AGENT] } }));
  assert.equal((await run('ado_pr_update', { prId: 913, repository: 'widgets', draft: false }, ctx(stranger))).error, 'not_plugin_pr', 'not linked to their issue');
  assert.equal((await run('ado_pr_update', { prId: 913, repository: 'widgets', draft: false }, ctx(AUTHOR_AGENT))).error, undefined);
  assert.equal(pr.isDraft, false);
  assert.equal((await review(913, REVIEWER_AGENT, 10)).error, undefined, 'now reviewers can vote');
  const facts = await run('ado_pr_approval_get', { prId: 913, repository: 'widgets' }, ctx(CEO));
  assert.doesNotMatch(String(facts.content), /not recorded/); assert.match(String(facts.content), /no security verdict/);
});

ok('repositories that need no pipeline do not need a Build policy; others still do', async () => {
  const { prId } = await readyPr('ENG-314', 'alice/eng-314-docs');
  fake.evaluations.set(prId, []);
  await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
  setMode(approval());
  assert.match(String((await run('ado_pr_approval_get', { prId, repository: 'widgets' }, ctx(CEO))).content), /no blocking Build policy/);
  setMode(approval({ pipelineOptionalRepositories: ['Widgets'] }));
  assert.doesNotMatch(String((await run('ado_pr_approval_get', { prId, repository: 'widgets' }, ctx(CEO))).content), /Build policy/);
});

ok('an operator can publish or un-draft a pull request but cannot edit its text', async () => {
  setMode(approval());
  const issue = addIssue(h!, 'ENG-315');
  const created = await run('ado_pr_create', { repository: 'widgets', sourceBranch: 'alice/eng-315-draft', title: 'Drafty', issueId: issue.id, draft: true }, ctx(AUTHOR_AGENT));
  const prId = data(created).prId; const pr = fake.prs.get(prId)!;
  assert.equal(pr.isDraft, true);
  assert.equal((await run('ado_pr_update', { prId, repository: 'widgets', title: 'Renamed', draft: false }, ctx(OPERATOR_AGENT))).error, 'role_denied');
  assert.equal((await run('ado_pr_update', { prId, repository: 'widgets', draft: false }, ctx(REVIEWER_AGENT))).error, 'role_denied');
  assert.equal((await run('ado_pr_update', { prId, repository: 'widgets', draft: false }, ctx(OPERATOR_AGENT))).error, undefined);
  assert.equal(pr.isDraft, false);
});

ok('the only approver authored the pull request: the board gets the card at once and its approval merges', async () => {
  // The CEO is the sole approver and also opens the pull request (every agent that is not a reviewer counts as an author).
  setMode(approval({ approverAgentIds: [CEO] }), { roles: { everyoneIsAuthor: true, reviewerAgentIds: [REVIEWER_AGENT, SECURITY], operatorAgentIds: [OPERATOR_AGENT] } });
  const issue = addIssue(h!, 'ENG-399');
  const created = await run('ado_pr_create', { repository: 'widgets', sourceBranch: 'chief/eng-399-own', title: 'ENG-399', issueId: issue.id }, ctx(CEO));
  assert.equal(created.error, undefined, JSON.stringify(created));
  const prId = data(created).prId; const pr = fake.prs.get(prId)!;
  fake.evaluations.set(prId, [{ status: 'approved', configuration: { isBlocking: true, isEnabled: true, type: { displayName: 'Build' } } }]);
  await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
  const p = await run('ado_pr_complete_apply', { prId, repository: 'widgets', mergeStrategy: 'squash' }, ctx(CEO));
  assert.equal(p.error, undefined, JSON.stringify(p));
  assert.equal(data(p).status, 'escalated');
  const row = (await h!.pg.query<{ status: string; interaction_id: string }>(`SELECT status,interaction_id FROM ${NS}.action WHERE id=$1`, [data(p).actionId]))[0]!;
  const card = h!.interactions.get(row.interaction_id)!; assert.ok(card, 'a human card exists on the issue');
  assert.equal(pr.status, 'active');
  card.status = 'resolved'; card.outcome = 'accepted'; card.resolvedByUserId = 'gX9MVIvukHQLc5Lz3dvW8go3YSHnrkOE';
  assert.equal(await settleApprovedActions(svc, run), 1);
  assert.equal(pr.status, 'completed');
  // The switch can be turned off: then the approvers are asked as before.
  setMode(approval({ approverAgentIds: [CEO], boardWhenNoApprover: false }), { roles: { everyoneIsAuthor: true, reviewerAgentIds: [REVIEWER_AGENT, SECURITY], operatorAgentIds: [OPERATOR_AGENT] } });
  const issue2 = addIssue(h!, 'ENG-400');
  const c2 = await run('ado_pr_create', { repository: 'widgets', sourceBranch: 'chief/eng-400-own', title: 'ENG-400', issueId: issue2.id }, ctx(CEO));
  const id2 = data(c2).prId; fake.evaluations.set(id2, [{ status: 'approved', configuration: { isBlocking: true, isEnabled: true, type: { displayName: 'Build' } } }]);
  await review(id2, REVIEWER_AGENT); await review(id2, SECURITY);
  assert.equal(data(await run('ado_pr_complete_apply', { prId: id2, repository: 'widgets', mergeStrategy: 'squash' }, ctx(CEO))).status, 'awaiting_approval');
});

ok('an approver may also be a reviewer and a gate agent, but never decides on a commit whose gate result they posted', async () => {
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD], stagingGateAgentIds: [CEO] }), { roles: { authorAgentIds: [AUTHOR_AGENT], reviewerAgentIds: [REVIEWER_AGENT, SECURITY, CEO], operatorAgentIds: [OPERATOR_AGENT] }, projects: [{ projectId: fake.project.id, name: fake.project.name, protectedBranches: ['refs/heads/main'], stagingGateRepositories: ['widgets'] }] });
  assert.deepEqual(validateConfig(cfgWith(fake, approval({ approverAgentIds: [CEO], stagingGateAgentIds: [CEO] }), { roles: { authorAgentIds: [AUTHOR_AGENT], reviewerAgentIds: [REVIEWER_AGENT, SECURITY, CEO], operatorAgentIds: [OPERATOR_AGENT] } })).errors.filter((e) => /CEO|reviewer|staging gate results/.test(e)), []);
  const { prId } = await readyPr('ENG-410', 'alice/eng-410-gate');
  await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
  assert.equal((await run('ado_pr_gate_post', { prId, repository: 'widgets', state: 'succeeded', evidenceUrl: 'https://ci.example/run/2' }, ctx(CEO))).error, undefined);
  assert.match(String((await run('ado_pr_approval_get', { prId, repository: 'widgets' }, ctx(CEO))).content), /you posted the staging gate result/);
  assert.doesNotMatch(String((await run('ado_pr_approval_get', { prId, repository: 'widgets' }, ctx(TECH_LEAD))).content), /staging gate result/);
});

ok('a protected pipeline run is decided by another approver agent, not the board; the proposer cannot approve it', async () => {
  const projects = [{ projectId: fake.project.id, name: fake.project.name, protectedBranches: ['refs/heads/main'], protectedPipelines: [77] }];
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD] }), { projects });
  const issue = addIssue(h!, 'ENG-420', { assigneeAgentId: OPERATOR_AGENT });
  const runs = () => fake.calls.filter((c) => /pipelines\/77\/runs/.test(c.path)).length;
  const before = runs(); const cards = h!.interactions.size;
  assert.equal((await run('ado_pipeline_run_create', { pipelineId: 77, branch: 'feature/x' }, ctx(OPERATOR_AGENT))).error, 'bad_request', 'a reason is required when an agent decides');
  const p = await run('ado_pipeline_run_create', { pipelineId: 77, branch: 'feature/x', reason: 'validate the manifest' }, ctx(OPERATOR_AGENT));
  assert.equal(data(p).status, 'awaiting_approval', JSON.stringify(p));
  assert.equal(h!.interactions.size, cards, 'no card for the board');
  const id = data(p).actionId;
  const facts = await run('ado_pr_approval_get', { actionId: id }, ctx(CEO));
  assert.equal(data(facts).ready, true); assert.equal(data(facts).run.pipelineId, 77);
  assert.equal((await run('ado_pr_approval_post', { actionId: id, decision: 'approve' }, ctx(OPERATOR_AGENT))).error, 'role_denied');
  assert.equal(runs(), before, 'nothing queued before the approval');
  const ok1 = await run('ado_pr_approval_post', { actionId: id, decision: 'approve' }, ctx(CEO));
  assert.equal(ok1.error, undefined, JSON.stringify(ok1));
  assert.equal(await settleApprovedActions(svc, run), 1);
  assert.equal(runs(), before + 1, 'the plugin queued the approved run');
  assert.ok(issue.comments.some((c) => /Approved by/.test(c)));
  // A proposer who is the only approver cannot decide; with nobody else the board gets the card.
  setMode(approval({ approverAgentIds: [CEO] }), { projects, roles: { authorAgentIds: [AUTHOR_AGENT], reviewerAgentIds: [REVIEWER_AGENT, SECURITY], operatorAgentIds: [OPERATOR_AGENT, CEO] } });
  addIssue(h!, 'ENG-421', { assigneeAgentId: CEO });
  const q = await run('ado_pipeline_run_create', { pipelineId: 77, branch: 'feature/y', reason: 'again' }, ctx(CEO));
  assert.equal(data(q).status, 'escalated', 'the only approver proposed it himself');
  // The switch off: a person again.
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD], pipelineRunsByApprovers: false }), { projects });
  assert.equal(data(await run('ado_pipeline_run_create', { pipelineId: 77, branch: 'feature/z' }, ctx(OPERATOR_AGENT))).status, 'awaiting_confirmation');
});

ok('a protected pipeline run asks on the issue the run checked out, even with two issues in progress', async () => {
  const projects = [{ projectId: fake.project.id, name: fake.project.name, protectedBranches: ['refs/heads/main'], protectedPipelines: [77] }];
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD] }), { projects });
  const a = addIssue(h!, 'ENG-430', { assigneeAgentId: OPERATOR_AGENT }); const b = addIssue(h!, 'ENG-431', { assigneeAgentId: OPERATOR_AGENT });
  const c1 = ctx(OPERATOR_AGENT);
  assert.equal((await run('ado_pipeline_run_create', { pipelineId: 77, branch: 'feature/m', reason: 'validate' }, c1)).error, 'no_issue_for_confirmation', 'ambiguous without a checkout');
  h!.checkouts.set(c1.runId, b.id);
  const p = await run('ado_pipeline_run_create', { pipelineId: 77, branch: 'feature/m', reason: 'validate' }, c1);
  assert.equal(data(p).status, 'awaiting_approval', JSON.stringify(p));
  assert.ok(b.comments.length > 0 || h!.interactions.size >= 0);
  const other = ctx(OPERATOR_AGENT);
  const q = await run('ado_pipeline_run_create', { pipelineId: 77, branch: 'feature/n', reason: 'validate', issueId: a.id }, other);
  assert.equal(data(q).status, 'awaiting_approval', JSON.stringify(q));
});

ok('a new proposal after a consumed protected run is a fresh attempt with its own approval; pending ones are reused; replaying the old one queues nothing', async () => {
  const projects = [{ projectId: fake.project.id, name: fake.project.name, protectedBranches: ['refs/heads/main'], protectedPipelines: [77] }];
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD] }), { projects });
  const i440 = addIssue(h!, 'ENG-440', { assigneeAgentId: OPERATOR_AGENT });
  const ctx2 = () => { const c = ctx(OPERATOR_AGENT); h!.checkouts.set(c.runId, i440.id); return c; };
  const runs = () => fake.calls.filter((c) => /pipelines\/77\/runs/.test(c.path)).length;
  const before = runs();
  const args = { pipelineId: 77, branch: 'feature/redo', reason: 'validate' };
  const first = data(await run('ado_pipeline_run_create', args, ctx2()));
  assert.equal(first.status, 'awaiting_approval');
  assert.equal((await run('ado_pr_approval_post', { actionId: first.actionId, decision: 'approve' }, ctx(CEO))).error, undefined);
  assert.equal(await settleApprovedActions(svc, run), 1);
  assert.equal(runs(), before + 1);
  // Same commit and inputs, same instant: a new attempt, not the old "Already applied".
  const second = data(await run('ado_pipeline_run_create', args, ctx2()));
  assert.notEqual(second.actionId, first.actionId, 'a fresh action');
  assert.equal(second.status, 'awaiting_approval', 'it needs its own approval');
  assert.equal(runs(), before + 1, 'nothing queued by merely proposing');
  // While it is pending, proposing again reuses it.
  const again = data(await run('ado_pipeline_run_create', args, ctx2()));
  assert.equal(again.actionId, second.actionId);
  assert.match(String((await run('ado_pipeline_run_create', args, ctx2())).content), /Already awaiting approval/);
  // Replaying the consumed action returns its result and queues nothing.
  const replay = await run('ado_pipeline_run_create', { ...args, actionId: first.actionId }, ctx2());
  assert.equal(data(replay).status, 'applied'); assert.equal(data(replay).actionId, first.actionId);
  assert.equal(runs(), before + 1, 'the replay queued nothing');
  // The new attempt runs only after its own approval, once.
  assert.equal(await settleApprovedActions(svc, run), 0, 'not approved yet');
  assert.equal((await run('ado_pr_approval_post', { actionId: second.actionId, decision: 'approve' }, ctx(TECH_LEAD))).error, undefined);
  assert.equal(await settleApprovedActions(svc, run), 1);
  assert.equal(runs(), before + 2);
  assert.equal(await settleApprovedActions(svc, run), 0);
  assert.equal(runs(), before + 2, 'applied once');
});

ok('other gated tools keep "already applied" for a repeated completion proposal', async () => {
  setMode(approval());
  const { prId } = await readyPr('ENG-441', 'alice/eng-441-dup');
  await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
  const p1 = data(await run('ado_pr_complete_apply', { prId, repository: 'widgets', mergeStrategy: 'squash' }, ctx(OPERATOR_AGENT)));
  assert.equal(p1.status, 'awaiting_approval');
  const p2 = data(await run('ado_pr_complete_apply', { prId, repository: 'widgets', mergeStrategy: 'squash' }, ctx(OPERATOR_AGENT)));
  assert.equal(p2.actionId, p1.actionId);
});

ok("policy 'reviewers' re-evaluates only a pending reviewers evaluation, after approval", async () => {
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD] }));
  const { prId } = await readyPr('ENG-460', 'alice/eng-460-reviewers');
  // The refresh moves the reviewer identity's own vote, so it must be 5 or 10 on this head before anything is queued (ALRAA-2987).
  assert.equal((await review(prId, REVIEWER_AGENT, 10)).error, undefined);
  const issue = addIssue(h!, 'ENG-461', { assigneeAgentId: OPERATOR_AGENT });
  const ctx3 = () => { const c = ctx(OPERATOR_AGENT); h!.checkouts.set(c.runId, issue.id); return c; };
  const patches = () => fake.calls.filter((c) => c.method === 'PATCH' && /policy\/evaluations\//.test(c.path)).length;
  const args = { prId, repository: 'widgets', policy: 'reviewers', reason: 'queued after all votes' };
  const cfgOf = (type: string, status: string) => ({ status, configuration: { isBlocking: true, isEnabled: true, type: { displayName: type } } });
  // Nothing pending: refused. A pending Build evaluation is not touched by policy=reviewers.
  fake.evaluations.set(prId, [cfgOf('Minimum number of reviewers', 'approved'), cfgOf('Build', 'queued')]);
  assert.equal((await run('ado_pr_policy_queue_apply', args, ctx3())).error, 'not_ready');
  assert.equal((await run('ado_pr_policy_queue_apply', { ...args, policy: 'other' }, ctx3())).error, 'bad_request');
  fake.evaluations.set(prId, [cfgOf('Minimum number of reviewers', 'queued'), cfgOf('Build', 'queued')]);
  const before = patches();
  const first = data(await run('ado_pr_policy_queue_apply', args, ctx3()));
  assert.equal(first.status, 'awaiting_approval', JSON.stringify(first));
  assert.equal(patches(), before, 'nothing requeued by proposing');
  assert.equal((await run('ado_pr_approval_post', { actionId: first.actionId, decision: 'approve' }, ctx(CEO))).error, undefined);
  assert.equal(await settleApprovedActions(svc, run), 1);
  assert.equal(patches(), before + 1, 'only the reviewers evaluation was requeued, not the Build one');
});

// ALRAA-2987: policy 'reviewers' refreshes the reviewer identity's own vote (zero, restore on the same head), then requeues the evaluation.
// Only the reviewer identity's vote is written; a refusal or a failure writes nothing more and never reads as applied.
const REVIEWER_BOT = 'reviewer-bot';
const revPolicy = (status: string) => ({ status, configuration: { isBlocking: true, isEnabled: true, type: { displayName: 'Minimum number of reviewers' } } });
const reviewerWrites = (prId: number) => fake.calls.filter((c) => c.method === 'PUT' && c.path.includes(`/pullrequests/${prId}/reviewers/${REVIEWER_BOT}`));
const requeues = () => fake.calls.filter((c) => c.method === 'PATCH' && /policy\/evaluations\//.test(c.path)).length;

ok("policy 'reviewers' refresh zeroes and restores the reviewer's own vote on the same head, then requeues the evaluation", async () => {
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD] }));
  const { prId } = await readyPr('ENG-470', 'alice/eng-470-refresh');
  assert.equal((await review(prId, REVIEWER_AGENT, 10)).error, undefined);
  const issue = addIssue(h!, 'ENG-471', { assigneeAgentId: OPERATOR_AGENT });
  const ctx3 = () => { const c = ctx(OPERATOR_AGENT); h!.checkouts.set(c.runId, issue.id); return c; };
  const args = { prId, repository: 'widgets', policy: 'reviewers', reason: 'refresh after the push' };
  fake.evaluations.set(prId, [revPolicy('queued')]);
  const putsBefore = reviewerWrites(prId).length; const patchesBefore = requeues();
  const first = data(await run('ado_pr_policy_queue_apply', args, ctx3()));
  assert.equal(first.status, 'awaiting_approval', JSON.stringify(first));
  assert.equal(reviewerWrites(prId).length, putsBefore, 'nothing written by proposing');
  assert.equal((await run('ado_pr_approval_post', { actionId: first.actionId, decision: 'approve' }, ctx(CEO))).error, undefined);
  assert.equal(await settleApprovedActions(svc, run), 1);
  assert.deepEqual(reviewerWrites(prId).slice(putsBefore).map((c) => (c.body as { vote: number }).vote), [0, 10], 'the own vote: zero, then restore to 10');
  assert.equal(fake.prs.get(prId)!.reviewers.find((r) => r.id === REVIEWER_BOT)!.vote, 10);
  assert.equal(requeues(), patchesBefore + 1, 'the reviewers evaluation was requeued once');
  const order = fake.calls.map((c) => (c.method === 'PUT' && c.path.includes(`/reviewers/${REVIEWER_BOT}`)) ? 'vote' : (c.method === 'PATCH' && /policy\/evaluations\//.test(c.path)) ? 'requeue' : '').filter(Boolean);
  assert.deepEqual(order.slice(-3), ['vote', 'vote', 'requeue'], 'zero, restore, then requeue');
});

ok("policy 'reviewers' refresh is refused up front without a 5 or 10 vote of the reviewer identity, and writes nothing", async () => {
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD] }));
  const { prId, pr } = await readyPr('ENG-472', 'alice/eng-472-novote');
  const issue = addIssue(h!, 'ENG-473', { assigneeAgentId: OPERATOR_AGENT });
  const ctx3 = () => { const c = ctx(OPERATOR_AGENT); h!.checkouts.set(c.runId, issue.id); return c; };
  const args = { prId, repository: 'widgets', policy: 'reviewers', reason: 'no vote yet' };
  fake.evaluations.set(prId, [revPolicy('queued')]);
  const writes0 = reviewerWrites(prId).length; const patches0 = requeues();
  const absent = await run('ado_pr_policy_queue_apply', args, ctx3());
  assert.equal(absent.error, 'not_ready', JSON.stringify(absent));
  assert.match(String(absent.content), /a reviewer must vote 5 or 10 first/);
  pr.reviewers.push({ id: REVIEWER_BOT, displayName: 'Paperclip Reviewer', vote: 0 });
  const zero = await run('ado_pr_policy_queue_apply', args, ctx3());
  assert.equal(zero.error, 'not_ready', JSON.stringify(zero));
  assert.match(String(zero.content), /its vote is 0/);
  assert.equal(reviewerWrites(prId).length, writes0, 'no reviewer vote written');
  assert.equal(requeues(), patches0, 'nothing requeued');
});

ok("policy 'reviewers' refresh: a vote change after approval refuses the approved action, and writes nothing", async () => {
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD] }));
  const { prId, pr } = await readyPr('ENG-474', 'alice/eng-474-changed');
  assert.equal((await review(prId, REVIEWER_AGENT, 10)).error, undefined);
  const issue = addIssue(h!, 'ENG-475', { assigneeAgentId: OPERATOR_AGENT });
  const ctx3 = () => { const c = ctx(OPERATOR_AGENT); h!.checkouts.set(c.runId, issue.id); return c; };
  const args = { prId, repository: 'widgets', policy: 'reviewers', reason: 'vote moved' };
  fake.evaluations.set(prId, [revPolicy('queued')]);
  const first = data(await run('ado_pr_policy_queue_apply', args, ctx3()));
  assert.equal(first.status, 'awaiting_approval', JSON.stringify(first));
  assert.equal((await run('ado_pr_approval_post', { actionId: first.actionId, decision: 'approve' }, ctx(CEO))).error, undefined);
  pr.reviewers.find((r) => r.id === REVIEWER_BOT)!.vote = 5;
  const writes0 = reviewerWrites(prId).length; const patches0 = requeues();
  const replay = await run('ado_pr_policy_queue_apply', { ...args, actionId: first.actionId }, ctx3());
  assert.equal(replay.error, 'state_changed', JSON.stringify(replay));
  assert.equal(reviewerWrites(prId).length, writes0, 'no vote written');
  assert.equal(requeues(), patches0, 'nothing requeued');
});

ok("policy 'reviewers' refresh: a zeroing that fails is reported as failed, nothing is requeued, and the action is not recorded as applied", async () => {
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD] }));
  const { prId, pr } = await readyPr('ENG-476', 'alice/eng-476-failed');
  assert.equal((await review(prId, REVIEWER_AGENT, 10)).error, undefined);
  const issue = addIssue(h!, 'ENG-477', { assigneeAgentId: OPERATOR_AGENT });
  const ctx3 = () => { const c = ctx(OPERATOR_AGENT); h!.checkouts.set(c.runId, issue.id); return c; };
  const args = { prId, repository: 'widgets', policy: 'reviewers', reason: 'zeroing fails' };
  fake.evaluations.set(prId, [revPolicy('queued')]);
  const first = data(await run('ado_pr_policy_queue_apply', args, ctx3()));
  assert.equal((await run('ado_pr_approval_post', { actionId: first.actionId, decision: 'approve' }, ctx(CEO))).error, undefined);
  const patches0 = requeues();
  fake.reviewerPutFailures = 2; // both attempts of the zeroing answer 500 without applying the vote
  let res: Awaited<ReturnType<typeof run>>;
  try { res = await run('ado_pr_policy_queue_apply', { ...args, actionId: first.actionId }, ctx3()); }
  finally { fake.reviewerPutFailures = 0; }
  assert.equal(res.error, 'refresh_failed', JSON.stringify(res));
  assert.match(String(res.content), /NOT refreshed/);
  assert.match(String(res.content), /the reviewer vote may be 0 now|nothing was requeued|Nothing was requeued/i);
  // The caller gets the structured outcome at the top level, not only the code and prose (ALRAA-2987 review 4).
  assert.equal(data(res).refresh, 'failed'); assert.equal(data(res).status, 'failed'); assert.equal(data(res).actionId, first.actionId);
  assert.deepEqual(data(res).evaluations, [], 'no earlier evaluation was requeued');
  assert.equal(requeues(), patches0, 'nothing requeued');
  assert.equal(pr.reviewers.find((r) => r.id === REVIEWER_BOT)!.vote, 10, 'the own vote is untouched');
  assert.equal((await run('ado_pr_policy_queue_apply', { ...args, actionId: first.actionId }, ctx3())).error, 'action_failed', 'a failed refresh is not replayed as applied');
});

// ALRAA-2987 review round 3: a later read or refresh in the same action must not lose or misstate the earlier effects.
/** Two queued, empty-context evaluations; approved. Returns the proposal and the operator's replay runner. */
async function approvedTwoEvaluationRefresh(key: string, branch: string) {
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD] }));
  const { prId, pr } = await readyPr(key, branch);
  assert.equal((await review(prId, REVIEWER_AGENT, 10)).error, undefined);
  const issue = addIssue(h!, `${key}-R`, { assigneeAgentId: OPERATOR_AGENT });
  const ctx3 = () => { const c = ctx(OPERATOR_AGENT); h!.checkouts.set(c.runId, issue.id); return c; };
  const args = { prId, repository: 'widgets', policy: 'reviewers', reason: 'two evaluations' };
  fake.evaluations.set(prId, [revPolicy('queued'), revPolicy('queued')]);
  const first = data(await run('ado_pr_policy_queue_apply', args, ctx3()));
  assert.equal(first.status, 'awaiting_approval', JSON.stringify(first));
  assert.equal((await run('ado_pr_approval_post', { actionId: first.actionId, decision: 'approve' }, ctx(CEO))).error, undefined);
  return { prId, pr, ctx3, args, first };
}

ok("policy 'reviewers' refresh: a read that fails after an earlier evaluation was refreshed and requeued keeps that outcome in the failed result", async () => {
  const { prId, pr, ctx3, args, first } = await approvedTwoEvaluationRefresh('ENG-484', 'alice/eng-484-readfail');
  const writes0 = reviewerWrites(prId).length; const patches0 = requeues();
  let res: Awaited<ReturnType<typeof run>>;
  // Every pull request read after this run's first requeue fails with a client error (not retried), so the second evaluation's read fails.
  fake.extra = (method, path) => (method === 'GET' && /\/pullrequests\/\d+$/.test(path) && requeues() > patches0) ? { status: 400, body: { message: 'injected read failure' } } : undefined;
  try { res = await run('ado_pr_policy_queue_apply', { ...args, actionId: first.actionId }, ctx3()); }
  finally { fake.extra = null; }
  assert.equal(res.error, 'read_failed', JSON.stringify(res));
  assert.equal(data(res).status, 'failed'); assert.equal(data(res).actionId, first.actionId);
  assert.deepEqual(data(res).evaluations.map((x: { evaluationId: string; refresh?: string }) => [x.evaluationId, x.refresh]), [['e0', 'refreshed']], JSON.stringify(data(res).evaluations));
  assert.equal(reviewerWrites(prId).length - writes0, 2, 'the zeroing and the restore for the first evaluation, and nothing for the second');
  assert.equal(requeues() - patches0, 1, 'one requeue: the first evaluation');
  assert.equal(pr.reviewers.find((r) => r.id === REVIEWER_BOT)!.vote, 10, 'the own vote is restored');
  assert.match(String(res.content), /Earlier evaluations in this action were refreshed and requeued/);
  assert.equal((await run('ado_pr_policy_queue_apply', { ...args, actionId: first.actionId }, ctx3())).error, 'action_failed', 'a failed refresh is not replayed as applied');
});

ok("policy 'reviewers' refresh: an evaluation skipped before its turn is not reported as requeued when a later refresh fails", async () => {
  const { prId, pr, ctx3, args, first } = await approvedTwoEvaluationRefresh('ENG-485', 'alice/eng-485-skipped');
  const writes0 = reviewerWrites(prId).length; const patches0 = requeues();
  // The first evaluation clears after the check and before its turn. Its turn starts with a pull request read; the counter picks that read.
  let pulls = 0;
  fake.extra = (method, path) => {
    if (method === 'GET' && /\/pullrequests\/\d+$/.test(path) && ++pulls === 3) fake.evaluations.set(prId, [{ ...revPolicy('approved'), evaluationId: 'e0' }, revPolicy('queued')] as never);
    return undefined;
  };
  fake.reviewerPutFailures = 2; // the second evaluation's zeroing fails: no vote is written
  let res: Awaited<ReturnType<typeof run>>;
  try { res = await run('ado_pr_policy_queue_apply', { ...args, actionId: first.actionId }, ctx3()); }
  finally { fake.extra = null; fake.reviewerPutFailures = 0; }
  assert.equal(res.error, 'refresh_failed', JSON.stringify(res));
  assert.equal(requeues() - patches0, 0, 'nothing was requeued');
  assert.equal(reviewerWrites(prId).length - writes0, 2, 'two zeroing attempts for the second evaluation, no restore needed: the vote reads 10 after the failed zeroing');
  assert.equal(pr.reviewers.find((r) => r.id === REVIEWER_BOT)!.vote, 10);
  assert.doesNotMatch(String(res.content), /Earlier evaluations in this action were refreshed and requeued/, 'a skipped entry is not a requeue');
  assert.match(String(res.content), /Nothing was requeued/);
  assert.ok(data(res).evaluations.every((x: { refresh?: string }) => x.refresh !== 'refreshed'), JSON.stringify(data(res).evaluations));
});

/** Approves a reviewers refresh for a 10 vote on a queued, empty-context evaluation; returns the proposal and a runner for the operator's replay. */
async function approvedReviewerRefresh(key: string, branch: string, mode: Record<string, unknown> = {}, evals: unknown[] = [revPolicy('queued')]) {
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD], ...mode }));
  const { prId, pr } = await readyPr(key, branch);
  assert.equal((await review(prId, REVIEWER_AGENT, 10)).error, undefined);
  const issue = addIssue(h!, `${key}-R`, { assigneeAgentId: OPERATOR_AGENT });
  const ctx3 = () => { const c = ctx(OPERATOR_AGENT); h!.checkouts.set(c.runId, issue.id); return c; };
  const args = { prId, repository: 'widgets', policy: 'reviewers', reason: 'approved refresh' };
  fake.evaluations.set(prId, evals as any);
  const first = data(await run('ado_pr_policy_queue_apply', args, ctx3()));
  assert.equal(first.status, 'awaiting_approval', JSON.stringify(first));
  return { prId, pr, issue, ctx3, args, first };
}

/**
 * Runs `change` at the n-th reviewer-identity read (connectionData). The reviewers replay reads it once in the recheck, once in execute and once
 * in the service guard before any write, so n=1 lands after the recheck and n=2 between the approved read and the guard.
 */
function changeAtConnectionData(n: number, change: () => void) {
  let seen = 0;
  fake.extra = (method, path) => { if (method === 'GET' && path === '/_apis/connectionData' && ++seen === n) change(); return undefined; };
}

ok("policy 'reviewers' refresh: a head change after the approved read writes nothing and requeues nothing", async () => {
  const { prId, pr, ctx3, args, first } = await approvedReviewerRefresh('ENG-478', 'alice/eng-478-head');
  assert.equal((await run('ado_pr_approval_post', { actionId: first.actionId, decision: 'approve' }, ctx(CEO))).error, undefined);
  const writes0 = reviewerWrites(prId).length; const patches0 = requeues();
  let res: Awaited<ReturnType<typeof run>>;
  try { changeAtConnectionData(1, () => { pr.lastMergeSourceCommit = { commitId: 'b'.repeat(40) }; }); res = await run('ado_pr_policy_queue_apply', { ...args, actionId: first.actionId }, ctx3()); }
  finally { fake.extra = null; }
  assert.equal(res.error, 'state_changed', JSON.stringify(res));
  assert.equal(reviewerWrites(prId).length, writes0, 'no reviewer vote written on the new head');
  assert.equal(requeues(), patches0, 'nothing requeued');
});

ok("policy 'reviewers' refresh: a positive-to-positive vote change before the service guard is skipped, with no reviewer write and no requeue", async () => {
  const { prId, pr, ctx3, args, first } = await approvedReviewerRefresh('ENG-479', 'alice/eng-479-votechange');
  assert.equal((await run('ado_pr_approval_post', { actionId: first.actionId, decision: 'approve' }, ctx(CEO))).error, undefined);
  const writes0 = reviewerWrites(prId).length; const patches0 = requeues();
  let res: Awaited<ReturnType<typeof run>>;
  try { changeAtConnectionData(2, () => { pr.reviewers.find((r) => r.id === REVIEWER_BOT)!.vote = 5; }); res = await run('ado_pr_policy_queue_apply', { ...args, actionId: first.actionId }, ctx3()); }
  finally { fake.extra = null; }
  assert.equal(res.error, 'refresh_skipped', JSON.stringify(res));
  assert.equal(data(res).refresh, 'skipped:vote_changed', JSON.stringify(res.data));
  assert.equal(data(res).status, 'failed'); assert.equal(data(res).reviewerVote, 10, 'the approved vote is reported');
  assert.equal(reviewerWrites(prId).length, writes0, 'no reviewer PUT: the approved 10 is not the vote the reviewer now has');
  assert.equal(requeues(), patches0, 'no policy PATCH');
  assert.equal(pr.reviewers.find((r) => r.id === REVIEWER_BOT)!.vote, 5, 'the reviewer vote is left as it was');
});

ok("policy 'reviewers' refresh: a head change before the service guard is skipped, with no reviewer write and no requeue", async () => {
  const { prId, pr, ctx3, args, first } = await approvedReviewerRefresh('ENG-483', 'alice/eng-483-headguard');
  assert.equal((await run('ado_pr_approval_post', { actionId: first.actionId, decision: 'approve' }, ctx(CEO))).error, undefined);
  const writes0 = reviewerWrites(prId).length; const patches0 = requeues();
  let res: Awaited<ReturnType<typeof run>>;
  // The third connectionData read is the service guard's own (after the per-evaluation re-read), so the head changes right before the guard.
  try { changeAtConnectionData(3, () => { pr.lastMergeSourceCommit = { commitId: 'c'.repeat(40) }; }); res = await run('ado_pr_policy_queue_apply', { ...args, actionId: first.actionId }, ctx3()); }
  finally { fake.extra = null; }
  assert.equal(res.error, 'refresh_skipped', JSON.stringify(res));
  assert.equal(data(res).refresh, 'skipped:head_changed', JSON.stringify(res.data));
  assert.equal(reviewerWrites(prId).length, writes0, 'no reviewer PUT on the new head');
  assert.equal(requeues(), patches0, 'no policy PATCH');
});

ok("policy 'reviewers' proposes only a queued Minimum number of reviewers evaluation without context; other states get no write", async () => {
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD] }));
  const { prId } = await readyPr('ENG-480', 'alice/eng-480-states');
  assert.equal((await review(prId, REVIEWER_AGENT, 10)).error, undefined);
  const issue = addIssue(h!, 'ENG-481', { assigneeAgentId: OPERATOR_AGENT });
  const ctx3 = () => { const c = ctx(OPERATOR_AGENT); h!.checkouts.set(c.runId, issue.id); return c; };
  const args = { prId, repository: 'widgets', policy: 'reviewers', reason: 'state check' };
  const writes0 = reviewerWrites(prId).length; const patches0 = requeues();
  const withContext = { ...revPolicy('queued'), context: { buildId: 42 } };
  for (const evals of [[revPolicy('rejected')], [revPolicy('running')], [withContext]]) {
    fake.evaluations.set(prId, evals as never);
    const r = await run('ado_pr_policy_queue_apply', args, ctx3());
    assert.equal(r.error, 'not_ready', JSON.stringify(evals));
  }
  assert.equal(reviewerWrites(prId).length, writes0, 'no reviewer PUT for a state that is not stuck');
  assert.equal(requeues(), patches0, 'no policy PATCH for a state that is not stuck');
});

ok("policy 'reviewers' refresh: the approver read and the dual-control card name the reviewer refresh, its head and vote, not a build queue or a merge", async () => {
  const { pr, issue, first } = await approvedReviewerRefresh('ENG-484', 'alice/eng-484-disclose', { mode: 'both' });
  const read = await run('ado_pr_approval_get', { actionId: first.actionId }, ctx(CEO));
  assert.equal(read.error, undefined);
  assert.match(String(read.content), /refresh the reviewers policy/);
  assert.doesNotMatch(String(read.content), /build policy queue/);
  assert.equal((data(read).queue as Record<string, unknown>).policy, 'reviewers');
  assert.equal((data(read).queue as Record<string, unknown>).reviewerVote, 10);
  assert.match(String((data(read).queue as Record<string, unknown>).operation), /zero and restore the reviewer identity's own 10 vote/);
  // Dual control: the approver's approval puts a card on the issue. The card names the same operation.
  assert.equal((await run('ado_pr_approval_post', { actionId: first.actionId, decision: 'approve' }, ctx(CEO))).error, undefined);
  const card = [...h!.interactions.values()].find((i) => i.issueId === issue.id && /Confirm:/.test(i.prompt));
  assert.ok(card, 'a confirmation card was put on the issue');
  assert.match(card!.prompt, /refresh the reviewers policy on widgets !\d+ at [0-9a-f]{7}/);
  assert.doesNotMatch(card!.prompt, /merge/i);
  assert.equal(pr.status, 'active');
});

ok('queueing a build policy is approved first, bound to the head commit, runs once, and a later attempt needs a new approval', async () => {
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD] }));
  const { prId } = await readyPr('ENG-450', 'alice/eng-450-policy');
  const issue = addIssue(h!, 'ENG-451', { assigneeAgentId: OPERATOR_AGENT });
  const ctx3 = () => { const c = ctx(OPERATOR_AGENT); h!.checkouts.set(c.runId, issue.id); return c; };
  const patches = () => fake.calls.filter((c) => c.method === 'PATCH' && /policy\/evaluations\//.test(c.path)).length;
  const args = { prId, repository: 'widgets', reason: 'manual-queue-only policy never started' };
  // No Build policy: refused.
  fake.evaluations.set(prId, [{ status: 'approved', configuration: { isBlocking: true, isEnabled: true, type: { displayName: 'Minimum number of reviewers' } } }]);
  assert.equal((await run('ado_pr_policy_queue_apply', args, ctx3())).error, 'not_ready');
  fake.evaluations.set(prId, [{ status: 'queued', configuration: { isBlocking: true, isEnabled: true, type: { displayName: 'Build' } } }]);
  const before = patches();
  const first = data(await run('ado_pr_policy_queue_apply', args, ctx3()));
  assert.equal(first.status, 'awaiting_approval', JSON.stringify(first));
  assert.equal(patches(), before, 'nothing queued by proposing');
  assert.equal(data(await run('ado_pr_policy_queue_apply', args, ctx3())).actionId, first.actionId, 'pending attempt reused');
  assert.equal((await run('ado_pr_approval_post', { actionId: first.actionId, decision: 'approve' }, ctx(OPERATOR_AGENT))).error, 'role_denied');
  assert.equal((await run('ado_pr_approval_post', { actionId: first.actionId, decision: 'approve' }, ctx(CEO))).error, undefined);
  assert.equal(await settleApprovedActions(svc, run), 1);
  assert.equal(patches(), before + 1);
  assert.equal(await settleApprovedActions(svc, run), 0);
  assert.equal(patches(), before + 1, 'applied once');
  // Replay queues nothing; a fresh proposal is a new attempt with its own approval.
  assert.equal(data(await run('ado_pr_policy_queue_apply', { ...args, actionId: first.actionId }, ctx3())).status, 'applied');
  assert.equal(patches(), before + 1);
  const second = data(await run('ado_pr_policy_queue_apply', args, ctx3()));
  assert.notEqual(second.actionId, first.actionId);
  assert.equal(second.status, 'awaiting_approval');
  assert.equal(patches(), before + 1);
});

// ALRAA-2987 (review round 2): manual checks are read only, every pending evaluation is read again before its turn, and a requeue failure after a
// confirmed restore keeps the record of what was done.
const pair = (prId: number, secondStatus: string) => [{ evaluationId: `ev-${prId}-a`, ...revPolicy('queued') }, { evaluationId: `ev-${prId}-b`, ...revPolicy(secondStatus) }];
const votesOf = (writes: Array<{ body?: unknown }>) => writes.map((c) => (c.body as { vote: number }).vote);

ok("policy 'reviewers' proposal and re-check write nothing, even when the automatic heal of the same policy is due", async () => {
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD] }));
  const { prId, pr } = await readyPr('ENG-494', 'alice/eng-494-readonly');
  assert.equal((await review(prId, REVIEWER_AGENT, 10)).error, undefined);
  const issue = addIssue(h!, 'ENG-495', { assigneeAgentId: OPERATOR_AGENT });
  const ctx3 = () => { const c = ctx(OPERATOR_AGENT); h!.checkouts.set(c.runId, issue.id); return c; };
  const args = { prId, repository: 'widgets', policy: 'reviewers', reason: 'read only' };
  fake.evaluations.set(prId, [{ evaluationId: `ev-${prId}-m`, ...revPolicy('queued') }] as any);
  // The automatic path's clock starts with a look 9 minutes before the manual proposal.
  const cfgNow = await svc.cfg(COMPANY); const project = cfgNow.projects[0]!;
  await svc.syncPr(COMPANY, cfgNow, project, 'widgets', prId, 'test');
  h!.now.t += 9 * 60_000;
  const writes0 = reviewerWrites(prId).length; const patches0 = requeues();
  const first = data(await run('ado_pr_policy_queue_apply', args, ctx3()));
  assert.equal(first.status, 'awaiting_approval', JSON.stringify(first));
  assert.equal(reviewerWrites(prId).length, writes0, 'proposing wrote no reviewer vote');
  assert.equal(requeues(), patches0, 'proposing requeued nothing');
  assert.equal((await run('ado_pr_approval_post', { actionId: first.actionId, decision: 'approve' }, ctx(CEO))).error, undefined);
  pr.reviewers.find((r) => r.id === REVIEWER_BOT)!.vote = 5; // refused: the vote moved after approval
  const replay = await run('ado_pr_policy_queue_apply', { ...args, actionId: first.actionId }, ctx3());
  assert.equal(replay.error, 'state_changed', JSON.stringify(replay));
  assert.equal(reviewerWrites(prId).length, writes0, 'the refusal wrote no reviewer vote');
  assert.equal(requeues(), patches0, 'the refusal requeued nothing');
  // The automatic path is not switched off by this: on its own look it is still due and refreshes the vote it found.
  await svc.syncPr(COMPANY, cfgNow, project, 'widgets', prId, 'test');
  assert.deepEqual(votesOf(reviewerWrites(prId).slice(writes0)), [0, 5], 'only the automatic path writes, on its own look');
});

ok("policy 'reviewers' refresh: a second evaluation that clears during the first cycle is not refreshed or requeued", async () => {
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD] }));
  const { prId, pr } = await readyPr('ENG-496', 'alice/eng-496-clears');
  assert.equal((await review(prId, REVIEWER_AGENT, 10)).error, undefined);
  const issue = addIssue(h!, 'ENG-497', { assigneeAgentId: OPERATOR_AGENT });
  const ctx3 = () => { const c = ctx(OPERATOR_AGENT); h!.checkouts.set(c.runId, issue.id); return c; };
  const args = { prId, repository: 'widgets', policy: 'reviewers', reason: 'two stuck evaluations' };
  fake.evaluations.set(prId, pair(prId, 'queued') as any);
  const first = data(await run('ado_pr_policy_queue_apply', args, ctx3()));
  assert.equal(first.status, 'awaiting_approval', JSON.stringify(first));
  assert.equal((await run('ado_pr_approval_post', { actionId: first.actionId, decision: 'approve' }, ctx(CEO))).error, undefined);
  const writes0 = reviewerWrites(prId).length; const patches0 = requeues();
  // While the first cycle waits its 2 seconds, Azure DevOps clears the second evaluation.
  const prevSleep = h!.host.clientDeps?.sleep;
  h!.host.clientDeps = { ...h!.host.clientDeps, sleep: async () => { fake.evaluations.set(prId, pair(prId, 'approved') as any); } };
  let res: Awaited<ReturnType<typeof run>>;
  try { res = await run('ado_pr_policy_queue_apply', { ...args, actionId: first.actionId }, ctx3()); }
  finally { h!.host.clientDeps = { ...h!.host.clientDeps, sleep: prevSleep }; }
  assert.equal(res.error, undefined, JSON.stringify(res));
  assert.equal(data(res).refresh, 'refreshed');
  assert.deepEqual(data(res).evaluations.map((e: any) => [e.evaluationId, e.refresh]), [[`ev-${prId}-a`, 'refreshed'], [`ev-${prId}-b`, 'skipped:no_longer_stuck']]);
  assert.deepEqual(votesOf(reviewerWrites(prId).slice(writes0)), [0, 10], 'one cycle only');
  assert.equal(requeues(), patches0 + 1, 'only the first evaluation was requeued');
  assert.equal(fake.calls.filter((c) => c.method === 'PATCH' && c.path.includes(`ev-${prId}-b`)).length, 0, 'the cleared evaluation was not requeued');
  assert.equal(pr.reviewers.find((r) => r.id === REVIEWER_BOT)!.vote, 10);
});

ok("policy 'reviewers' refresh: a requeue that fails after the vote was restored keeps the earlier effects and is recorded as failed", async () => {
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD] }));
  const { prId, pr } = await readyPr('ENG-498', 'alice/eng-498-requeue');
  assert.equal((await review(prId, REVIEWER_AGENT, 10)).error, undefined);
  const issue = addIssue(h!, 'ENG-499', { assigneeAgentId: OPERATOR_AGENT });
  const ctx3 = () => { const c = ctx(OPERATOR_AGENT); h!.checkouts.set(c.runId, issue.id); return c; };
  const args = { prId, repository: 'widgets', policy: 'reviewers', reason: 'requeue fails' };
  fake.evaluations.set(prId, pair(prId, 'queued') as any);
  const first = data(await run('ado_pr_policy_queue_apply', args, ctx3()));
  assert.equal((await run('ado_pr_approval_post', { actionId: first.actionId, decision: 'approve' }, ctx(CEO))).error, undefined);
  const writes0 = reviewerWrites(prId).length; const patches0 = requeues();
  fake.fail(new RegExp(`^PATCH .*policy/evaluations/ev-${prId}-b`), 400, 1);
  const res = await run('ado_pr_policy_queue_apply', { ...args, actionId: first.actionId }, ctx3());
  assert.equal(res.error, 'requeue_failed', JSON.stringify(res));
  assert.equal(data(res).status, 'failed');
  assert.equal(data(res).refresh, 'refreshed', 'the confirmed refresh is kept');
  assert.deepEqual(data(res).evaluations.map((e: any) => [e.evaluationId, e.refresh, e.requeue ?? null]), [[`ev-${prId}-a`, 'refreshed', null], [`ev-${prId}-b`, 'refreshed', 'failed']]);
  assert.deepEqual(votesOf(reviewerWrites(prId).slice(writes0)), [0, 10, 0, 10], 'both cycles were confirmed and restored');
  assert.equal(pr.reviewers.find((r) => r.id === REVIEWER_BOT)!.vote, 10, 'the vote is not left at 0');
  assert.equal(requeues() - patches0, 2, 'one requeue succeeded, one failed');
});

ok("policy 'reviewers' refresh: a head change between the approved read and the first evaluation's turn stops the action as state_changed, nothing written", async () => {
  const { prId, pr, ctx3, args, first } = await approvedReviewerRefresh('ENG-500', 'alice/eng-500-turn');
  assert.equal((await run('ado_pr_approval_post', { actionId: first.actionId, decision: 'approve' }, ctx(CEO))).error, undefined);
  const writes0 = reviewerWrites(prId).length; const patches0 = requeues();
  let res: Awaited<ReturnType<typeof run>>;
  // The second connectionData read is the execute-time snapshot; the change lands after it, so the re-read before the first turn sees it.
  try { changeAtConnectionData(2, () => { pr.lastMergeSourceCommit = { commitId: 'd'.repeat(40) }; }); res = await run('ado_pr_policy_queue_apply', { ...args, actionId: first.actionId }, ctx3()); }
  finally { fake.extra = null; }
  assert.equal(res.error, 'state_changed', JSON.stringify(res));
  assert.equal(data(res).status, 'failed');
  assert.equal(reviewerWrites(prId).length, writes0, 'no reviewer vote written');
  assert.equal(requeues(), patches0, 'nothing requeued');
});

// ALRAA-3019: policy 'reviewers' also acts on a queued evaluation that shows the current head as evaluatedSourceCommit. The reviewer identity must not be the last pusher.
const headPolicy = (commit: string) => ({ ...revPolicy('queued'), context: { evaluatedSourceCommit: commit } });
ok("policy 'reviewers' on a queued evaluation that shows the current head: proposes, then zeroes, restores and requeues after approval, as the empty-context case does", async () => {
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD] }));
  const { prId } = await readyPr('ENG-480', 'alice/eng-480-head');
  assert.equal((await review(prId, REVIEWER_AGENT, 10)).error, undefined);
  fake.lastPusherId = 'author-bot';
  const issue = addIssue(h!, 'ENG-481', { assigneeAgentId: OPERATOR_AGENT });
  const ctx3 = () => { const c = ctx(OPERATOR_AGENT); h!.checkouts.set(c.runId, issue.id); return c; };
  const args = { prId, repository: 'widgets', policy: 'reviewers', reason: 'head shape refresh' };
  fake.evaluations.set(prId, [headPolicy('a'.repeat(40))]);
  const putsBefore = reviewerWrites(prId).length; const patchesBefore = requeues();
  const first = data(await run('ado_pr_policy_queue_apply', args, ctx3()));
  assert.equal(first.status, 'awaiting_approval', JSON.stringify(first));
  assert.equal(reviewerWrites(prId).length, putsBefore, 'nothing written by proposing');
  assert.equal((await run('ado_pr_approval_post', { actionId: first.actionId, decision: 'approve' }, ctx(CEO))).error, undefined);
  assert.equal(await settleApprovedActions(svc, run), 1);
  assert.deepEqual(reviewerWrites(prId).slice(putsBefore).map((c) => (c.body as { vote: number }).vote), [0, 10], 'the own vote: zero, then restore to 10');
  assert.equal(fake.prs.get(prId)!.reviewers.find((r) => r.id === REVIEWER_BOT)!.vote, 10);
  assert.equal(requeues(), patchesBefore + 1, 'the reviewers evaluation was requeued once');
  fake.lastPusherId = null;
});

ok("policy 'reviewers' on the head shape: the reviewer identity is the last pusher, so the action is not_ready and writes nothing", async () => {
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD] }));
  const { prId } = await readyPr('ENG-482', 'alice/eng-482-lastpusher');
  assert.equal((await review(prId, REVIEWER_AGENT, 10)).error, undefined);
  const issue = addIssue(h!, 'ENG-483', { assigneeAgentId: OPERATOR_AGENT });
  const ctx3 = () => { const c = ctx(OPERATOR_AGENT); h!.checkouts.set(c.runId, issue.id); return c; };
  const args = { prId, repository: 'widgets', policy: 'reviewers', reason: 'bot pushed last' };
  fake.evaluations.set(prId, [headPolicy('a'.repeat(40))]);
  fake.lastPusherId = REVIEWER_BOT;
  const putsBefore = reviewerWrites(prId).length; const patchesBefore = requeues();
  const res = await run('ado_pr_policy_queue_apply', args, ctx3());
  assert.equal(res.error, 'not_ready', JSON.stringify(res));
  assert.match(String(res.content), /last pusher/);
  assert.equal(reviewerWrites(prId).length, putsBefore, 'no vote written');
  assert.equal(requeues(), patchesBefore, 'nothing requeued');
  fake.lastPusherId = null;
});

ok("policy 'reviewers' on the head shape: when the last pusher cannot be read the action is not_ready and writes nothing", async () => {
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD] }));
  const { prId } = await readyPr('ENG-484', 'alice/eng-484-pushes-fail');
  assert.equal((await review(prId, REVIEWER_AGENT, 10)).error, undefined);
  const issue = addIssue(h!, 'ENG-485', { assigneeAgentId: OPERATOR_AGENT });
  const ctx3 = () => { const c = ctx(OPERATOR_AGENT); h!.checkouts.set(c.runId, issue.id); return c; };
  const args = { prId, repository: 'widgets', policy: 'reviewers', reason: 'pushes unreadable' };
  fake.evaluations.set(prId, [headPolicy('a'.repeat(40))]);
  fake.lastPusherId = 'author-bot';
  fake.fail(/GET .*\/pushes$/, 500, 20);
  const putsBefore = reviewerWrites(prId).length;
  try {
    const res = await run('ado_pr_policy_queue_apply', args, ctx3());
    assert.equal(res.error, 'not_ready', JSON.stringify(res));
  } finally { fake.failures.length = 0; fake.lastPusherId = null; }
  assert.equal(reviewerWrites(prId).length, putsBefore, 'no vote written');
});

ok("policy 'reviewers' on a queued evaluation whose context names a stale commit: nothing is stuck", async () => {
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD] }));
  const { prId } = await readyPr('ENG-486', 'alice/eng-486-stale');
  assert.equal((await review(prId, REVIEWER_AGENT, 10)).error, undefined);
  const issue = addIssue(h!, 'ENG-487', { assigneeAgentId: OPERATOR_AGENT });
  const ctx3 = () => { const c = ctx(OPERATOR_AGENT); h!.checkouts.set(c.runId, issue.id); return c; };
  fake.evaluations.set(prId, [headPolicy('b'.repeat(40))]);
  fake.lastPusherId = 'author-bot';
  const res = await run('ado_pr_policy_queue_apply', { prId, repository: 'widgets', policy: 'reviewers', reason: 'stale' }, ctx3());
  assert.equal(res.error, 'not_ready', JSON.stringify(res));
  assert.match(String(res.content), /nothing is stuck/);
  fake.lastPusherId = null;
});

// ALRAA-3019 review: the pusher must be shown by a push that set the exact source ref to this head; the context shape is compared again at execution.
const headPair = (prId: number) => [{ evaluationId: `ev-${prId}-a`, ...headPolicy('a'.repeat(40)) }, { evaluationId: `ev-${prId}-b`, ...headPolicy('a'.repeat(40)) }];

ok("policy 'reviewers' on the head shape: a push evidence that is not the exact source ref at this head (newer commit, or no ref update) is not_ready and writes nothing", async () => {
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD] }));
  const { prId } = await readyPr('ENG-488', 'alice/eng-488-evidence');
  assert.equal((await review(prId, REVIEWER_AGENT, 10)).error, undefined);
  const issue = addIssue(h!, 'ENG-489', { assigneeAgentId: OPERATOR_AGENT });
  const ctx3 = () => { const c = ctx(OPERATOR_AGENT); h!.checkouts.set(c.runId, issue.id); return c; };
  const args = { prId, repository: 'widgets', policy: 'reviewers', reason: 'evidence' };
  fake.evaluations.set(prId, [headPolicy('a'.repeat(40))]);
  fake.lastPusherId = 'author-bot';
  const putsBefore = reviewerWrites(prId).length; const patchesBefore = requeues();
  const cases: Array<[string, () => void]> = [
    ['the newest push moved the ref to a newer commit', () => { fake.lastPushHead = 'c'.repeat(40); }],
    ['the newest push reports no ref update', () => { fake.lastPushRefUpdates = []; }],
  ];
  try {
    for (const [label, setup] of cases) {
      fake.lastPushHead = null; fake.lastPushRefUpdates = null; setup();
      const res = await run('ado_pr_policy_queue_apply', args, ctx3());
      assert.equal(res.error, 'not_ready', `${label}: ${JSON.stringify(res)}`);
    }
  } finally { fake.lastPusherId = null; fake.lastPushHead = null; fake.lastPushRefUpdates = null; }
  assert.equal(reviewerWrites(prId).length, putsBefore, 'no vote written');
  assert.equal(requeues(), patchesBefore, 'nothing requeued');
});

ok("policy 'reviewers' on the head shape of a fork pull request: not_ready, the target repository's pushes are not used, nothing written", async () => {
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD] }));
  const { prId } = await readyPr('ENG-490', 'alice/eng-490-fork');
  assert.equal((await review(prId, REVIEWER_AGENT, 10)).error, undefined);
  fake.prs.get(prId)!.forkSource = { repository: { id: 'fork-repo', name: 'fork' } };
  const issue = addIssue(h!, 'ENG-491', { assigneeAgentId: OPERATOR_AGENT });
  const ctx3 = () => { const c = ctx(OPERATOR_AGENT); h!.checkouts.set(c.runId, issue.id); return c; };
  fake.evaluations.set(prId, [headPolicy('a'.repeat(40))]);
  fake.lastPusherId = 'author-bot';
  const putsBefore = reviewerWrites(prId).length;
  try {
    const res = await run('ado_pr_policy_queue_apply', { prId, repository: 'widgets', policy: 'reviewers', reason: 'fork' }, ctx3());
    assert.equal(res.error, 'not_ready', JSON.stringify(res));
  } finally { fake.lastPusherId = null; }
  assert.equal(reviewerWrites(prId).length, putsBefore, 'no vote written');
});

ok("policy 'reviewers' refresh: an approved empty context that becomes the head shape during execution stops as state_changed, nothing written", async () => {
  const { prId, ctx3, args, first } = await approvedReviewerRefresh('ENG-510', 'alice/eng-510-shape');
  assert.equal((await run('ado_pr_approval_post', { actionId: first.actionId, decision: 'approve' }, ctx(CEO))).error, undefined);
  const writes0 = reviewerWrites(prId).length; const patches0 = requeues();
  let res: Awaited<ReturnType<typeof run>>;
  // The second connectionData read is the execute-time snapshot; the context changes after it, so the re-read before the first turn sees the head shape.
  try { changeAtConnectionData(2, () => { for (const e of fake.evaluations.get(prId)!) e.context = { evaluatedSourceCommit: 'a'.repeat(40) }; }); res = await run('ado_pr_policy_queue_apply', { ...args, actionId: first.actionId }, ctx3()); }
  finally { fake.extra = null; }
  assert.equal(res.error, 'state_changed', JSON.stringify(res));
  assert.equal(data(res).refresh, 'skipped:state_changed');
  assert.equal(reviewerWrites(prId).length, writes0, 'no reviewer vote written');
  assert.equal(requeues(), patches0, 'nothing requeued');
});

ok("policy 'reviewers' refresh: an approved head shape that becomes an empty context during execution stops as state_changed, nothing written", async () => {
  fake.lastPusherId = 'author-bot';
  let prId = 0; let res: Awaited<ReturnType<typeof run>> | undefined;
  try {
    const got = await approvedReviewerRefresh('ENG-512', 'alice/eng-512-shape-back', {}, [headPolicy('a'.repeat(40))]);
    prId = got.prId;
    assert.equal((await run('ado_pr_approval_post', { actionId: got.first.actionId, decision: 'approve' }, ctx(CEO))).error, undefined);
    const writes0 = reviewerWrites(prId).length; const patches0 = requeues();
    try { changeAtConnectionData(2, () => { for (const e of fake.evaluations.get(prId)!) delete e.context; }); res = await run('ado_pr_policy_queue_apply', { ...got.args, actionId: got.first.actionId }, got.ctx3()); }
    finally { fake.extra = null; }
    assert.equal(res!.error, 'state_changed', JSON.stringify(res));
    assert.equal(reviewerWrites(prId).length, writes0, 'no reviewer vote written');
    assert.equal(requeues(), patches0, 'nothing requeued');
  } finally { fake.lastPusherId = null; }
});

ok("policy 'reviewers' refresh: the head evaluations' pusher is read again before each turn; a reviewer push during the first turn stops the second as not_ready", async () => {
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD] }));
  const { prId } = await readyPr('ENG-514', 'alice/eng-514-final');
  assert.equal((await review(prId, REVIEWER_AGENT, 10)).error, undefined);
  const issue = addIssue(h!, 'ENG-515', { assigneeAgentId: OPERATOR_AGENT });
  const ctx3 = () => { const c = ctx(OPERATOR_AGENT); h!.checkouts.set(c.runId, issue.id); return c; };
  const args = { prId, repository: 'widgets', policy: 'reviewers', reason: 'two head evaluations' };
  fake.evaluations.set(prId, headPair(prId) as any);
  fake.lastPusherId = 'author-bot';
  const first = data(await run('ado_pr_policy_queue_apply', args, ctx3()));
  assert.equal(first.status, 'awaiting_approval', JSON.stringify(first));
  assert.equal((await run('ado_pr_approval_post', { actionId: first.actionId, decision: 'approve' }, ctx(CEO))).error, undefined);
  const writes0 = reviewerWrites(prId).length; const patches0 = requeues();
  // While the first evaluation's cycle waits, the newest push becomes the reviewer identity's: the second evaluation's own final read must see it.
  const prevSleep = h!.host.clientDeps?.sleep;
  h!.host.clientDeps = { ...h!.host.clientDeps, sleep: async () => { fake.lastPusherId = REVIEWER_BOT; } };
  let res: Awaited<ReturnType<typeof run>>;
  try { res = await run('ado_pr_policy_queue_apply', { ...args, actionId: first.actionId }, ctx3()); }
  finally { h!.host.clientDeps = { ...h!.host.clientDeps, sleep: prevSleep }; fake.lastPusherId = null; }
  assert.equal(res.error, 'not_ready', JSON.stringify(res));
  assert.equal(data(res).refresh, 'skipped:not_ready');
  assert.match(String(res.content), /last pusher/);
  assert.deepEqual(data(res).evaluations.map((e: any) => [e.evaluationId, e.refresh]), [[`ev-${prId}-a`, 'refreshed']], 'the first evaluation was refreshed; the second was not');
  assert.deepEqual(votesOf(reviewerWrites(prId).slice(writes0)), [0, 10], 'one cycle only');
  assert.equal(requeues(), patches0 + 1, 'only the first evaluation was requeued');
  assert.equal(fake.calls.filter((c) => c.method === 'PATCH' && c.path.includes(`ev-${prId}-b`)).length, 0, 'the second evaluation was not requeued');
});
