import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { settleAutoComplete } from '../src/autocomplete/engine.ts';
import { WITHDRAWN_TARGET_CONTROL, BOARD_ACCEPTED_INTERVAL } from '../src/autocomplete/target-control.ts';
import { parseConfig, type Config } from '../src/config.ts';
import { NS } from '../src/namespace.ts';
import { Service } from '../src/service.ts';
import { makeToolRunner } from '../src/tools/index.ts';
import { FakeAdo, type FakePr } from './fake-ado.ts';
import { addIssue, AUTHOR_AGENT, baseConfig, COMPANY, makeHarness, OPERATOR_AGENT, REVIEWER_AGENT, type Harness } from './test-host.ts';

const SECURITY = 'a0000000-0000-4000-8000-000000000004';
const OTHER_REVIEWER = 'a0000000-0000-4000-8000-000000000005';
const OTHER_PROJECT = { id: '22222222-2222-4222-8222-222222222222', name: 'Platform' };
const H0 = 'a'.repeat(40);
const H1 = 'b'.repeat(40);
const ARM = 'ado_pr_autocomplete_arm_apply';
const COMPLETE = 'ado_pr_complete_apply';

let fake: FakeAdo;
let h: Harness;
let svc: Service;
let run: ReturnType<typeof makeToolRunner>;
let prId = 4000;

const settings = (light = true, auto = true): Config => parseConfig(baseConfig(fake, {
  projects: [fake.project, OTHER_PROJECT].map(({ id, name }) => ({ projectId: id, name })),
  roles: { authorAgentIds: [AUTHOR_AGENT], reviewerAgentIds: [REVIEWER_AGENT, SECURITY, OTHER_REVIEWER], operatorAgentIds: [OPERATOR_AGENT] },
  approval: {
    mode: 'board', verdictFunctions: { techlead: [REVIEWER_AGENT], security: [SECURITY] },
    stagingLightGate: { enabled: light, sensitiveGlobs: ['auth/**', '**/secrets/*.ts'] },
  },
  platformAdmin: { autoComplete: { enabled: auto, proposerAgentIds: [AUTHOR_AGENT], requiredVerdictFunctions: ['security'] } },
}));
const edit = (path: string) => ({ changeType: 'edit', item: { path } });
const sensitive = edit('/AUTH/sign-in.ts');
const tool = (name: string, args: Record<string, unknown>, agentId = AUTHOR_AGENT) => run(name, args, { agentId, companyId: COMPANY, runId: randomUUID() });
const patches = () => fake.calls.filter((c) => c.method === 'PATCH' && /\/pullrequests\/\d+$/.test(c.path) && (c.body as { status?: string })?.status === 'completed');
const tick = (id: number) => { h.now.t += 1000; return settleAutoComplete(svc, h.host, COMPANY, id); };
const state = async (id: number) => (await h.pg.query<{ state: string; reason_code: string | null; evaluation: any }>(
  `SELECT state,reason_code,evaluation FROM ${NS}.autocomplete_request WHERE pr_id=$1 ORDER BY armed_at DESC LIMIT 1`, [id]))[0]!;

test.before(async () => {
  fake = new FakeAdo();
  fake.org = 'alroze';
  fake.project.name = 'alroze-technologies';
  fake.repos = [{ id: 'rk', name: 'KippiOwl' }, { id: 'rw', name: 'widgets' }];
  await fake.start();
  const harness = await makeHarness(fake);
  assert.ok(harness, 'staging light gate integration tests require Postgres');
  h = harness;
  svc = new Service(h.host);
  run = makeToolRunner(svc, async () => 'Agent');
});
test.after(async () => { await h?.stop(); await fake?.stop(); });
test.beforeEach(() => {
  if (!h) return;
  h.configs.set(COMPANY, settings());
  fake.calls.length = 0;
  fake.extra = null;
  fake.onCompletePatch = null;
  fake.failures.length = 0;
  svc.targetControl = BOARD_ACCEPTED_INTERVAL;
});

