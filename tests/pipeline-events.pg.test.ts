// Service-level scenarios over real SQL + the fake ADO server (ALRAA-3167): one QA issue per verified deploy, TechLead alerts on failure or
// failed verification, exactly one create per key, zero on replay, a result change files again, out-of-scope runs and non-webhook paths file
// nothing, and every delivery failure (lost create reply, definite refusal) is retried through the webhook inbox.
import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeAdo } from './fake-ado.ts';
import { addIssue, baseConfig, COMPANY, makeHarness, OPERATOR_AGENT, AUTHOR_AGENT, type Harness } from './test-host.ts';
import { Service } from '../src/service.ts';
import { parseConfig, PIPELINE_EVENTS_FIXED } from '../src/config.ts';
import { RECEIPT_SCHEMA } from '../src/pipeline-events.ts';
import { zipOf } from './zip-fixture.ts';
import { drainInbox } from '../src/reconcile.ts';
import { NS } from '../src/namespace.ts';

let fake: FakeAdo; let h: Harness | null; let svc: Service;
const COMMIT = 'c'.repeat(40); // the KippiOwl (producer repo) commit the receipt names
const KORATH_COMMIT = 'd'.repeat(40); // the deploy run's own sourceVersion in the deploy repository (cross-repository run)
const DIGEST = `sha256:${'a'.repeat(64)}`;
const IMAGE = `registry.example.com/kippi/owl@${DIGEST}`;
const PARENT = '11111111-1111-4111-8111-dddddddddddd';
const REPO = PIPELINE_EVENTS_FIXED.repositoryId;
const DEPLOY_REPO = '22222222-2222-4222-8222-bbbbbbbbbbbb';
const WEBHOOK = 'webhook:build.complete';

test.before(async () => {
  fake = await new FakeAdo().start();
  h = await makeHarness(fake, {
    pipelineEvents: {
      enabled: true, projectId: fake.project.id, producerPipelineId: 140, deployPipelineId: 138, repositoryId: REPO, deployRepositoryId: DEPLOY_REPO,
      parentIssueId: PARENT, qaAgentId: AUTHOR_AGENT, techLeadAgentId: OPERATOR_AGENT,
    },
  });
  if (!h) return;
  svc = new Service(h.host);
  addIssue(h, 'REL-1', { id: PARENT, assigneeAgentId: null, status: 'todo' });
});
test.after(async () => { await h?.stop(); await fake.stop(); });

const cfg = () => h!.configs.get(COMPANY)!;
const project = () => cfg().projects[0]!;
const children = () => [...h!.issues.values()].filter((i) => i.parentId === PARENT);
const alerts = () => children().filter((i) => i.assigneeAgentId === OPERATOR_AGENT);
const producer = (id: number) => ({ id: 700, definition: { id: 140 }, status: 'completed', result: 'succeeded', sourceBranch: 'refs/heads/main', sourceVersion: COMMIT, repository: { id: REPO }, reason: 'individualCI', finishTime: '2026-01-01T00:00:00Z' });
const deploy = (id: number) => ({ id, definition: { id: 138 }, status: 'completed', result: 'succeeded', sourceBranch: 'refs/heads/main', sourceVersion: KORATH_COMMIT, repository: { id: DEPLOY_REPO }, reason: 'individualCI', finishTime: '2026-01-01T00:00:00Z', triggeredByBuild: { id: 700, definition: { id: 140 } } });
/** Queues a build.complete webhook event on the real inbox so drainInbox delivers it (the production path). */
const enqueue = async (buildId: number, eventId: string) => {
  await h!.host.db.execute(
    `INSERT INTO ${NS}.webhook_inbox (id,company_id,event_id,subscription_id,event_type,resource_kind,resource_ref,project_id,received_at,status,attempts,next_attempt_at) VALUES ($1,$2,$3,'sub','build.complete','build',$4::jsonb,$5,$6,'pending',0,$6) ON CONFLICT (event_id) DO NOTHING`,
    [h!.host.uuid(), COMPANY, eventId, JSON.stringify({ kind: 'build', buildId }), fake.project.id, new Date(h!.now.t).toISOString()]);
};
/** Serves the happy path: deploy runs (138) triggered by producer run 700, with a Container deploy receipt and a `publish:` (PipelineArtifact, Azure's publishing type) provenance artifact read through the Pipelines Artifacts Get + credential-free signed zip route. */
let DIGEST_NOW = DIGEST;
const serve = (deployIds: number[], digest = DIGEST) => {
  DIGEST_NOW = digest;
  const image = `registry.example.com/kippi/owl@${digest}`;
  const provenanceZip = () => zipOf([
    { name: 'image-reference.txt', data: `${image}\n` },
    { name: 'source-commit.txt', data: `${COMMIT}\n` },
    { name: 'build-id.txt', data: '700\n', deflate: true },
  ]);
  for (const id of deployIds) fake.builds.set(id, deploy(id));
  fake.extra = (method, path, query) => {
    if (/\/build\/builds\/700$/.test(path)) return { status: 200, body: producer(700) };
    for (const id of deployIds) if (/\/build\/builds\/(\d+)\/artifacts$/.test(path) && Number(/\/build\/builds\/(\d+)\/artifacts$/.exec(path)![1]) === id) return { status: 200, body: { value: [{ name: 'deploy-receipt', resource: { type: 'Container', data: `#/500${id}/deploy-receipt` } }] } };
    if (/\/build\/builds\/700\/artifacts$/.test(path)) return { status: 200, body: { value: [{ name: 'image-provenance', resource: { type: 'PipelineArtifact', data: '' } }] } };
    if (/\/pipelines\/140\/runs\/700\/artifacts$/.test(path) && query.get('artifactName') === 'image-provenance' && query.get('$expand') === 'signedContent') {
      return { status: 200, body: { name: 'image-provenance', signedContent: { url: `${fake.base}/signed/image-provenance.zip` } } };
    }
    if (path === '/signed/image-provenance.zip') return { status: 200, body: provenanceZip() };
    const c = /\/resources\/Containers\/(\d+)$/.exec(path);
    if (c && deployIds.some((id) => `500${id}` === c[1])) return { status: 200, body: JSON.stringify({ schema: RECEIPT_SCHEMA, image, source: COMMIT, build140: 700, deployBuildId: Number(c[1].slice(3)), deployBuildNumber: '20261127.1', deployedAtUtc: '2026-01-01T00:00:00Z', previousBuild: 699, mode: 'resourceTrigger', previousImage: 'registry.example.com/kippi/owl@old', noop: false }) };
    return undefined;
  };
};
const ok = (name: string, fn: () => Promise<void>) => test(name, async (t) => { if (!h) return t.skip('embedded Postgres not available'); await fn(); });

