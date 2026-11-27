// ALRAA-3190: ado_pipeline_trigger_get, the read-only trigger settings of KippiOwl pipeline 140 (design ALRAA-3189; review of PR !395 iteration 1).
import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeAdo } from './fake-ado.ts';
import { AUTHOR_AGENT, baseConfig, COMPANY, makeHarness, OPERATOR_AGENT, REVIEWER_AGENT, type Harness } from './test-host.ts';
import { parseConfig } from '../src/config.ts';
import { NS } from '../src/namespace.ts';
import { Service } from '../src/service.ts';
import { makeToolRunner } from '../src/tools/index.ts';

const TOOL = 'ado_pipeline_trigger_get';
const COMMIT = '39be36757067a298d7d11bba03b57b223a23ea86';
const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const DEF_PATH = `/alroze/${PROJECT_ID}/_apis/build/definitions/140`;
const DEF_RE = /^GET \/alroze\/[^/]+\/_apis\/build\/definitions\/140$/;
const ITEMS_PATH = `/alroze/${PROJECT_ID}/_apis/git/repositories/KippiOwl/items`;
const ITEMS_RE = /^GET \/alroze\/[^/]+\/_apis\/git\/repositories\/KippiOwl\/items$/;
const ARGS = { pipelineId: 140, expectedRevision: 28, yamlCommit: COMMIT };
/** The PAT header of each identity, as the client sends it (`Basic base64(":" + pat)`). */
const basic = (pat: string): string => `Basic ${Buffer.from(`:${pat}`).toString('base64')}`;
const REVIEWER_AUTH = basic('reviewer-pat');
const AUTHOR_AUTH = basic('author-pat');

let fake: FakeAdo; let h: Harness | null; let svc: Service; let run: ReturnType<typeof makeToolRunner>;
test.before(async () => {
  // The fixed scope names the organization alroze and the project alroze-technologies; the fake must answer for them.
  fake = new FakeAdo(); fake.org = 'alroze'; fake.project = { id: '11111111-1111-4111-8111-111111111111', name: 'alroze-technologies' };
  await fake.start();
  h = await makeHarness(fake);
  if (h) { svc = new Service(h.host); run = makeToolRunner(svc, async () => 'Agent'); }
});
test.after(async () => { await h?.stop(); await fake.stop(); });

const skip = (t: { skip: (m: string) => void }): boolean => { if (!h) { t.skip('embedded Postgres not available'); return true; } return false; };
const ok = (name: string, fn: () => Promise<void>) => test(name, async (t) => { if (skip(t)) return; await fn(); });
let n = 0; const ctx = (agentId: string) => ({ agentId, runId: `e0000000-0000-4000-8000-${String(++n).padStart(12, '0')}`, companyId: COMPANY });
const call = (args: Record<string, unknown>, agentId = OPERATOR_AGENT) => run(TOOL, args, ctx(agentId));
const data = (r: { data?: unknown }) => r.data as Record<string, any>;
const gets = () => fake.calls.filter((c) => c.path === DEF_PATH || c.path === ITEMS_PATH);
/** Forgets the recorded outcome and admission of the approved read, so the next call reads again. */
const clearLedger = async () => { await h!.pg.execute(`DELETE FROM ${NS}.effect WHERE company_id=$1`, [COMPANY]); fake.calls.length = 0; };
async function waitFor(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(cond(), 'the condition was reached');
}

/** A definition whose continuous integration trigger overrides the YAML unless `triggers` says otherwise. */
const DEF = (over: Record<string, unknown> = {}, triggers?: Array<Record<string, unknown>>) => ({
  id: 140, name: 'KippiOwl staging build', path: '\\', queueStatus: 'enabled', revision: 28,
  queue: { id: 7, name: 'Hosted pool' }, process: { yamlFilename: 'azure-pipelines.yml', type: 2 },
  repository: { id: 'rk', name: 'KippiOwl', defaultBranch: 'refs/heads/main' },
  triggers: triggers ?? [{ triggerType: 'continuousIntegration', settingsSourceType: 1, branchFilters: ['+refs/heads/main'], batchChanges: true }],
  variableGroups: [{ name: 'vg-secret', variables: { API_TOKEN: { value: 'leaked-variable-value' } } }],
  variables: { SECRET: { value: 'leaked-variable-value' } },
  ...over,
});
const OVERRIDE_OFF = [{ triggerType: 'continuousIntegration', settingsSourceType: 2, branchFilters: ['+refs/heads/dev'], batchChanges: false }];