function build(pr: FakePr, status = 'approved') {
  fake.evaluations.set(pr.pullRequestId, [{ status, configuration: { isEnabled: true, isBlocking: true, type: { displayName: 'Build' } } }]);
}
function greenReview(pr: FakePr) {
  pr.statuses = [{ id: 1, state: 'succeeded', description: 'checked', context: { name: 'review', genre: 'paperclip' }, iterationId: pr.iterations }];
}

async function fixture(over: Partial<FakePr> = {}, armer = AUTHOR_AGENT) {
  const pr = fake.addPr({ pullRequestId: ++prId, repository: { id: 'rk', name: 'KippiOwl', project: fake.project }, ...over });
  pr.sourceRefName = `refs/heads/author/alraa-${prId}-light`;
  const issue = addIssue(h, `ALRAA-${prId}`, { status: 'in_progress', assigneeAgentId: AUTHOR_AGENT });
  const args = { repository: pr.repository.name, project: pr.repository.project.name, prId, issueId: issue.id };
  const linked = await tool('ado_link_create', { ...args, kind: 'pull_request', externalId: prId, author: true });
  assert.equal(linked.error, undefined, linked.content);
  issue.assigneeAgentId = armer;
  build(pr);
  greenReview(pr);
  const verdict = (agent = REVIEWER_AGENT, vote = 10) => tool('ado_pr_review_post', { ...args, iteration: pr.iterations, vote, summary: 'checked' }, agent);
  const arm = (route = ARM) => tool(route, args, armer);
  const approval = async () => {
    const result = await tool('ado_pr_approval_get', args, armer);
    assert.equal(result.error, undefined, result.content);
    return result.data as { ready: boolean; requiredFunctions: string[]; classification?: { state: string; reasons: string[]; matchedGlobs: string[] } };
  };
  return { pr, args, verdict, arm, approval };
}

test('ordinary exact-head TechLead completes through the shared cardless route', async () => {
  const f = await fixture();
  assert.equal((await f.verdict()).error, undefined);
  const beforeCards = h.interactions.size;
  const beforeIssues = h.issues.size;
  const receipt = await f.arm(COMPLETE);
  assert.equal(receipt.error, undefined, receipt.content);
  assert.match(receipt.content ?? '', /armed/);
  assert.equal((receipt.data as { state: string }).state, 'armed');
  assert.deepEqual((await f.approval()).requiredFunctions, ['techlead']);
  assert.equal(patches().length, 0);
  await tick(f.args.prId);
  assert.equal(h.interactions.size, beforeCards);
  assert.equal(h.issues.size, beforeIssues);
  assert.equal((await h.pg.query(`SELECT id FROM ${NS}.action WHERE args_redacted->>'prId' = $1`, [String(f.args.prId)])).length, 0);
  assert.equal((await state(f.args.prId)).state, 'applied');
  assert.equal(patches().length, 1);
  const body = patches()[0]!.body as { lastMergeSourceCommit: { commitId: string }; completionOptions: { bypassPolicy: boolean } };
  assert.equal(body.lastMergeSourceCommit.commitId, H0);
  assert.equal(body.completionOptions.bypassPolicy, false);
  assert.deepEqual((await state(f.args.prId)).evaluation.requiredFunctions, ['techlead']);
});

test('cardless completion accepts the repository name when configuration lists its ID', async () => {
  const f = await fixture();
  const cfg = settings();
  cfg.projects[0]!.repositories = [f.pr.repository.id];
  h.configs.set(COMPANY, cfg);
  assert.equal((await f.arm(COMPLETE)).error, undefined);
  assert.equal(patches().length, 0);
});

test('ordinary changes still wait for a TechLead verdict', async () => {
  const f = await fixture();
  assert.equal((await f.arm()).error, undefined);
  await tick(f.args.prId);
  assert.equal((await state(f.args.prId)).reason_code, 'verdict_missing');
  assert.equal(patches().length, 0);
});