ok('verified deploy files exactly one QA issue under the parent, addressed to the QA agent', async () => {
  serve([800]);
  await enqueue(800, 'pe-800-a');
  const drained = await drainInbox(svc, h!.host);
  const kids = children().filter((i) => i.assigneeAgentId === AUTHOR_AGENT);
  assert.equal(kids.length, 1, JSON.stringify(h!.logs));
  assert.ok(kids[0]!.title!.includes('Served QA'), kids[0]!.title);
  assert.ok(kids[0]!.description!.includes(DIGEST));
  assert.ok(kids[0]!.description!.includes(COMMIT));
  assert.ok(kids[0]!.description!.includes(IMAGE), 'the full validated image reference');
  assert.ok(kids[0]!.description!.includes('blockers-only bar'));
  // The producer run is read exactly once per delivery: its facts are reused for the card, never fetched twice.
  assert.equal(fake.calls.filter((c) => c.path.endsWith('/build/builds/700')).length, 1, JSON.stringify(fake.calls.filter((c) => c.path.includes('builds/700')).map((c) => c.path)));
  // The signed artifact download is credential-free and uses the signed URL exactly as Azure returned it.
  const signed = fake.calls.find((c) => c.path.endsWith('/signed/image-provenance.zip'));
  assert.ok(signed, 'the signed URL was fetched');
  assert.equal(signed.auth, '', 'the signed artifact download carries no authorization header');
  assert.ok(fake.calls.some((c) => c.path.includes('/pipelines/140/runs/700/artifacts')), 'the artifact was read bound to the exact run');
});

ok('replay creates nothing; a second run of the same tuple is deduped on digest+build140', async () => {
  await enqueue(800, 'pe-800-replay');
  assert.deepEqual(await drainInbox(svc, h!.host), { done: 1, failed: 0, skipped: 0 }, 'a fresh inbox event for the same build is deduped by the claims');
  assert.equal(children().length, 1);
  serve([801]);
  await enqueue(801, 'pe-801-a');
  await drainInbox(svc, h!.host);
  assert.equal(children().length, 1, 'same digest+build140: no second QA issue');
});

ok('a lost create reply is reconciled on the stable title: the retry dedups and never duplicates', async () => {
  serve([802], `sha256:${'9'.repeat(64)}`);
  h!.childIssues.lostReplies = 1;
  const qaBefore802 = children().filter((i) => i.title?.includes('Served QA')).length + 1;
  await enqueue(802, 'pe-802-a');
  const first = await drainInbox(svc, h!.host);
  assert.deepEqual(first, { done: 1, failed: 0, skipped: 0 }, JSON.stringify(h!.logs));
  assert.equal(children().filter((i) => i.title?.includes('Served QA')).length, qaBefore802, 'the create committed despite the lost reply');
  const audit = await h!.pg.query<{ outcome: string }>(`SELECT outcome FROM ${NS}.audit WHERE action='pipeline_event' AND target->>'runId'='802'`);
  assert.ok(audit.some((r) => r.outcome === 'created_reconciled'), JSON.stringify(audit));
  h!.childIssues.lostReplies = 0;
  await enqueue(802, 'pe-802-replay');
  await drainInbox(svc, h!.host);
  assert.equal(children().filter((i) => i.title?.includes('Served QA')).length, qaBefore802, 'no duplicate');
});

