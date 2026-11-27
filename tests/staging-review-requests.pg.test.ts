import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { parseConfig } from '../src/config.ts';
import { NS } from '../src/namespace.ts';
import { Service } from '../src/service.ts';
import { makeToolRunner } from '../src/tools/index.ts';
import { FakeAdo, type FakePr } from './fake-ado.ts';
import { addIssue, AUTHOR_AGENT, baseConfig, COMPANY, makeHarness, REVIEWER_AGENT, type Harness } from './test-host.ts';

const SECURITY = 'a0000000-0000-4000-8000-000000000004';
const FIRST = 'a'.repeat(40);
const SECOND = 'b'.repeat(40);
const THIRD = 'c'.repeat(40);
const fake = new FakeAdo();
let h: Harness;
let svc: Service;
let id = 6000;

const config = (enabled = true, autoRequestReviews = true) => parseConfig(baseConfig(fake, {
  roles: { authorAgentIds: [AUTHOR_AGENT], reviewerAgentIds: [REVIEWER_AGENT, SECURITY] },
  approval: { verdictFunctions: { techlead: [REVIEWER_AGENT], security: [SECURITY] },
    stagingLightGate: { enabled, autoRequestReviews, sensitiveGlobs: ['auth/**'] } },
}));
const change = (path: string) => ({ changeType: 'edit', item: { path } });

test.before(async () => {
  fake.org = 'alroze';
  fake.project.name = 'alroze-technologies';
  fake.repos = [{ id: 'rk', name: 'KippiOwl' }, { id: 'rw', name: 'widgets' }];
  await fake.start();
  const harness = await makeHarness(fake);
  assert.ok(harness);
  h = harness;
  svc = new Service(h.host);
  h.configs.set(COMPANY, config());
});
test.after(async () => { await h?.stop(); await fake.stop(); });
test.beforeEach(() => { fake.extra = null; h.childIssues.allowed = true; });

async function fixture(over: Partial<FakePr> = {}, binding: 'verified' | 'discovery' | 'none' = 'verified') {
  const key = `ALRAA-${++id}`;
  const producer = binding !== 'none' ? addIssue(h, key, { title: 'Add a ledger report' }) : undefined;
  const pr = fake.addPr({ pullRequestId: id, repository: { id: 'rk', name: 'KippiOwl', project: fake.project },
    sourceRefName: `refs/heads/author/${key}-review`, changes: [change('/docs/help.md')], ...over });
  if (binding === 'verified') {
    const result = await tool('ado_link_create', { kind: 'pull_request', repository: pr.repository.name,
      externalId: pr.pullRequestId, issueId: producer!.id, author: true });
    assert.equal(result.error, undefined, result.content);
  }
  const sync = (enabled = true, service = svc, why = 'webhook:git.pullrequest.updated', autoRequestReviews = true) => {
    const cfg = config(enabled, autoRequestReviews);
    return service.syncPr(COMPANY, cfg, cfg.projects[0]!, pr.repository.id, pr.pullRequestId, why);
  };
  const tasks = () => [...h.issues.values()].filter((issue) => issue.title?.includes(`on !${pr.pullRequestId} head`));
  const push = (head = SECOND) => { h.now.t += 1000; pr.lastMergeSourceCommit = { commitId: head }; pr.iterations++; };
  return { pr, sync, producer, tasks, push };
}

test('draft to ready on the same ordinary head creates only a TechLead task', async () => {
  const f = await fixture({ isDraft: true });
  await f.sync();
  assert.equal(f.tasks().length, 0);
  f.pr.isDraft = false;
  const { snap } = await f.sync(true, svc, 'tool:ado_pr_update');
  const [task] = f.tasks();
  assert.equal(f.tasks().length, 1);
  assert.equal(task?.parentId, f.producer?.id);
  assert.equal(task?.assigneeAgentId, REVIEWER_AGENT);
  assert.equal(task?.title, `Verdict: TechLead on !${f.pr.pullRequestId} head aaaaaaa`);
  for (const value of [FIRST, snap.url, 'Add a ledger report', 'ado_pr_review_post', 'mark your task done after publishing']) {
    assert.ok(task?.description?.includes(value), value);
  }
});

for (const kind of ['sensitive', 'unreadable'] as const) {
  test(`${kind} diff requests TechLead and SecurityEng`, async () => {
    const f = await fixture({ changes: [change(kind === 'sensitive' ? '/auth/sign-in.ts' : '/docs/help.md')] });
    if (kind === 'unreadable') fake.extra = (_method, path) => path.endsWith('/changes') ? { status: 403 } : undefined;
    await f.sync();
    assert.deepEqual(f.tasks().map((task) => task.assigneeAgentId).sort(), [REVIEWER_AGENT, SECURITY].sort());
  });
}

test('duplicate events and a fresh service create nothing after the first request', async () => {
  const f = await fixture();
  await Promise.all([f.sync(), f.sync()]);
  await f.sync(true, new Service(h.host), 'reconcile');
  assert.equal(f.tasks().length, 1);
});