test('second-page sensitive path, unknown type and folder entries are classified', async () => {
  const f = await fixture({ changes: [...Array.from({ length: 100 }, (_, i) => edit(`/docs/${i}.md`)), { changeType: 'unknown', item: { path: '/auth/folder', isFolder: true } }] });
  assert.equal((await f.verdict()).error, undefined);
  const facts = await f.approval();
  assert.deepEqual(facts.requiredFunctions, ['techlead', 'security']);
  assert.deepEqual(facts.classification?.matchedGlobs, ['auth/**']);
  assert.equal(facts.ready, false);
  assert.equal((await f.arm()).error, undefined);
  await tick(f.args.prId);
  assert.equal((await state(f.args.prId)).reason_code, 'verdict_missing');
  assert.equal(patches().length, 0);
  assert.ok(fake.calls.some((c) => c.path.endsWith('/changes') && c.query.get('$skip') === '100'));
  assert.equal((await f.verdict(SECURITY)).error, undefined);
  await tick(f.args.prId);
  assert.equal((await state(f.args.prId)).state, 'applied');
});

for (const [from, to] of [['/auth/old.ts', '/docs/new.ts'], ['/docs/old.ts', '/auth/new.ts']] as const) {
  test(`rename ${from} to ${to} requires Security`, async () => {
    const f = await fixture({ changes: [{ changeType: 'rename', item: { path: to }, originalPath: from }] });
    assert.deepEqual((await f.approval()).requiredFunctions, ['techlead', 'security']);
  });
}

const evidenceCases: Array<{
  name: string; reason: string; setup: (pr: FakePr) => void;
}> = [
  { name: 'unreadable HTTP changes', reason: 'changes_unreadable', setup: () => fake.fail(/GET .*\/changes$/, 500, 100) },
  { name: 'truncated changes response', reason: 'page_invalid', setup: () => { fake.extra = (_m, p) => p.endsWith('/changes') ? { status: 200, body: { changeEntries: [edit('/docs/a')], truncated: true } } : undefined; } },
  { name: 'incomplete second page', reason: 'changes_unreadable', setup: (pr) => {
    pr.changes = Array.from({ length: 101 }, (_, i) => edit(`/docs/${i}.md`));
    fake.extra = (_m, p, q) => p.endsWith('/changes') && q.get('$skip') === '100' ? { status: 403 } : undefined;
  } },
  { name: 'pagination jumps over an entry', reason: 'page_invalid', setup: () => {
    fake.extra = (_m, p) => p.endsWith('/changes') ? { status: 200, body: { changeEntries: [edit('/docs/a')], nextSkip: 2 } } : undefined;
  } },
  { name: 'changed-file entry cap', reason: 'entry_cap', setup: (pr) => { pr.changes = Array.from({ length: 1500 }, (_, i) => edit(`/docs/${i}.md`)); } },
  { name: 'missing changed-file path', reason: 'path_invalid', setup: (pr) => { pr.changes = [{ changeType: 'edit', item: {} }]; } },
  { name: 'rename missing its original path', reason: 'path_invalid', setup: (pr) => { pr.changes = [{ changeType: 'edit, rename', item: { path: '/docs/name' } }]; } },
  { name: 'iteration/head mismatch', reason: 'iteration_mismatch', setup: (pr) => { pr.iterationHeads = [H1]; } },
];

for (const { name, reason, setup } of evidenceCases) {
  test(`${name} requires Security and leaves an armed request unsent`, async () => {
    const f = await fixture();
    assert.equal((await f.verdict()).error, undefined);
    setup(f.pr);
    const facts = await f.approval();
    assert.deepEqual(facts.requiredFunctions, ['techlead', 'security']);
    assert.deepEqual(facts.classification?.reasons, [reason]);
    const armed = await f.arm();
    assert.equal(armed.error, undefined, armed.content);
    await tick(f.args.prId);
    const request = await state(f.args.prId);
    assert.equal(request.state, 'armed');
    assert.equal(request.reason_code, 'evidence_unavailable');
    assert.equal(patches().length, 0);
  });
}