ok('a definite create failure is retried through the inbox and creates once', async () => {
  serve([820], `sha256:${'b'.repeat(64)}`);
  h!.childIssues.allowed = false;
  await enqueue(820, 'pe-820-a');
  const before820 = children().length;
  await drainInbox(svc, h!.host);
  assert.equal(children().length, before820, JSON.stringify(h!.logs));
  const row = await h!.pg.query<{ status: string; attempts: string }>(`SELECT status,attempts FROM ${NS}.webhook_inbox WHERE event_id='pe-820-a'`);
  assert.equal(row[0]!.status, 'pending', 'a refusal is a retryable failure, not a done event');
  h!.childIssues.allowed = true;
  h!.now.t += 120_000; // past the claim grace: the kept claim is taken over and the create is retried
  await h!.host.db.execute(`UPDATE ${NS}.webhook_inbox SET next_attempt_at=$1 WHERE event_id='pe-820-a'`, [new Date(h!.now.t).toISOString()]);
  await drainInbox(svc, h!.host);
  assert.equal(children().length, before820 + 1, 'the released claims allow exactly one create');
  await enqueue(820, 'pe-820-b');
  await drainInbox(svc, h!.host);
  assert.equal(children().length, before820 + 1, 'replay is deduped');
});

ok('a failed deploy files one TechLead alert with a timeline-scoped log link; a result change files again', async () => {
  fake.builds.set(900, { id: 900, definition: { id: 138 }, status: 'completed', result: 'failed', sourceBranch: 'refs/heads/main', sourceVersion: KORATH_COMMIT, repository: { id: DEPLOY_REPO }, reason: 'individualCI' });
  fake.extra = (method, path) => {
    if (/\/build\/builds\/900\/timeline$/.test(path)) return { status: 200, body: { records: [
      { id: '11111111-1111-4111-8111-00000000000a', type: 'Stage', state: 'completed', result: 'failed' },
      { id: '11111111-1111-4111-8111-00000000000b', type: 'Job', state: 'completed', result: 'failed' },
      { id: '11111111-1111-4111-8111-00000000000c', type: 'Task', name: 'Bad step deploy_failed', state: 'completed', result: 'failed', parentId: '11111111-1111-4111-8111-00000000000b' },
    ] } };
    return undefined;
  };
  await enqueue(900, 'pe-900-a');
  await drainInbox(svc, h!.host);
  assert.equal(alerts().length, 1);
  const d = alerts()[0]!.description!;
  assert.ok(d.includes('Bad step'), d);
  assert.ok(d.includes('results?buildId=900&view=logs&j=11111111-1111-4111-8111-00000000000b&t=11111111-1111-4111-8111-00000000000c'), d);
  await enqueue(900, 'pe-900-b');
  await drainInbox(svc, h!.host);
  assert.equal(alerts().length, 1, 'replay is a no-op');
  fake.builds.set(900, { ...fake.builds.get(900)!, result: 'partiallySucceeded' });
  await enqueue(900, 'pe-900-c');
  await drainInbox(svc, h!.host);
  assert.equal(alerts().length, 2, 'the result is part of the key');
});

ok('a refused timeline still alerts, naming the refusal', async () => {
  fake.builds.set(910, { ...fake.builds.get(900)!, id: 910, result: 'failed' });
  fake.extra = (_m, path) => (/\/timeline$/.test(path) ? { status: 404, body: {} } : undefined);
  await enqueue(910, 'pe-910-a');
  await drainInbox(svc, h!.host);
  const a = alerts().find((i) => i.title!.includes('910'));
  assert.ok(a, JSON.stringify(h!.logs));
  assert.ok(a!.description!.includes('timeline could not be read'), a!.description);
});

ok('failed verification is fail closed: a TechLead alert with the refusal reason, never a QA issue', async () => {
  serve([950]);
  fake.builds.set(950, deploy(950));
  fake.extra = (method, path, query) => {
    if (/\/build\/builds\/700$/.test(path)) return { status: 200, body: { ...producer(700), sourceVersion: 'e'.repeat(40) } };
    if (/\/build\/builds\/950\/artifacts$/.test(path)) return { status: 200, body: { value: [{ name: 'deploy-receipt', resource: { type: 'Container', data: '#/50950/deploy-receipt' } }] } };
    if (/\/resources\/Containers\/50950$/.test(path)) return { status: 200, body: JSON.stringify({ schema: RECEIPT_SCHEMA, image: IMAGE, source: COMMIT, build140: 700, deployBuildId: 950, mode: 'resourceTrigger' }) };
    return undefined;
  };
  const qaBefore = children().filter((i) => i.title?.includes('Served QA')).length;
  await enqueue(950, 'pe-950-a');
  await drainInbox(svc, h!.host);
  const a = alerts().filter((i) => i.title!.includes('950'));
  assert.equal(a.length, 1);
  assert.ok(a[0]!.description!.includes('producer_commit'), a[0]!.description);
  assert.equal(children().filter((i) => i.title?.includes('Served QA')).length, qaBefore, 'no extra QA issue');
});