test('a new head preserves the earlier open task and asks for a full diff without a verdict', async () => {
  const f = await fixture();
  await f.sync();
  const task = f.tasks()[0]!;
  const before = structuredClone(task);
  f.push();
  await f.sync();
  await f.sync();
  assert.equal(f.tasks().length, 2);
  assert.deepEqual(task, before);
  const next = f.tasks().find((issue) => issue.id !== task.id)!;
  assert.match(next.title ?? '', /bbbbbbb$/);
  assert.match(next.description ?? '', /full current PR diff/);
  assert.ok(next.description?.includes(SECOND));
});

test('a closed old request gets a new head-bound task', async () => {
  const f = await fixture();
  await f.sync();
  const old = f.tasks()[0]!;
  old.status = 'done';
  f.push();
  await f.sync();
  const next = f.tasks().find((task) => task.id !== old.id);
  assert.equal(f.tasks().length, 2);
  assert.equal(old.status, 'done');
  assert.ok(next?.description?.includes(SECOND));
});

test('an obsolete SecurityEng request is preserved while its verdict is being published', async () => {
  const f = await fixture({ changes: [change('/auth/a.ts')] });
  await f.sync();
  const old = f.tasks().find((task) => task.assigneeAgentId === SECURITY)!;
  const before = structuredClone(old);
  let published = false;
  const publish = async () => {
    if (published) return;
    await verdict(f.pr, SECURITY, 'security', -10);
    published = true;
  };
  const { createChild, get } = h.host.issues;
  h.host.issues.get = async (companyId, issueId) => {
    // A supersession implementation may already have checked the verdict ledger.
    if (issueId === old.id) await publish();
    return get(companyId, issueId);
  };
  h.host.issues.createChild = async (...args) => {
    await publish();
    return createChild(...args);
  };
  f.pr.changes = [change('/docs/help.md')];
  f.push();
  try {
    await f.sync();
  } finally {
    h.host.issues.createChild = createChild;
    h.host.issues.get = get;
  }
  assert.equal(published, true);
  assert.deepEqual(old, before);
  assert.equal(f.tasks().filter((task) => task.assigneeAgentId === SECURITY).length, 1);
  assert.equal(f.tasks().filter((task) => task.assigneeAgentId === REVIEWER_AGENT).length, 2);
});

for (const vote of [-5, 0, 5, 10] as const) {
  test(`prior vote ${vote} preserves the old task and determines the review scope`, async () => {
    const f = await fixture();
    await f.sync();
    const old = f.tasks()[0]!;
    const before = structuredClone(old);
    await verdict(f.pr, REVIEWER_AGENT, 'techlead', vote);
    f.push();
    await f.sync();
    assert.deepEqual(old, before);
    assert.equal(f.tasks().length, 2);
    const text = f.tasks().find((task) => task.id !== old.id)?.description ?? '';
    assert.match(text, vote <= 0 ? /full current PR diff/ : new RegExp(`previously reviewed head ${FIRST} to ${SECOND}`));
    assert.equal(text.includes('delta only'), vote > 0);
  });
}

test('a rejected SecurityEng review requires the full diff and rechecking findings unchanged by the push', async () => {
  const retainedChange = change('/auth/sign-in.ts');
  const f = await fixture({ changes: [retainedChange] });
  await f.sync();
  const old = f.tasks().find((task) => task.assigneeAgentId === SECURITY)!;
  const before = structuredClone(old);
  await verdict(f.pr, SECURITY, 'security', -10);
  f.push();
  f.pr.changes = [retainedChange, change('/docs/help.md')];
  await f.sync();
  const next = f.tasks().find((task) => task.assigneeAgentId === SECURITY && task.id !== old.id);
  assert.deepEqual(old, before);
  assert.match(next?.description ?? '', /full current PR diff/);
  assert.match(next?.description ?? '', /Recheck every prior finding, including findings on code unchanged by this push/);
  assert.doesNotMatch(next?.description ?? '', /delta only/);
});

test('a pending newer request prevents fallback to an older approved head', async () => {
  const f = await fixture();
  await f.sync();
  await verdict(f.pr, REVIEWER_AGENT, 'techlead', 10);
  f.push();
  await f.sync();
  f.push(THIRD);
  await f.sync();
  const next = f.tasks().find((task) => task.title?.endsWith('ccccccc'));
  assert.match(next?.description ?? '', /full current PR diff/);
  assert.doesNotMatch(next?.description ?? '', /delta only/);
});

test('a reset verdict and another agent’s verdict do not supply a delta baseline', async () => {
  const f = await fixture();
  await f.sync();
  await verdict(f.pr, REVIEWER_AGENT, 'techlead', 10);
  h.now.t += 1000;
  await verdict(f.pr, REVIEWER_AGENT, 'techlead', 0);
  await verdict(f.pr, SECURITY, 'techlead', 10);
  f.push();
  await f.sync();
  const next = f.tasks().find((task) => task.title?.endsWith('bbbbbbb'));
  assert.match(next?.description ?? '', /full current PR diff/);
});