test('head moving during the evidence read requires Security for that observation', async () => {
  const f = await fixture();
  fake.extra = (_m, p) => {
    if (p.endsWith('/changes')) {
      f.pr.lastMergeSourceCommit = { commitId: H1 };
      f.pr.iterations++;
    }
    return undefined;
  };
  const facts = await f.approval();
  assert.deepEqual(facts.requiredFunctions, ['techlead', 'security']);
  assert.deepEqual(facts.classification?.reasons, ['head_changed']);
});

test('a Security verdict covers unreadable evidence when all other gates hold', async () => {
  const f = await fixture();
  assert.equal((await f.verdict()).error, undefined);
  assert.equal((await f.verdict(SECURITY)).error, undefined);
  fake.fail(/GET .*\/changes$/, 403, 20);
  assert.equal((await f.arm()).error, undefined);
  await tick(f.args.prId);
  assert.equal((await state(f.args.prId)).state, 'applied');
  assert.equal(patches().length, 1);
});

test('a new sensitive head retires the request and the old TechLead verdict does not count', async () => {
  const f = await fixture();
  assert.equal((await f.verdict()).error, undefined);
  assert.equal((await f.arm()).error, undefined);
  let reads = 0;
  fake.extra = (_m, p) => {
    if (p.endsWith('/changes') && ++reads === 3) {
      f.pr.lastMergeSourceCommit = { commitId: H1 };
      f.pr.iterations++;
      f.pr.changes = [sensitive];
      greenReview(f.pr);
    }
    return undefined;
  };
  await tick(f.args.prId);
  assert.equal((await state(f.args.prId)).reason_code, 'head_changed');
  assert.equal(patches().length, 0);
  fake.extra = null;
  assert.deepEqual((await f.approval()).requiredFunctions, ['techlead', 'security']);
  greenReview(f.pr);
  assert.equal((await f.arm()).error, undefined);
  await tick(f.args.prId);
  assert.equal((await state(f.args.prId)).reason_code, 'verdict_missing');
  assert.equal(patches().length, 0);
});

for (const [label, reason] of [['sensitive', 'verdict_missing'], ['unreadable', 'evidence_unavailable']] as const) {
  test(`send guard reclassifies an observation that becomes ${label} and sends nothing`, async () => {
    const f = await fixture();
    assert.equal((await f.verdict()).error, undefined);
    assert.equal((await f.arm(COMPLETE)).error, undefined);
    let reads = 0;
    fake.extra = (_m, p) => p.endsWith('/changes') && ++reads === 3
      ? label === 'sensitive' ? { status: 200, body: { changeEntries: [sensitive] } } : { status: 403 }
      : undefined;
    await tick(f.args.prId);
    const request = await state(f.args.prId);
    assert.equal(request.state, 'armed');
    assert.equal(request.reason_code, reason);
    assert.deepEqual(request.evaluation.requiredFunctions, ['techlead', 'security']);
    assert.equal(patches().length, 0);
  });
}

for (const [label, code, change] of [
  ['failing Build', 'not_ready', (p: FakePr) => build(p, 'rejected')],
  ['missing Build', 'not_ready', (p: FakePr) => fake.evaluations.delete(p.pullRequestId)],
  ['active review thread', 'threads_active', (p: FakePr) => { p.threads.push({ id: 1, status: 'active', comments: [{ id: 1, content: 'change needed' }] }); }],
  ['hold label', 'hold', (p: FakePr) => { p.labels = [{ id: 'hold', name: 'hold' }]; }],
] as const) {
  test(`${label} keeps the light gate armed with no send`, async () => {
    const f = await fixture();
    assert.equal((await f.verdict()).error, undefined);
    change(f.pr);
    assert.equal((await f.arm()).error, undefined);
    await tick(f.args.prId);
    assert.equal((await state(f.args.prId)).reason_code, code);
    assert.equal(patches().length, 0);
  });
}

test('a positive vote by a reviewer outside TechLead does not count', async () => {
  const f = await fixture();
  assert.equal((await f.verdict(OTHER_REVIEWER)).error, undefined);
  assert.equal((await f.arm()).error, undefined);
  await tick(f.args.prId);
  assert.equal((await state(f.args.prId)).reason_code, 'verdict_missing');
  assert.equal(patches().length, 0);
});