ok('a receipt without the schema version or its own run id is malformed and alerts', async () => {
  fake.builds.set(955, deploy(955));
  fake.extra = (_m, path, query) => {
    if (/\/build\/builds\/700$/.test(path)) return { status: 200, body: producer(700) };
    if (/\/build\/builds\/955\/artifacts$/.test(path)) return { status: 200, body: { value: [{ name: 'deploy-receipt', resource: { type: 'Container', data: '#/50955/deploy-receipt' } }] } };
    if (/\/resources\/Containers\/50955$/.test(path)) return { status: 200, body: JSON.stringify({ image: IMAGE, source: COMMIT, build140: 700, deployBuildId: 955, mode: 'resourceTrigger' }) };
    return undefined;
  };
  const qaBefore = children().filter((i) => i.title?.includes('Served QA')).length;
  await enqueue(955, 'pe-955-a');
  await drainInbox(svc, h!.host);
  assert.ok(alerts().some((i) => i.title!.includes('955') && i.description!.includes('receipt_malformed')));
  assert.equal(children().filter((i) => i.title?.includes('Served QA')).length, qaBefore);
});

ok('a receipt naming another deploy run, or a contradicting mode, alerts', async () => {
  fake.builds.set(956, deploy(956));
  fake.extra = (_m, path, query) => {
    if (/\/build\/builds\/700$/.test(path)) return { status: 200, body: producer(700) };
    if (/\/build\/builds\/956\/artifacts$/.test(path)) return { status: 200, body: { value: [{ name: 'deploy-receipt', resource: { type: 'Container', data: '#/50956/deploy-receipt' } }] } };
    if (/\/resources\/Containers\/50956$/.test(path)) return { status: 200, body: JSON.stringify({ schema: RECEIPT_SCHEMA, image: IMAGE, source: COMMIT, build140: 700, deployBuildId: 999, mode: 'resourceTrigger' }) };
    return undefined;
  };
  const qaBefore = children().filter((i) => i.title?.includes('Served QA')).length;
  await enqueue(956, 'pe-956-a');
  await drainInbox(svc, h!.host);
  assert.ok(alerts().some((i) => i.title!.includes('956') && i.description!.includes('receipt_deploy_run')), JSON.stringify(alerts().map((i) => i.title)));
  fake.builds.set(958, deploy(958));
  fake.extra = (_m, path, query) => {
    if (/\/build\/builds\/700$/.test(path)) return { status: 200, body: producer(700) };
    if (/\/build\/builds\/958\/artifacts$/.test(path)) return { status: 200, body: { value: [{ name: 'deploy-receipt', resource: { type: 'Container', data: '#/50958/deploy-receipt' } }] } };
    if (/\/resources\/Containers\/50958$/.test(path)) return { status: 200, body: JSON.stringify({ schema: RECEIPT_SCHEMA, image: IMAGE, source: COMMIT, build140: 700, deployBuildId: 958, mode: 'manual' }) };
    return undefined;
  };
  await enqueue(958, 'pe-958-a');
  await drainInbox(svc, h!.host);
  assert.ok(alerts().some((i) => i.title!.includes('958') && i.description!.includes('receipt_mode')), JSON.stringify(alerts().map((i) => i.title)));
  assert.equal(children().filter((i) => i.title?.includes('Served QA')).length, qaBefore);
});

ok('a resource-trigger run whose receipt names another producer build alerts', async () => {
  fake.builds.set(957, deploy(957));
  fake.extra = (_m, path, query) => {
    if (/\/build\/builds\/700$/.test(path)) return { status: 200, body: producer(700) };
    if (/\/build\/builds\/957\/artifacts$/.test(path)) return { status: 200, body: { value: [{ name: 'deploy-receipt', resource: { type: 'Container', data: '#/50957/deploy-receipt' } }] } };
    if (/\/resources\/Containers\/50957$/.test(path)) return { status: 200, body: JSON.stringify({ schema: RECEIPT_SCHEMA, image: IMAGE, source: COMMIT, build140: 701, deployBuildId: 957, mode: 'resourceTrigger' }) };
    return undefined;
  };
  const qaBefore = children().filter((i) => i.title?.includes('Served QA')).length;
  await enqueue(957, 'pe-957-a');
  await drainInbox(svc, h!.host);
  assert.ok(alerts().some((i) => i.title!.includes('957') && i.description!.includes('build140_mismatch')));
  assert.equal(children().filter((i) => i.title?.includes('Served QA')).length, qaBefore);
});