test('a new head preserves the old task when the new request is refused', async () => {
  const f = await fixture();
  await f.sync();
  const old = f.tasks()[0]!;
  const before = structuredClone(old);
  f.push();
  h.childIssues.allowed = false;
  assert.equal((await f.sync()).snap.lastMergeSourceCommit, SECOND);
  assert.equal(f.tasks().length, 1);
  assert.deepEqual(old, before);
  assert.match(f.producer?.comments.at(-1) ?? '', /create_failed/);
  assert.equal(await audited(f.pr.pullRequestId, 'create_failed'), 1);
});

test('a lost create reply is recovered from the producer child origin without another create', async () => {
  const f = await fixture();
  h.childIssues.lostReplies = 1;
  await f.sync();
  await f.sync(true, new Service(h.host));
  assert.equal(f.tasks().length, 1);
  assert.equal(await audited(f.pr.pullRequestId, 'created'), 1);
});

test('branch discovery and a plain tool link do not prove producer authority', async () => {
  const f = await fixture({}, 'discovery');
  await f.sync();
  assert.equal(f.tasks().length, 0);
  assert.equal(await audited(f.pr.pullRequestId, 'no_producer'), 1);
  const result = await tool('ado_link_create', { kind: 'pull_request', repository: 'KippiOwl',
    externalId: f.pr.pullRequestId, issueId: f.producer!.id });
  assert.equal(result.error, undefined, result.content);
  await f.sync();
  assert.equal(f.tasks().length, 0);
  assert.ok(!f.producer!.comments.some((body) => body.includes('Automatic review request')));

  const claimed = await tool('ado_link_create', { kind: 'pull_request', repository: 'KippiOwl',
    externalId: f.pr.pullRequestId, issueId: f.producer!.id, author: true });
  assert.equal(claimed.error, undefined, claimed.content);
  await f.sync();
  assert.equal(f.tasks().length, 1);
});

for (const owned of [true, false]) {
  test(`tool-created PR with ${owned ? 'an owned' : 'an unrelated readable'} issue`, async () => {
    const producer = addIssue(h, `ALRAA-${++id}`, owned ? {} : { assigneeAgentId: SECURITY });
    const result = await tool('ado_pr_create', { repository: 'KippiOwl', sourceBranch: `author/${producer.identifier}-create`,
      title: 'Add ledger details', issueId: producer.id });
    assert.equal(result.error, undefined, result.content);
    const prId = (result.data as { prId: number }).prId;
    const tasks = [...h.issues.values()].filter((issue) => issue.title?.includes(`on !${prId} head`));
    assert.equal(tasks.length, owned ? 1 : 0);
    if (owned) assert.equal(tasks[0]?.parentId, producer.id);
    else {
      assert.equal(await audited(prId, 'no_producer'), 1);
      assert.ok(!producer.comments.some((body) => body.includes('Automatic review request')));
    }
  });
}

test('no producer card audits the observation and lets sync succeed', async () => {
  const f = await fixture({}, 'none');
  assert.equal((await f.sync()).snap.prId, f.pr.pullRequestId);
  assert.equal(f.tasks().length, 0);
  assert.equal(await audited(f.pr.pullRequestId, 'no_producer'), 1);
});

test('a declined create leaves the PR and gate untouched and comments on the producer', async () => {
  const f = await fixture();
  h.childIssues.allowed = false;
  assert.equal((await f.sync()).snap.status, 'active');
  assert.equal(f.tasks().length, 0);
  assert.match(f.producer?.comments.at(-1) ?? '', /automatic review request/i);
  assert.equal(await audited(f.pr.pullRequestId, 'create_failed'), 1);
  assert.equal((await h.pg.query(`SELECT id FROM ${NS}.autocomplete_request WHERE pr_id=$1`, [f.pr.pullRequestId])).length, 0);
});

test('other scope and a disabled light gate create no requests', async () => {
  const other = await fixture({ repository: { id: 'rw', name: 'widgets', project: fake.project } });
  const off = await fixture();
  await other.sync();
  await off.sync(false);
  const optOut = await fixture();
  await optOut.sync(true, svc, undefined, false);
  assert.equal(other.tasks().length + off.tasks().length + optOut.tasks().length, 0);
});

test('a head with no applicable verdict policy creates no request', async () => {
  const f = await fixture({ targetRefName: 'refs/heads/release' });
  await f.sync();
  assert.equal(f.tasks().length, 0);
});

async function audited(prId: number, outcome: string) {
  return (await h.pg.query(`SELECT id FROM ${NS}.audit WHERE action='staging_review_request' AND target->>'prId'=$1 AND outcome=$2`,
    [String(prId), outcome])).length;
}

function tool(name: string, args: Record<string, unknown>) {
  return makeToolRunner(svc, async () => 'Author')(name, args, { companyId: COMPANY, agentId: AUTHOR_AGENT, runId: randomUUID() });
}

function verdict(pr: FakePr, agentId: string, fn: string, vote: number) {
  return svc.store.addVerdict({ id: randomUUID(), companyId: COMPANY, org: fake.org, projectId: fake.project.id,
    repoId: 'rk', prId: pr.pullRequestId, commit: FIRST, iteration: 1, agentId, fn, vote, runId: null,
    at: new Date(h.now.t).toISOString() });
}