/** Each case starts with an empty ledger, no recorded calls, no failures and no fixtures. */
test.beforeEach(async () => {
  if (!h) return;
  fake.calls.length = 0; fake.failures.length = 0; fake.definitions.clear(); fake.files.clear(); fake.definitionGate = null;
  await h.pg.execute(`DELETE FROM ${NS}.effect WHERE company_id=$1`, [COMPANY]);
});

ok('override on: the definition filters and batch setting are effective; the YAML is not requested', async () => {
  fake.definitions.set(140, DEF());
  const r = await call(ARGS);
  assert.equal(r.error, undefined, JSON.stringify(r));
  const { utc, ...rest } = data(r);
  assert.match(utc, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(rest, {
    pipelineId: 140, definitionRevision: 28, queueStatus: 'enabled', ciOverride: 'on', source: 'definition',
    branchFilters: { include: ['refs/heads/main'], exclude: [] }, batchChanges: true, unknownReasons: [],
  });
  assert.equal(fake.calls.filter((c) => c.path === ITEMS_PATH).length, 0, 'no YAML read when the definition overrides it');
  assert.equal(fake.calls.filter((c) => c.path === DEF_PATH).length, 1, 'the definition is read once');
});

ok('override on: exclude entries are returned separately and an unsigned entry is unknown, never guessed', async () => {
  fake.definitions.set(140, DEF({}, [{ triggerType: 'continuousIntegration', settingsSourceType: 1, branchFilters: ['+refs/heads/main', '-refs/heads/wip'], batchChanges: false }]));
  const r = await call(ARGS);
  assert.deepEqual(data(r).branchFilters, { include: ['refs/heads/main'], exclude: ['refs/heads/wip'] });
  await clearLedger();
  fake.definitions.set(140, DEF({}, [{ triggerType: 'continuousIntegration', settingsSourceType: 1, branchFilters: ['refs/heads/main'], batchChanges: true }]));
  const bare = await call(ARGS);
  assert.equal(data(bare).branchFilters, 'unknown');
  assert.deepEqual(data(bare).unknownReasons, [{ branchFilters: 'unsigned_entry' }]);
});

ok('override off: the filters and batch setting come from the YAML at the approved commit, and the reader is fail-closed', async () => {
  fake.definitions.set(140, DEF({}, OVERRIDE_OFF));
  const cases: Array<{ yaml: string; include: string[]; exclude?: string[]; batch: boolean; source: string; paths?: boolean; reason?: string }> = [
    { yaml: 'trigger:\n  batch: true\n  branches:\n    include: [main]\n', include: ['refs/heads/main'], batch: true, source: 'yaml@39be367' },
    { yaml: 'trigger: none\n', include: [], batch: false, source: 'yaml@39be367' },
    { yaml: 'steps:\n  - script: echo hi\n', include: ['refs/heads/*'], batch: false, source: 'yaml@39be367' },
    { yaml: 'trigger:\n  - main\n  - release/*\n', include: ['refs/heads/main', 'refs/heads/release/*'], batch: false, source: 'yaml@39be367' },
    { yaml: 'trigger:\n  batch: true\n  paths:\n    include: [src/*]\n', include: ['refs/heads/*'], batch: true, source: 'yaml@39be367', paths: true },
    { yaml: 'trigger: &t\n  batch: true\n', include: [], batch: false, source: 'unknown', reason: 'yaml_anchor_or_tag' },
    { yaml: 'trigger:\n\tbatch: true\n', include: [], batch: false, source: 'unknown', reason: 'yaml_tab_indent' },
  ];
  for (const c of cases) {
    await clearLedger();
    fake.files.set('/azure-pipelines.yml', c.yaml);
    const r = await call(ARGS);
    assert.equal(r.error, undefined, `${JSON.stringify(c.yaml)} ${JSON.stringify(r)}`);
    const d = data(r);
    assert.equal(d.ciOverride, 'off');
    if (c.reason) {
      assert.equal(d.source, 'unknown');
      assert.equal(d.branchFilters, 'unknown'); assert.equal(d.batchChanges, 'unknown');
      assert.deepEqual(d.unknownReasons, [{ branchFilters: c.reason }, { batchChanges: c.reason }]);
    } else {
      assert.equal(d.source, c.source);
      assert.deepEqual(d.branchFilters, { include: c.include, exclude: c.exclude ?? [] });
      assert.equal(d.batchChanges, c.batch);
      assert.deepEqual(d.unknownReasons, []);
      assert.equal(d.pathFiltersPresent, c.paths === true, 'paths are reported as present or absent only');
    }
    const item = fake.calls.find((x) => x.path === ITEMS_PATH);
    assert.ok(item, 'the YAML is read once');
    assert.equal(item!.query.get('versionDescriptor.version'), COMMIT);
    assert.equal(item!.query.get('versionDescriptor.versionType'), 'commit');
    assert.equal(fake.calls.filter((x) => x.path === ITEMS_PATH).length, 1);
  }
});

ok('field absence: no CI trigger, a missing batch or branch field, and an unknown override state are unknown with a reason', async () => {
  fake.definitions.set(140, DEF({}, []));
  let r = await call(ARGS);
  assert.equal(data(r).ciOverride, 'unknown'); assert.equal(data(r).source, 'unknown');
  assert.equal(data(r).branchFilters, 'unknown'); assert.equal(data(r).batchChanges, 'unknown');
  assert.deepEqual(data(r).unknownReasons, [{ ciOverride: 'no_ci_trigger' }, { branchFilters: 'ci_override_unknown' }, { batchChanges: 'ci_override_unknown' }]);
  assert.equal(fake.calls.filter((c) => c.path === ITEMS_PATH).length, 0);

  await clearLedger();
  fake.definitions.set(140, DEF({}, [{ triggerType: 'continuousIntegration', settingsSourceType: 1, branchFilters: ['+refs/heads/main'] }]));
  r = await call(ARGS);
  assert.equal(data(r).batchChanges, 'unknown'); assert.deepEqual(data(r).unknownReasons, [{ batchChanges: 'absent' }]);
  assert.deepEqual(data(r).branchFilters, { include: ['refs/heads/main'], exclude: [] });

  await clearLedger();
  fake.definitions.set(140, DEF({}, [{ triggerType: 'continuousIntegration', settingsSourceType: 1, batchChanges: false }]));
  r = await call(ARGS);
  assert.equal(data(r).branchFilters, 'unknown'); assert.deepEqual(data(r).unknownReasons, [{ branchFilters: 'absent' }]);
  assert.equal(data(r).batchChanges, false);

  await clearLedger();
  fake.definitions.set(140, DEF({}, [{ triggerType: 'continuousIntegration', settingsSourceType: 7, batchChanges: false }]));
  r = await call(ARGS);
  assert.equal(data(r).ciOverride, 'unknown'); assert.deepEqual(data(r).unknownReasons[0], { ciOverride: 'settings_source_unknown' });
});

ok('field absence: a missing YAML file makes only the YAML fields unknown; the definition fields are still answered', async () => {
  fake.definitions.set(140, DEF({}, OVERRIDE_OFF));
  fake.fail(ITEMS_RE, 404, 1);
  const missing = await call(ARGS);
  assert.equal(missing.error, undefined, JSON.stringify(missing));
  const d = data(missing);
  assert.equal(d.definitionRevision, 28); assert.equal(d.queueStatus, 'enabled'); assert.equal(d.ciOverride, 'off'); assert.equal(d.source, 'unknown');
  assert.equal(d.branchFilters, 'unknown'); assert.equal(d.batchChanges, 'unknown');
  assert.deepEqual(d.unknownReasons, [{ branchFilters: 'yaml_not_found_or_forbidden' }, { batchChanges: 'yaml_not_found_or_forbidden' }]);
});

ok('provider refusals carry a stable code and a fixed message: a denied definition exposes no provider text and no data', async () => {
  fake.definitions.set(140, DEF());
  const leak = { message: 'Repository KippiOwl in alroze-technologies, pipeline 140 for someone@example.com at https://dev.azure.com/alroze/secret' };
  fake.fail(DEF_RE, 403, 1, undefined, leak);
  const denied = await call(ARGS);
  assert.equal(denied.error, 'not_found_or_forbidden', JSON.stringify(denied));
  assert.equal(denied.data, undefined);
  assert.doesNotMatch(JSON.stringify(denied), /KippiOwl|alroze|example|https?:|someone|secret|pipeline 140/);
  // A refused read consumes nothing: the next call reads again and succeeds.
  const again = await call(ARGS);
  assert.equal(again.error, undefined, JSON.stringify(again));

  // A failing YAML read refuses the whole call: no partial definition fields come back with it.
  await clearLedger();
  fake.definitions.set(140, DEF({}, OVERRIDE_OFF));
  fake.fail(ITEMS_RE, 500, 3, undefined, leak);
  const yamlDown = await call(ARGS);
  assert.equal(yamlDown.error, 'ado_unavailable', JSON.stringify(yamlDown));
  assert.equal(yamlDown.data, undefined);
  assert.doesNotMatch(JSON.stringify(yamlDown), /KippiOwl|alroze|example|https?:|someone|secret|pipeline 140/);
  const afterYamlFailure = await call(ARGS);
  assert.equal(afterYamlFailure.error, undefined, 'a refused read records no outcome');
});

ok('wrong target: every refusal is target_not_allowed and makes zero Azure DevOps calls', async () => {
  fake.definitions.set(140, DEF());
  const other = { ...ARGS };
  assert.equal((await call({ ...other, pipelineId: 141 })).error, 'target_not_allowed');
  assert.equal((await call({ ...other, project: 'other' })).error, 'target_not_allowed');
  assert.equal((await call({ ...other, yamlCommit: 'a'.repeat(40) })).error, 'target_not_allowed');
  assert.equal(fake.calls.length, 0, 'a refused target never reaches Azure DevOps');

  const original = h!.configs.get(COMPANY)!;
  h!.configs.set(COMPANY, parseConfig(baseConfig(fake, { organization: { name: 'acme' } })));
  try {
    assert.equal((await call(ARGS)).error, 'target_not_allowed');
  } finally { h!.configs.set(COMPANY, original); }
  assert.equal(fake.calls.length, 0);

  assert.equal((await call({ pipelineId: 140, yamlCommit: COMMIT })).error, 'bad_request');
  assert.equal((await call({ ...ARGS, yamlCommit: 'zz' })).error, 'bad_request');
  assert.equal(fake.calls.length, 0);
  // None of the refusals used the latch: the approved call still reads.
  assert.equal((await call(ARGS)).error, undefined);
});

ok('revision scope: only expectedRevision 28 is accepted; any other revision is refused with zero Azure DevOps calls, also after a mismatch', async () => {
  fake.definitions.set(140, DEF());
  for (const expectedRevision of [1, 27, 29]) {
    const r = await call({ ...ARGS, expectedRevision });
    assert.equal(r.error, 'target_not_allowed', `expectedRevision ${expectedRevision}`);
  }
  assert.equal(fake.calls.length, 0, 'no other revision reaches Azure DevOps');
  // The live revision moves on: the request stays at 28, so the approved read answers the mismatch.
  fake.definitions.set(140, DEF({ revision: 29 }));
  const mismatch = await call(ARGS);
  assert.equal(mismatch.error, 'revision_mismatch', JSON.stringify(mismatch));
  assert.equal(data(mismatch).observedRevision, 29);
  fake.calls.length = 0;
  for (const expectedRevision of [27, 29]) assert.equal((await call({ ...ARGS, expectedRevision })).error, 'target_not_allowed');
  assert.equal(fake.calls.length, 0, 'other revisions make no call after a mismatch either');
});

ok('revision mismatch: only utc and the two revisions come back; no queue state, triggers or YAML; the approved read is used up', async () => {
  fake.definitions.set(140, DEF({ revision: 29 }, OVERRIDE_OFF));
  fake.files.set('/azure-pipelines.yml', 'trigger: none\n');
  const r = await call(ARGS);
  assert.equal(r.error, 'revision_mismatch', JSON.stringify(r));
  assert.deepEqual(Object.keys(data(r)).sort(), ['expectedRevision', 'observedRevision', 'utc']);
  assert.deepEqual({ observedRevision: data(r).observedRevision, expectedRevision: data(r).expectedRevision }, { observedRevision: 29, expectedRevision: 28 });
  assert.doesNotMatch(JSON.stringify(r), /enabled|Hosted|ciOverride|branchFilters|triggers/);
  assert.equal(fake.calls.filter((c) => c.path === ITEMS_PATH).length, 0, 'no YAML read after a mismatch');
  assert.equal(fake.calls.filter((c) => c.path === DEF_PATH).length, 1);

  fake.calls.length = 0;
  const second = await call(ARGS);
  assert.equal(second.error, 'already_read'); assert.equal(data(second).outcome, 'revision_mismatch');
  assert.equal(fake.calls.length, 0, 'an answered expectedRevision makes no Azure DevOps call');
});

ok('one successful read: a second call returns already_read with zero Azure DevOps calls; a transport failure before an outcome does not consume the read', async () => {
  fake.definitions.set(140, DEF({}, OVERRIDE_OFF));
  fake.files.set('/azure-pipelines.yml', 'trigger: none\n');
  // The YAML read fails with a transport error after the definition was read: no outcome, so nothing is recorded.
  fake.fail(ITEMS_RE, 503, 3);
  const failed = await call(ARGS);
  assert.equal(failed.error, 'ado_unavailable', JSON.stringify(failed));
  fake.calls.length = 0;

  const ok1 = await call(ARGS);
  assert.equal(ok1.error, undefined, JSON.stringify(ok1));
  assert.equal(data(ok1).branchFilters.include.length, 0);

  fake.calls.length = 0;
  const second = await call(ARGS);
  assert.equal(second.error, 'already_read');
  assert.equal(data(second).outcome, 'success');
  assert.equal(data(second).utc, data(ok1).utc, 'the recorded UTC is the UTC of the answer');
  assert.equal(fake.calls.length, 0);
});

ok('overlapping calls: one read reaches Azure DevOps; the losing call makes no call; the outcome is durable', async () => {
  fake.definitions.set(140, DEF());
  let release!: () => void;
  fake.definitionGate = new Promise<void>((r) => { release = r; });
  let first: Promise<{ error?: string; data?: unknown }>;
  try {
    first = call(ARGS);
    await waitFor(() => fake.calls.some((c) => c.path === DEF_PATH));
    const second = await call(ARGS);
    assert.equal(second.error, 'read_in_progress', JSON.stringify(second));
    assert.equal(fake.calls.filter((c) => c.path === DEF_PATH).length, 1, 'the losing call made no Azure DevOps call');
  } finally {
    fake.definitionGate = null; release();
  }
  const r = await first!;
  assert.equal(r.error, undefined, JSON.stringify(r));
  assert.equal(fake.calls.filter((c) => c.path === DEF_PATH).length, 1);

  // Durable readback: one outcome row, its key carries the kind, its time is the UTC of the answer.
  const rows = await h!.pg.query<{ effect_key: string; at: Date | string }>(`SELECT effect_key, at FROM ${NS}.effect WHERE company_id=$1 AND effect_key LIKE $2`, [COMPANY, 'pipeline-trigger-get:140:28:outcome:%']);
  assert.deepEqual(rows.map((x) => x.effect_key), ['pipeline-trigger-get:140:28:outcome:success']);
  const later = await call(ARGS);
  assert.equal(later.error, 'already_read');
  assert.equal(data(later).outcome, 'success');
  assert.equal(data(later).utc, data(r).utc);
  assert.equal(fake.calls.filter((c) => c.path === DEF_PATH).length, 1);
});

/** Replaces the store's `once` for the terminal outcome key, for the duration of `fn`. */
async function withOutcomeFault(fault: (original: () => Promise<boolean>) => Promise<boolean>, fn: () => Promise<void>): Promise<void> {
  const original = svc.store.once.bind(svc.store);
  svc.store.once = async (companyId: string, key: string, nowIso: string) => {
    if (key.includes(':outcome:')) return fault(() => original(companyId, key, nowIso));
    return original(companyId, key, nowIso);
  };
  try { await fn(); } finally { svc.store.once = original; }
}

ok('an outcome write that fails with no durable row returns no data and keeps the admission closed: no second definition GET', async () => {
  fake.definitions.set(140, DEF());
  await withOutcomeFault(async () => { throw new Error('database write refused'); }, async () => {
    const failed = await call(ARGS);
    assert.equal(failed.error, 'outcome_unconfirmed', JSON.stringify(failed));
    assert.equal(failed.data, undefined, 'no answer is returned without a durable outcome');
  });
  const next = await call(ARGS);
  assert.equal(next.error, 'read_in_progress', JSON.stringify(next));
  assert.equal(gets().length, 1, 'the definition was read once and never again');
});

ok('an unacknowledged terminal write (the acknowledgment is lost, the row commits) keeps the admission closed and the outcome is readable', async () => {
  fake.definitions.set(140, DEF());
  await withOutcomeFault(async (write) => { await write(); throw new Error('host database call timed out'); }, async () => {
    const first = await call(ARGS);
    assert.equal(first.error, undefined, JSON.stringify(first));
    assert.equal(data(first).ciOverride, 'on');
  });
  const again = await call(ARGS);
  assert.equal(again.error, 'already_read', JSON.stringify(again));
  assert.equal(data(again).outcome, 'success');
  assert.equal(data(again).utc, data(await call(ARGS)).utc);
  assert.equal(gets().length, 1, 'one definition GET in total');
});

ok('an unacknowledged terminal write that commits late: a concurrent call cannot take the admission and the durable outcome is read back later', async () => {
  fake.definitions.set(140, DEF());
  let commit: () => void = () => {};
  const gate = new Promise<void>((r) => { commit = r; });
  let late: Promise<boolean> | undefined;
  await withOutcomeFault((write) => { late = gate.then(write); late.catch(() => {}); throw new Error('host database call timed out'); }, async () => {
    const first = await call(ARGS);
    assert.equal(first.error, 'outcome_unconfirmed', JSON.stringify(first));
    assert.equal(first.data, undefined);
    const during = await call(ARGS); // the write is still in flight: the admission is held, no GET
    assert.equal(during.error, 'read_in_progress', JSON.stringify(during));
    assert.equal(gets().length, 1);
  });
  commit(); await late;
  const after = await call(ARGS);
  assert.equal(after.error, 'already_read', JSON.stringify(after));
  assert.equal(data(after).outcome, 'success');
  assert.equal(gets().length, 1, 'no second definition GET at any point');
});

ok('read identity: an authentication or rate-limit refusal of the reviewer identity never reaches the author identity', async () => {
  fake.definitions.set(140, DEF());
  fake.fail(DEF_RE, 401, 1);
  const refused = await call(ARGS);
  assert.equal(refused.error, 'ado_auth', JSON.stringify(refused));
  assert.equal(fake.calls.filter((c) => c.path === DEF_PATH).length, 1, 'one GET, no fallback');
  assert.ok(fake.calls.every((c) => c.auth === REVIEWER_AUTH), 'only the reviewer identity was used');
  assert.ok(fake.calls.every((c) => c.auth !== AUTHOR_AUTH), 'the author identity was not used');

  fake.calls.length = 0;
  // Three 429 answers: the client's own idempotent GET retry runs, then the refusal stands. The reviewer identity is parked; the clock moves past the park.
  fake.fail(DEF_RE, 429, 3, { 'retry-after': '1' });
  const limited = await call(ARGS);
  assert.equal(limited.error, 'ado_rate_limited', JSON.stringify(limited));
  assert.equal(fake.calls.filter((c) => c.path === DEF_PATH).length, 3, 'the client retries its own GET and nothing else');
  assert.ok(fake.calls.every((c) => c.auth === REVIEWER_AUTH), 'the rate-limited reads used only the reviewer identity');
  h!.now.t += 3_600_000;

  // Neither refusal recorded an outcome: the approved read is still available.
  const after = await call(ARGS);
  assert.equal(after.error, undefined, JSON.stringify(after));
});

ok('read-only proof: every Azure DevOps request made by the tool is a GET of the definition or of the approved YAML file', async () => {
  // The call log is kept across the scenarios; only the ledger rows are cleared between them.
  const forgetLedger = () => h!.pg.execute(`DELETE FROM ${NS}.effect WHERE company_id=$1`, [COMPANY]);
  fake.definitions.set(140, DEF());
  fake.files.set('/azure-pipelines.yml', 'trigger: none\n');
  await call(ARGS);
  await forgetLedger();
  fake.definitions.set(140, DEF({}, OVERRIDE_OFF));
  await call(ARGS);
  await forgetLedger();
  fake.definitions.set(140, DEF({ revision: 29 }));
  await call(ARGS);
  // The Entra token endpoint is authentication, not Azure DevOps; it is excluded explicitly so the proof does not depend on a cached token.
  const api = fake.calls.filter((c) => !/\/oauth2\//.test(c.path));
  assert.ok(api.length >= 3, 'the scenarios reached Azure DevOps');
  for (const c of api) {
    assert.equal(c.method, 'GET', `${c.method} ${c.path}`);
    assert.ok(c.path === DEF_PATH || c.path === ITEMS_PATH, `unexpected request ${c.path}`);
    assert.doesNotMatch(c.path, /\/runs|\/policy|\/approvals|\/pushes/);
  }
});

ok('roles and leaks: only operators may call it; variables, variable groups, YAML text and identities never appear in a result', async () => {
  fake.definitions.set(140, DEF({}, OVERRIDE_OFF));
  fake.files.set('/azure-pipelines.yml', 'trigger: none\nvariables:\n  - name: SECRET\n    value: leaked-variable-value\n');
  for (const agent of [AUTHOR_AGENT, REVIEWER_AGENT]) {
    const denied = await call(ARGS, agent);
    assert.equal(denied.error, 'role_denied', agent);
  }
  assert.equal(fake.calls.length, 0);
  const r = await call(ARGS);
  assert.equal(r.error, undefined, JSON.stringify(r));
  const text = JSON.stringify(r);
  assert.doesNotMatch(text, /leaked|vg-secret|API_TOKEN|SECRET|azure-pipelines|Hosted|KippiOwl|alroze|https?:\/\/|[\w.+-]+@[\w-]+\.\w+/); // yaml@<sha7> is the documented source label, not an address
});

ok('audit: a denied caller is audited before the handler, with its code, no Azure DevOps call and no filter content', async () => {
  fake.definitions.set(140, DEF());
  await h!.pg.execute(`DELETE FROM ${NS}.audit WHERE company_id=$1`, [COMPANY]);
  const denied = await call(ARGS, AUTHOR_AGENT);
  assert.equal(denied.error, 'role_denied');
  assert.equal(fake.calls.length, 0);
  const rows = await h!.pg.query<{ outcome: string; actor_agent_id: string }>(`SELECT outcome, actor_agent_id FROM ${NS}.audit WHERE action=$1 AND company_id=$2`, [TOOL, COMPANY]);
  assert.deepEqual(rows.map((r) => r.outcome), ['refused:role_denied']);
  assert.equal(rows[0]!.actor_agent_id, AUTHOR_AGENT);
});

ok('audit: every outcome, refusals included, is written with its code and the revision observed (no filter content)', async () => {
  fake.definitions.set(140, DEF());
  await h!.pg.execute(`DELETE FROM ${NS}.audit WHERE company_id=$1`, [COMPANY]);
  await call({ ...ARGS, pipelineId: 141 });
  await call(ARGS);
  await call(ARGS);
  const rows = await h!.pg.query<{ outcome: string; target: Record<string, unknown>; detail: Record<string, unknown> | null }>(`SELECT outcome,target,detail FROM ${NS}.audit WHERE action=$1 AND company_id=$2`, [TOOL, COMPANY]);
  assert.deepEqual(rows.map((r) => r.outcome).sort(), ['already_read', 'ok', 'refused:target_not_allowed']);
  assert.doesNotMatch(JSON.stringify(rows), /branchFilters|leaked|refs\/heads|azure-pipelines/);
  assert.equal(rows.find((r) => r.outcome === 'ok')!.detail?.revisionObserved, 28);
});

ok('override off, but the definition names another repository or none: the YAML is not read from KippiOwl; only YAML fields are unknown', async () => {
  for (const repository of [{ id: 'rw', name: 'widgets' }, undefined]) {
    await clearLedger();
    fake.definitions.set(140, DEF({ repository }, OVERRIDE_OFF));
    fake.files.set('/azure-pipelines.yml', 'trigger: none\n');
    const r = await call(ARGS);
    assert.equal(r.error, undefined, JSON.stringify(r));
    assert.equal(data(r).branchFilters, 'unknown');
    assert.deepEqual(data(r).unknownReasons, [{ branchFilters: repository ? 'definition_repository_mismatch' : 'definition_repository_absent' }, { batchChanges: repository ? 'definition_repository_mismatch' : 'definition_repository_absent' }]);
    assert.equal(fake.calls.filter((c) => c.path === ITEMS_PATH).length, 0, 'no YAML request for a definition that is not in KippiOwl');
  }
});