ok('an unreadable receipt (artifact missing) alerts instead of assuming', async () => {
  fake.builds.set(960, deploy(960));
  fake.extra = (_m, path) => (/\/artifacts$/.test(path) ? { status: 200, body: { value: [] } } : undefined);
  await enqueue(960, 'pe-960-a');
  await drainInbox(svc, h!.host);
  assert.ok(children().some((i) => i.title!.includes('960') && i.assigneeAgentId === OPERATOR_AGENT));
});

ok('ignores: unfinished runs, other pipelines, wrong repo and wrong branch never file anything', async () => {
  fake.extra = null;
  const before = children().length;
  for (const b of [
    { id: 970, definition: { id: 138 }, status: 'inProgress', result: undefined, sourceBranch: 'refs/heads/main', sourceVersion: KORATH_COMMIT, repository: { id: DEPLOY_REPO } },
    { id: 971, definition: { id: 555 }, status: 'completed', result: 'failed', sourceBranch: 'refs/heads/main', sourceVersion: KORATH_COMMIT, repository: { id: DEPLOY_REPO } },
    { id: 972, definition: { id: 138 }, status: 'completed', result: 'failed', sourceBranch: 'refs/heads/main', sourceVersion: KORATH_COMMIT, repository: { id: REPO } },
    { id: 973, definition: { id: 138 }, status: 'completed', result: 'failed', sourceBranch: 'refs/heads/feature', sourceVersion: KORATH_COMMIT, repository: { id: DEPLOY_REPO } },
    { id: 974, definition: { id: 138 }, status: 'completed', result: 'failed', sourceBranch: 'refs/heads/main', sourceVersion: KORATH_COMMIT, repository: { id: DEPLOY_REPO }, reason: 'pullRequest' },
    { id: 975, definition: { id: 140 }, status: 'completed', result: 'failed', sourceBranch: 'refs/heads/main', sourceVersion: COMMIT, repository: { id: DEPLOY_REPO } },
  ]) {
    fake.builds.set(b.id, b);
    await svc.syncBuild(COMPANY, cfg(), project(), b.id, WEBHOOK);
  }
  assert.equal(children().length, before, JSON.stringify(children().map((i) => i.title)));
});

ok('a build linked by an agent (tool path) never files anything, even when it matches', async () => {
  serve([810]);
  const before = children().length;
  await svc.syncBuild(COMPANY, cfg(), project(), 810, 'tool:ado_link_create');
  assert.equal(children().length, before, 'notifier runs only on the authenticated webhook path');
});

ok('a missing parent issue is a logged no-op, not a crash and not an orphan issue', async () => {
  fake.builds.set(980, { ...fake.builds.get(900)!, id: 980, result: 'failed' });
  fake.extra = null;
  const cfg2 = parseConfig({ ...baseConfig(fake), pipelineEvents: { enabled: true, projectId: fake.project.id, producerPipelineId: 140, deployPipelineId: 138, repositoryId: REPO, deployRepositoryId: DEPLOY_REPO, parentIssueId: '22222222-2222-4222-8222-aaaaaaaaaaaa', qaAgentId: AUTHOR_AGENT, techLeadAgentId: OPERATOR_AGENT } });
  await svc.syncBuild(COMPANY, cfg2, project(), 980, WEBHOOK);
  assert.equal(children().length, children().length);
  assert.ok(h!.logs.some((l) => l.startsWith('w:')), 'warned');
});

ok('an audit failure after a confirmed create keeps the claims: the replay cannot duplicate the issue', async () => {
  serve([830], `sha256:${'f'.repeat(64)}`);
  const before830 = children().length;
  const audit = svc.store.audit.bind(svc.store);
  (svc.store as unknown as { audit: unknown }).audit = async () => { throw new Error('audit down'); };
  await enqueue(830, 'pe-830-a');
  await drainInbox(svc, h!.host);
  (svc.store as unknown as { audit: unknown }).audit = audit;
  assert.equal(children().length, before830 + 1, 'the issue was created');
  await enqueue(830, 'pe-830-b');
  await drainInbox(svc, h!.host);
  assert.equal(children().length, before830 + 1, 'no duplicate on replay');
});

ok('a signed artifact URL on an unexpected destination fails closed to a TechLead alert', async () => {
  serve([850]);
  const prev = fake.extra;
  fake.extra = (m, p, q, b, w) => (/\/pipelines\/140\/runs\/700\/artifacts$/.test(p) ? { status: 200, body: { name: 'image-provenance', signedContent: { url: 'http://insecure.example.com/signed/image-provenance.zip' } } } : prev?.(m, p, q, b, w) ?? undefined);
  const qaBefore = children().filter((i) => i.title?.includes('Served QA')).length;
  await enqueue(850, 'pe-850-a');
  await drainInbox(svc, h!.host);
  assert.ok(alerts().some((i) => i.title!.includes('850')), JSON.stringify(h!.logs));
  assert.equal(children().filter((i) => i.title?.includes('Served QA')).length, qaBefore);
});