test('TechLead verdict by the PR author or arming agent does not count', async () => {
  const author = await fixture({}, OPERATOR_AGENT);
  const armer = await fixture({}, OPERATOR_AGENT);
  for (const [f, agentId] of [[author, AUTHOR_AGENT], [armer, OPERATOR_AGENT]] as const) {
    const cfg = settings();
    cfg.approval.verdictFunctions.techlead = [agentId];
    h.configs.set(COMPANY, cfg);
    await svc.store.addVerdict({ id: randomUUID(), companyId: COMPANY, org: fake.org, projectId: fake.project.id, repoId: 'rk', prId: f.args.prId,
      commit: H0, iteration: 1, agentId, fn: 'techlead', vote: 10, runId: randomUUID(), at: new Date(h.now.t).toISOString() });
    assert.equal((await f.arm()).error, undefined);
    await tick(f.args.prId);
    assert.equal((await state(f.args.prId)).reason_code, 'verdict_missing');
  }
  assert.equal(patches().length, 0);
});

test('another repo, branch, project and fork keep old verdict functions and cards', async () => {
  for (const over of [
    { repository: { id: 'rw', name: 'widgets', project: fake.project } },
    { targetRefName: 'refs/heads/release/prod' },
    { repository: { id: 'other-kippi', name: 'KippiOwl', project: OTHER_PROJECT } },
    { forkSource: { repository: { id: 'fork', name: 'fork' } } },
  ]) {
    const f = await fixture(over, OPERATOR_AGENT);
    const facts = await f.approval();
    assert.deepEqual(facts.requiredFunctions, ['qa', 'security']);
    assert.equal(facts.classification, undefined);
    const before = h.interactions.size;
    const result = await f.arm(COMPLETE);
    assert.equal(result.error, undefined, result.content);
    assert.equal(h.interactions.size, before + 1);
    assert.equal((result.data as { status: string }).status, 'awaiting_confirmation');
  }
  assert.equal(patches().length, 0);
});

test('disabling auto-complete refuses the cardless route without creating a card', async () => {
  const f = await fixture();
  h.configs.set(COMPANY, settings(true, false));
  const before = h.interactions.size;
  assert.equal((await f.arm(COMPLETE)).error, 'not_enabled');
  assert.equal(h.interactions.size, before);
  assert.equal(patches().length, 0);
});

test('switch off keeps legacy verdicts and cards, and switching on refuses legacy approval replay', async () => {
  const f = await fixture({}, OPERATOR_AGENT);
  h.configs.set(COMPANY, settings(false));
  assert.deepEqual((await f.approval()).requiredFunctions, ['qa', 'security']);
  assert.equal((await f.arm()).error, undefined);
  await tick(f.args.prId);
  assert.equal((await state(f.args.prId)).reason_code, 'verdict_missing');
  assert.equal(fake.calls.some((c) => c.path.endsWith('/changes')), false);
  const legacy = await f.arm(COMPLETE);
  assert.equal(legacy.error, undefined, legacy.content);
  const { actionId, interactionId } = legacy.data as { actionId: string; interactionId: string };
  Object.assign(h.interactions.get(interactionId)!, { status: 'resolved', outcome: 'accepted', resolvedByUserId: 'human' });
  h.configs.set(COMPANY, settings());
  assert.equal((await tool(COMPLETE, { actionId }, OPERATOR_AGENT)).error, 'scoped_autocomplete_required');
  assert.equal(patches().length, 0);
});

test('light gate activation before an approved legacy send prevents that send', async (t) => {
  const f = await fixture({}, OPERATOR_AGENT);
  const legacySettings = settings(false);
  h.configs.set(COMPANY, legacySettings);
  const legacy = await f.arm(COMPLETE);
  assert.equal(legacy.error, undefined, legacy.content);
  const { actionId, interactionId } = legacy.data as { actionId: string; interactionId: string };
  Object.assign(h.interactions.get(interactionId)!, { status: 'resolved', outcome: 'accepted', resolvedByUserId: 'human' });
  const api = svc.api(COMPANY, legacySettings, 'author');
  const complete = api.completePr.bind(api);
  t.mock.method(api, 'completePr', (...args: Parameters<typeof complete>) => {
    h.configs.set(COMPANY, settings());
    return complete(...args);
  });
  assert.equal((await tool(COMPLETE, { actionId }, OPERATOR_AGENT)).error, 'scoped_autocomplete_required');
  assert.equal(patches().length, 0);
});