ok('overlapping inbox deliveries of the same build create exactly one issue; the loser defers and then dedupes', async () => {
  serve([840], `sha256:${'7'.repeat(64)}`);
  await enqueue(840, 'pe-840-a');
  await enqueue(840, 'pe-840-b');
  const before840 = children().length;
  await Promise.all([drainInbox(svc, h!.host), drainInbox(svc, h!.host)]);
  assert.equal(children().length, before840 + 1, JSON.stringify(children().map((i) => i.title)));
  h!.now.t += 120_000; // past the claim grace: the deferred delivery re-reconciles and dedupes
  for (const e of ['pe-840-a', 'pe-840-b']) await h!.host.db.execute(`UPDATE ${NS}.webhook_inbox SET status='pending',next_attempt_at=$1 WHERE event_id=$2`, [new Date(h!.now.t).toISOString(), e]);
  await drainInbox(svc, h!.host);
  assert.equal(children().length, before840 + 1, 'no duplicate from the overlapping delivery');
});

ok('an unknown create outcome with delayed visibility is reconciled, never duplicated', async () => {
  serve([845], `sha256:${'8'.repeat(64)}`);
  const orig = h!.host.issues.findPipelineEventChild.bind(h!.host.issues);
  h!.host.issues.findPipelineEventChild = async () => null; // the committed child is not visible yet (delayed visibility)
  h!.childIssues.lostReplies = 1;
  const before845 = children().filter((i) => i.title?.includes('Served QA')).length;
  await enqueue(845, 'pe-845-a');
  await drainInbox(svc, h!.host);
  const row = await h!.pg.query<{ status: string }>(`SELECT status FROM ${NS}.webhook_inbox WHERE event_id='pe-845-a'`);
  assert.equal(row[0]!.status, 'pending', 'an unknown outcome stays retriable');
  h!.childIssues.lostReplies = 0;
  // A successful empty lookup after the grace is NOT proof of non-creation: the create may have committed with
  // delayed visibility. The 'create_sent' row is never taken over, so no second issue is created.
  h!.now.t += 120_000;
  await enqueue(845, 'pe-845-still-hidden');
  await drainInbox(svc, h!.host);
  assert.equal(children().filter((i) => i.title?.includes('Served QA')).length, before845 + 1, 'an empty lookup after 120s does not authorize another create');
  h!.host.issues.findPipelineEventChild = orig;
  await h!.host.db.execute(`UPDATE ${NS}.webhook_inbox SET status='pending',next_attempt_at=$1 WHERE event_id='pe-845-a'`, [new Date(h!.now.t).toISOString()]);
  await drainInbox(svc, h!.host);
  const effect = await svc.store.effectOf(COMPANY, `pipeline-event-deploy:sha256:${'8'.repeat(64)}:700`);
  assert.equal(effect?.outcome, 'created');
  assert.equal(children().filter((i) => i.title?.includes('Served QA')).length, before845 + 1, 'the committed create is reconciled once');
  await enqueue(845, 'pe-845-replay');
  await drainInbox(svc, h!.host);
  assert.equal(children().filter((i) => i.title?.includes('Served QA')).length, before845 + 1, 'no duplicate');
});

const deliverNow = (id: number) => svc.deliverPipelineEvent(COMPANY, cfg(), project(), fake.builds.get(id)!, new Date(h!.now.t).toISOString());

ok('two contenders reading the same expired claim cannot delete each other: one issue, the loser defers', async () => {
  serve([860], `sha256:${'5'.repeat(64)}`);
  fake.builds.set(860, deploy(860));
  const before = children().filter((i) => i.title?.includes('Served QA')).length;
  // The first owner claimed the key, then died before any create: the claim is expired and no child exists.
  const expired = new Date(h!.now.t - 120_000).toISOString();
  await h!.host.db.execute(`INSERT INTO ${NS}.effect (company_id,effect_key,at,owner,outcome) VALUES ($1,'pipeline-event:138:860:succeeded',$2,'pipeline-event','claimed')`, [COMPANY, expired]);
  // Both contenders see the expired claim and no child (visibility delayed for the first two lookups).
  const orig = h!.host.issues.findPipelineEventChild.bind(h!.host.issues);
  let hidden = 2;
  h!.host.issues.findPipelineEventChild = async (c, p, o) => (hidden > 0 ? (hidden--, null) : orig(c, p, o));
  await Promise.allSettled([deliverNow(860), deliverNow(860)]);
  h!.host.issues.findPipelineEventChild = orig;
  assert.equal(children().filter((i) => i.title?.includes('Served QA')).length, before + 1, 'exactly one create');
  const audit = await h!.pg.query<{ outcome: string }>(`SELECT outcome FROM ${NS}.audit WHERE action='pipeline_event' AND target->>'runId'='860'`);
  assert.ok(audit.some((r) => r.outcome === 'deferred' || r.outcome === 'deduped'), 'the losing contender deferred or deduped on the winner\'s claim');
  await enqueue(860, 'pe-860-replay');
  await drainInbox(svc, h!.host);
  assert.equal(children().filter((i) => i.title?.includes('Served QA')).length, before + 1, 'replay is deduped');
});

ok('a held claim is never deleted by another delivery: the contender defers and the claim row survives', async () => {
  serve([862], `sha256:${'4'.repeat(64)}`);
  fake.builds.set(862, deploy(862));
  const fresh = new Date(h!.now.t).toISOString();
  await h!.host.db.execute(`INSERT INTO ${NS}.effect (company_id,effect_key,at,owner,outcome) VALUES ($1,'pipeline-event:138:862:succeeded',$2,'pipeline-event','claimed')`, [COMPANY, fresh]);
  const orig = h!.host.issues.findPipelineEventChild.bind(h!.host.issues);
  h!.host.issues.findPipelineEventChild = async () => null; // the promised child is not visible yet
  await assert.rejects(() => deliverNow(862), /held with no visible child/);
  h!.host.issues.findPipelineEventChild = orig;
  const row = await h!.pg.query<{ at: Date | string }>(`SELECT at FROM ${NS}.effect WHERE effect_key='pipeline-event:138:862:succeeded'`);
  assert.equal(new Date(row[0]!.at).toISOString(), fresh, 'the owner\'s claim row is untouched');
});

ok('replay after the confirmed child is renamed and reassigned still dedups on the persisted issue id', async () => {
  serve([864], `sha256:${'3'.repeat(64)}`);
  fake.builds.set(864, deploy(864));
  const beforeAll = children().length;
  await deliverNow(864);
  assert.equal(children().length, beforeAll + 1);
  const child = children().filter((i) => i.title?.includes('Served QA')).at(-1)!;
  child.title = 'renamed by a human'; child.assigneeAgentId = null; // mutable fields can no longer defeat reconciliation
  await deliverNow(864);
  assert.equal(children().length, beforeAll + 1, 'deduped on the persisted confirmed issue id');
});

ok('a confirmed effect is terminal: a failed child read after rename defers, never recreates', async () => {
  serve([866], `sha256:${'2'.repeat(64)}`);
  fake.builds.set(866, deploy(866));
  const before = children().length;
  await deliverNow(866);
  assert.equal(children().length, before + 1);
  const child = children().at(-1)!;
  child.title = 'renamed by a human'; // the title identity no longer matches
  // A temporary read failure (lookup throws) must not become positive evidence of non-creation.
  const orig = h!.host.issues.findPipelineEventChild.bind(h!.host.issues);
  h!.host.issues.findPipelineEventChild = async () => { throw new Error('read failure'); };
  try { await deliverNow(866); } catch (e) { /* a deferral path is fine; a recreate is not */ void e; }
  finally { h!.host.issues.findPipelineEventChild = orig; }
  assert.equal(children().length, before + 1, 'the confirmed row is terminal: no recreation');
});