test('TechLead minimum vote and later veto are enforced on the same head', async () => {
  const f = await fixture();
  const cfg = settings();
  cfg.approval.minVerdictVote = 10;
  h.configs.set(COMPANY, cfg);
  assert.equal((await f.verdict(REVIEWER_AGENT, 5)).error, undefined);
  assert.equal((await f.arm()).error, undefined);
  await tick(f.args.prId);
  assert.equal((await state(f.args.prId)).reason_code, 'verdict_missing');
  assert.equal((await f.verdict()).error, undefined);
  h.now.t += 1000;
  assert.equal((await f.verdict(REVIEWER_AGENT, -5)).error, undefined);
  // Keep the other provider review checks green so the exact-head ledger veto is decisive.
  greenReview(f.pr);
  f.pr.reviewers = [];
  await tick(f.args.prId);
  assert.equal((await state(f.args.prId)).reason_code, 'verdict_missing');
  assert.equal(patches().length, 0);
});

for (const [fn, agentId] of [['techlead', REVIEWER_AGENT], ['security', SECURITY]] as const) {
  test(`send guard refuses a same-head ${fn} veto recorded during the changed-file read`, async () => {
    const f = await fixture({ changes: [...Array.from({ length: 100 }, (_, i) => edit(`/docs/${i}.md`)), sensitive] });
    assert.equal((await f.verdict()).error, undefined);
    assert.equal((await f.verdict(SECURITY)).error, undefined);
    assert.equal((await f.arm(COMPLETE)).error, undefined);
    let secondPages = 0;
    let vetoRecorded = false;
    fake.extra = async (_method, path, query) => {
      if (path.endsWith('/changes') && query.get('$skip') === '100' && ++secondPages === 3) {
        // The third observation is inside the send guard. Keep Azure DevOps checks green so only the ledger veto can stop completion.
        await svc.store.addVerdict({ id: randomUUID(), companyId: COMPANY, org: fake.org, projectId: fake.project.id, repoId: f.pr.repository.id,
          prId: f.args.prId, commit: H0, iteration: f.pr.iterations, agentId, fn, vote: -10, runId: randomUUID(), at: new Date(h.now.t).toISOString() });
        vetoRecorded = true;
      }
      return undefined;
    };
    await tick(f.args.prId);
    assert.equal(vetoRecorded, true);
    assert.equal(patches().length, 0);
    const request = await state(f.args.prId);
    assert.equal(request.state, 'armed');
    assert.equal(request.reason_code, 'verdict_missing');
    assert.ok(request.evaluation.verdicts.some((v: { function: string; vote: number }) => v.function === fn && v.vote === -10));
  });
}

test('withdrawn target basis refuses both scoped routes before any completion write', async () => {
  const f = await fixture();
  svc.targetControl = WITHDRAWN_TARGET_CONTROL;
  const before = h.interactions.size;
  assert.equal((await f.arm()).error, 'target_withdrawn');
  assert.equal((await f.arm(COMPLETE)).error, 'target_withdrawn');
  assert.equal(h.interactions.size, before);
  assert.equal(patches().length, 0);
});

test('retarget in the Board-accepted interval reads back completed_wrong_target', async () => {
  const f = await fixture();
  assert.equal((await f.verdict()).error, undefined);
  assert.equal((await f.arm(COMPLETE)).error, undefined);
  fake.onCompletePatch = (p) => { p.targetRefName = 'refs/heads/release/prod'; };
  await tick(f.args.prId);
  assert.equal(patches().length, 1);
  assert.equal((await state(f.args.prId)).reason_code, 'completed_wrong_target');
});