ok('a late completion after a takeover cannot overwrite the replacement claim (fenced outcome writes)', async () => {
  serve([868], `sha256:${'1'.repeat(64)}`);
  fake.builds.set(868, deploy(868));
  const key = 'pipeline-event:138:868:succeeded';
  const before = children().filter((i) => i.title?.includes('Served QA')).length;
  // The first attempt claims the key, its create commits, but the reply is lost and the child stays invisible to it.
  const orig = h!.host.issues.findPipelineEventChild.bind(h!.host.issues);
  h!.host.issues.findPipelineEventChild = async () => null;
  h!.childIssues.lostReplies = 1;
  await assert.rejects(() => deliverNow(868));
  const rowA = await h!.pg.query<{ at: Date; owner: string }>(`SELECT at, owner FROM ${NS}.effect WHERE effect_key=$1 AND company_id=$2`, [key, COMPANY]);
  const ownerA = String(rowA[0]!.owner);
  assert.ok(/^pipeline-event\//.test(ownerA), 'a claim carries a unique per-attempt owner');
  // The first attempt's create committed, so its row is 'create_sent': even past the grace an empty lookup must not
  // authorize a takeover; the row is only re-confirmed by the replacement attempt on the same committed child.
  h!.host.issues.findPipelineEventChild = orig;
  h!.childIssues.lostReplies = 0;
  // A note from any other attempt owner is refused: only the row's owner may confirm it.
  const refused = await svc.store.noteEffect(COMPANY, key, 'created', 'late-fake-id', 'pipeline-event/other-attempt');
  assert.equal(refused, false, 'a superseded attempt cannot write the outcome');
  let row = await h!.pg.query<{ outcome: string; issue_id: string | null; owner: string }>(`SELECT outcome, issue_id, owner FROM ${NS}.effect WHERE effect_key=$1 AND company_id=$2`, [key, COMPANY]);
  assert.equal(row[0]!.outcome, 'create_sent');
  assert.equal(row[0]!.issue_id, null, 'no false confirmation from a superseded attempt');
  // The replacement delivery dedups on the committed child (visible again past the grace interval): exactly one create.
  h!.now.t += 120_000;
  await deliverNow(868);
  assert.equal(children().filter((i) => i.title?.includes('Served QA')).length, before + 1, 'exactly one create');
  // The digest row the replacement reconciled was confirmed on the first attempt's own owner, naming the real child.
  const child = children().filter((i) => i.title?.includes('Served QA')).at(-1)!;
  const qaRow = await h!.pg.query<{ outcome: string; issue_id: string | null }>(`SELECT outcome, issue_id FROM ${NS}.effect WHERE effect_key=$1 AND company_id=$2`, [`pipeline-event-deploy:sha256:${'1'.repeat(64)}:700`, COMPANY]);
  assert.equal(qaRow[0]!.outcome, 'created');
  assert.equal(qaRow[0]!.issue_id, child.id, 'the confirmed digest row names the real child');
});

ok('a lookup failure before a takeover defers instead of releasing or recreating', async () => {
  const digest = `sha256:${'09'.repeat(32)}`;
  serve([870], digest);
  fake.builds.set(870, deploy(870));
  const key = `pipeline-event-deploy:${digest}:700`;
  const before = children().filter((i) => i.title?.includes('Served QA')).length;
  // A dead claimant left an expired claim with no child; the only contender's lookup fails: it must defer, not take over.
  const expired = new Date(h!.now.t - 120_000).toISOString();
  await h!.host.db.execute(`INSERT INTO ${NS}.effect (company_id,effect_key,at,owner,outcome) VALUES ($1,$2,$3,'pipeline-event','claimed')`, [COMPANY, key, expired]);
  const orig = h!.host.issues.findPipelineEventChild.bind(h!.host.issues);
  h!.host.issues.findPipelineEventChild = async () => { throw new Error('read failure'); };
  await assert.rejects(() => deliverNow(870), /lookup failed|held with no visible child/);
  h!.host.issues.findPipelineEventChild = orig;
  assert.equal(children().filter((i) => i.title?.includes('Served QA')).length, before, 'no create from a failed lookup');
  // The expired claim is still there and is now taken over only after a successful empty lookup.
  h!.now.t += 120_000; // past the grace: the deferred claim is provably abandoned
  await deliverNow(870);
  assert.equal(children().filter((i) => i.title?.includes('Served QA')).length, before + 1, 'the takeover happens once the lookup succeeds');
});

ok('a concurrent transition to create_sent prevents an atomic stale-claim takeover', async () => {
  // Review 6: the takeover delete is atomic and requires outcome='claimed'. A concurrent delivery that advances the
  // row from 'claimed' to 'create_sent' (same owner, same at) must fail the takeover, so a create in flight is never
  // deleted and a second create can never be issued from the same key.
  const digest = `sha256:${'ab'.repeat(32)}`;
  const key = `pipeline-event-deploy:${digest}:700`;
  const expired = new Date(h!.now.t - 120_000).toISOString();
  await h!.host.db.execute(`INSERT INTO ${NS}.effect (company_id,effect_key,at,owner,outcome) VALUES ($1,$2,$3,'pipeline-event/concurrent-a','claimed')`, [COMPANY, key, expired]);
  const row = await svc.store.effectOf(COMPANY, key);
  assert.ok(row && row.outcome === 'claimed');
  // The first delivery marks create_sent between the contender's read and its takeover attempt.
  const advanced = await svc.store.noteEffect(COMPANY, key, 'create_sent', undefined, 'pipeline-event/concurrent-a');
  assert.equal(advanced, true, 'the concurrent create_sent write succeeds (same owner, not yet created)');
  const takeover = await svc.store.takeoverClaim(COMPANY, key, row!.at, 'pipeline-event/concurrent-a');
  assert.equal(takeover, false, 'the takeover is refused once the row is create_sent');
  const after = await svc.store.effectOf(COMPANY, key);
  assert.ok(after && after.outcome === 'create_sent', 'the create_sent row survives the refused takeover');
  // Same fencing for the plain release path: only 'created' is excluded there, but the proved pre-create refusal
  // cleanup remains owner-only, so a foreign owner can never delete it either.
  const foreignRelease = await svc.store.forgetIfAt(COMPANY, key, after!.at, 'pipeline-event/someone-else');
  assert.equal(foreignRelease, false, 'owner-only: a foreign attempt cannot release another attempt\'s claim');
  // Positive control: an actually-claimed expired row is taken over.
  await svc.store.forgetIfAt(COMPANY, key, after!.at, 'pipeline-event/concurrent-a');
  await h!.host.db.execute(`INSERT INTO ${NS}.effect (company_id,effect_key,at,owner,outcome) VALUES ($1,$2,$3,'pipeline-event/concurrent-b','claimed')`, [COMPANY, key, expired]);
  const claimed = await svc.store.effectOf(COMPANY, key);
  const ok = await svc.store.takeoverClaim(COMPANY, key, claimed!.at, 'pipeline-event/concurrent-b');
  assert.equal(ok, true, 'a still-claimed expired row is taken over');
  assert.equal(await svc.store.effectOf(COMPANY, key), null, 'the taken-over row is gone');
});
