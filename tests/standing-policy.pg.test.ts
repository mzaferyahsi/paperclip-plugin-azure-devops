// Standing approval (ALRAA-3117) through the real gate, engine and ledger. A proposal only approves and claims a slot and a pipeline lease; the worker's
// settle applies it. ADO reads come from a scripted port (or a stub admin API for the real port); the queue goes to the fake Azure DevOps.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { FakeAdo } from './fake-ado.ts';
import { addIssue, makeHarness, COMPANY, type Harness, type TestIssue } from './test-host.ts';
import { Service } from '../src/service.ts';
import { makeToolRunner, settleApprovedActions } from '../src/tools/index.ts';
import { parseConfig, type Config } from '../src/config.ts';
import { NS } from '../src/namespace.ts';
import { standingHooks, standingPort, reconcileStanding, applyStandingAction, type StandingPort } from '../src/standing/engine.ts';
import { deployTargetsOf } from '../src/standing/model.ts';
import { StandingStore } from '../src/standing/store.ts';
import { runBody } from '../src/ado/api.ts';
import { REPO, DIGEST, COMMIT, PROJECT, PROPOSER, U, AUTHOR_ID, rawConfig } from './bundle-helpers.ts';
import type { RunFacts } from '../src/bundle/model.ts';
import type { RunCtx, ToolOut } from '../src/tools/common.ts';

const OP = U(11);
const GRANT_ISSUE = U(900);
const POLICY = 'kippiowl-staging-standing';
const OTHER = 'b'.repeat(40);

let fake: FakeAdo; let h: Harness | null; let svc: Service; let run: ReturnType<typeof makeToolRunner>; let issue: TestIssue;
const skip = (t: { skip: (m: string) => void }) => { if (!h) { t.skip('embedded Postgres not available'); return true; } return false; };

/** An expanded pipeline with one deployment job per environment name, as the preview returns it. */
const yamlOf = (envs: string[]): string => ['jobs:', ...envs.map((e, i) => `- deployment: d${i}\n  environment: ${e}`)].join('\n') + '\n';
class StandingFake implements StandingPort {
  runs = new Map<number, RunFacts>(); files = new Map<number, Record<string, string> | null>();
  main: { contains: boolean; behind: number } | null = { contains: true, behind: 0 };
  envs: string[] | null = ['kippiowl-staging']; defRev: number | null = 3; envId: number | null = 7;
  async authorId() { return AUTHOR_ID; }
  async mainState() { if (!this.main) throw new Error('down'); return this.main; }
  async run(id: number) { return this.runs.get(id) ?? null; }
  async provenance(id: number) { return this.files.get(id) ?? null; }
  async pipelineRevision() { return this.defRev; }
  async preview(_id: number, _inputs: unknown, pinned: number) { return this.envs === null || pinned !== 3 ? null : yamlOf(this.envs); }
  async environmentId() { return this.envId; }
  buildOk(id = 500) {
    this.runs.set(id, { id, definitionId: 140, status: 'completed', result: 'succeeded', sourceVersion: COMMIT, sourceBranch: 'refs/heads/main', reason: 'manual', requestedForId: AUTHOR_ID, requestedById: AUTHOR_ID, queueTime: null, templateParameters: {}, variables: {}, resources: { repositories: {}, extra: [] } });
    this.files.set(id, { 'image-reference.txt': `${REPO}@${DIGEST}\n`, 'source-commit.txt': `${COMMIT}\n`, 'build-id.txt': `${id}\n` });
  }
}
const port = new StandingFake();
const realPort = standingHooks.port;

function cfgOf(enabled = true, sa: Record<string, unknown> = {}): Config {
  const raw = rawConfig() as Record<string, any>;
  raw.roles.operatorAgentIds = [PROPOSER, OP];
  raw.projects[0].name = 'alroze-technologies';
  raw.platformAdmin.deployApproval.standingApproval = {
    enabled, policyId: POLICY, grantRef: 'ALRAA-3112#doc-rev-7', grantIssueId: GRANT_ISSUE, projectId: PROJECT, buildPipelineId: 140, deployPipelineId: 138,
    environment: 'kippiowl-staging', environmentId: 7, proposerAgentIds: [PROPOSER], approverUserIds: ['user-1'], notBefore: iso(-5, '00:00:00'), expiresAt: iso(25, '00:00:00'),
    maxCommitsBehind: 5, maxRunsPerDay: 5, ...sa,
  };
  return parseConfig(raw);
}
/** The same organisation and project, with no standing block at all: what a rollback that removes the block delivers. */
function cfgWithoutBlock(): Config {
  const raw = rawConfig() as Record<string, any>;
  raw.roles.operatorAgentIds = [PROPOSER, OP];
  raw.projects[0].name = 'alroze-technologies';
  delete raw.platformAdmin.deployApproval.standingApproval;
  return parseConfig(raw);
}

const cards: Array<{ humanOnly?: boolean; prompt: string; issueId: string }> = [];
test.before(async () => {
  fake = await new FakeAdo().start(); h = await makeHarness(fake);
  if (h) {
    svc = new Service(h.host); run = makeToolRunner(svc, async () => 'Agent');
    // Wrap once: every confirmation card is recorded with its humanOnly flag and issue.
    const real = h.host.issues.requestConfirmation;
    h.host.issues.requestConfirmation = async (c, i, x) => { cards.push({ humanOnly: x.humanOnly, prompt: x.prompt, issueId: i }); return real(c, i, x); };
  }
});
test.after(async () => { standingHooks.port = realPort; await h?.stop(); await fake.stop(); });
test.beforeEach(async () => {
  if (!h) return;
  for (const t of ['standing_policy_match', 'standing_policy_revision', 'standing_policy_slot', 'standing_policy_lease', 'standing_policy_generation', 'action', 'audit']) await h.pg.execute(`DELETE FROM ${NS}.${t}`);
  h.issues.clear(); h.interactions.clear(); cards.length = 0; fake.calls.length = 0; fake.failures.length = 0; h.now.t = Date.parse(iso(0, '12:00:00'));
  h.configs.set(COMPANY, cfgOf());
  port.main = { contains: true, behind: 0 }; port.envs = ['kippiowl-staging']; port.defRev = 3; port.envId = 7; port.runs.clear(); port.files.clear(); port.buildOk(500);
  standingHooks.port = () => port;
  issue = addIssue(h, 'ALRAA-3117', { status: 'in_progress', assigneeAgentId: PROPOSER });
});

let n = 0;
const ctx = (agentId = PROPOSER): RunCtx => ({ companyId: COMPANY, agentId, runId: `f0000000-0000-4000-8000-${String(++n).padStart(12, '0')}` });
// Each proposal happens a second later, so the rows have distinct times and lists come out in order.
const propose = (args: Record<string, unknown>, agent = PROPOSER) => { h!.now.t += 1000; return run('ado_pipeline_run_create', { issueId: issue.id, reason: 'staging', branch: 'main', commit: COMMIT, ...args }, ctx(agent)); };
const run140 = (agent = PROPOSER) => propose({ pipelineId: 140 }, agent);
const run138 = (params: Record<string, string> = {}) => propose({ pipelineId: 138, parameters: { imageReference: `${REPO}@${DIGEST}`, sourceCommit: COMMIT, buildId: '500', ...params } });
/** The worker's settle tick: applies every approved standing action. The clock moves on, so its rows sort after the approval rows. */
const settle = () => { h!.now.t += 500; return settleApprovedActions(svc, run); };
/** Every POST that reached the fake, including scripted failures. */
const queued = () => fake.calls.filter((c) => c.method === 'POST' && /\/pipelines\/\d+\/runs$/.test(c.path)).length;
/**
 * Fixtures are anchored to the real UTC day (ALRAA-3117 iteration 4): the dispatch statement judges the window and the UTC day on the database clock, which runs in
 * real time. `utcDay(k)` is the day k days from today, and `iso(k, hms)` a UTC instant on it.
 */
const utcDay = (k: number): string => new Date(Date.now() + k * 86400_000).toISOString().slice(0, 10);
const iso = (k: number, hms: string): string => `${utcDay(k)}T${hms}Z`;
const sleepUntil = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, Math.max(0, ms - Date.now())));
const matches = () => h!.pg.query<{ outcome: string; refusal_code: string | null; pipeline_id: number; revision: number | null; action_id: string | null }>(`SELECT outcome,refusal_code,pipeline_id,revision,action_id FROM ${NS}.standing_policy_match ORDER BY seq`);
const actions = () => h!.pg.query<{ id: string; status: string; gate_mode: string; result: Record<string, unknown> | null; args_redacted: Record<string, unknown> }>(`SELECT id,status,gate_mode,result,args_redacted FROM ${NS}.action WHERE gate_mode='standing_policy' ORDER BY created_at, id`);
const audits = (outcome: string) => h!.pg.query<{ target: Record<string, unknown> }>(`SELECT target FROM ${NS}.audit WHERE outcome=$1`, [outcome]);
const revisions = () => h!.pg.query<{ revision: number; state: string; approved_by_user_id: string | null }>(`SELECT revision,state,approved_by_user_id FROM ${NS}.standing_policy_revision WHERE policy_id=$1 ORDER BY revision`, [POLICY]);
const activationCards = () => cards.filter((c) => /Activate standing approval/.test(c.prompt));
/** The card the last proposal posted, accepted by `user` (or an agent). */
function answerLastCard(o: { user?: string | null; agent?: string | null; outcome?: 'accepted' | 'rejected' } = {}) {
  const c = [...h!.interactions.values()].filter((x) => /Activate standing approval/.test(x.prompt)).pop()!;
  c.status = 'answered'; c.outcome = o.outcome ?? 'accepted'; c.resolvedByUserId = o.user === undefined ? 'user-1' : o.user; c.resolvedByAgentId = o.agent ?? null;
}
/** Propose once (the card appears) and answer it as a listed person. The next proposal is the standing one. */
async function activate() {
  const first = await run140();
  assert.match(String(first.content), /confirm|approval|card/i);
  answerLastCard();
}

test('off by default: a protected run keeps the approver route, and no standing row, revision or card exists', async t => {
  if (skip(t)) return;
  h!.configs.set(COMPANY, cfgOf(false));
  const r = await run140();
  assert.equal(r.error, undefined, JSON.stringify(r));
  await settle();
  assert.equal(queued(), 0, 'nothing queued');
  assert.equal((await matches()).length, 0); assert.equal((await revisions()).length, 0);
  assert.equal(activationCards().length, 0, 'no activation card');
});

test('activation: the first in-scope proposal posts one human-only card on the grant issue, and nothing is approved by it', async t => {
  if (skip(t)) return;
  const r = await run140();
  assert.equal(r.error, undefined, JSON.stringify(r));
  const act = activationCards();
  assert.equal(act.length, 1); assert.equal(act[0]!.humanOnly, true); assert.equal(act[0]!.issueId, GRANT_ISSUE);
  assert.deepEqual((await revisions()).map((x) => [x.revision, x.state]), [[1, 'pending']]);
  assert.deepEqual((await matches()).map((m) => [m.outcome, m.refusal_code]), [['refused', 'activation_requested']]);
  await run140(); // a repeat while pending reuses the card
  assert.equal(activationCards().length, 1, 'no second card for the same configuration');
});

test('an activation accepted by an agent, or by a person who is not listed, never activates', async t => {
  if (skip(t)) return;
  await run140(); answerLastCard({ agent: OP, user: null });
  await run140();
  assert.deepEqual((await revisions()).map((x) => [x.revision, x.state]), [[1, 'pending'], [2, 'rejected']]);
  await settle();
  assert.equal(queued(), 0);
  assert.equal((await matches()).at(-1)!.refusal_code, 'activation_rejected');
  h!.configs.set(COMPANY, cfgOf(true, { maxRunsPerDay: 4 }));
  await run140(); answerLastCard({ user: 'user-9' });
  await run140();
  assert.equal((await revisions()).at(-1)!.state, 'rejected');
  await settle();
  assert.equal(queued(), 0);
});

test('a card accepted by a listed person activates a revision: 140 is approved, then the worker applies it with no card', async t => {
  if (skip(t)) return;
  await activate();
  const r = await run140();
  assert.equal(r.error, undefined, JSON.stringify(r));
  assert.match(String(r.content), /Standing approval granted/);
  assert.equal(queued(), 0, 'a proposal queues nothing');
  assert.equal(activationCards().length, 1, 'no card for the approved run');
  assert.deepEqual((await revisions()).map((x) => [x.revision, x.state, x.approved_by_user_id]), [[1, 'pending', null], [2, 'active', 'user-1']]);
  assert.deepEqual((await actions()).map((a) => [a.status, a.gate_mode]), [['approved', 'standing_policy']]);
  await settle();
  assert.equal(queued(), 1, 'the worker queued one run');
  const act = await h!.pg.query<{ status: string; approved_by_policy_id: string; approved_by_policy_revision: number }>(`SELECT status,approved_by_policy_id,approved_by_policy_revision FROM ${NS}.action WHERE gate_mode='standing_policy'`);
  assert.deepEqual(act.map((a) => [a.status, a.approved_by_policy_id, a.approved_by_policy_revision]), [['applied', POLICY, 2]]);
  assert.deepEqual((await matches()).map((m) => [m.outcome, m.refusal_code]), [['refused', 'activation_requested'], ['approved', null], ['uncertain', 'queue_started'], ['applied', null]]);
  assert.equal((await audits('standing:applied')).length, 1);
  const q = fake.calls.find((c) => c.method === 'POST' && /\/pipelines\/140\/runs$/.test(c.path))!;
  assert.equal(q.query.get('pipelineVersion'), '3', 'the queue is pinned to the pipeline version the approval checked');
  assert.equal((await audits('standing:approved')).length, 1);
  assert.ok(h!.issues.get(issue.id)!.comments.some((c) => /applied to pipeline 140/.test(c)), 'the receipt is commented on the issue');
  const lease = await h!.pg.query(`SELECT 1 FROM ${NS}.standing_policy_lease`);
  assert.equal(lease.length, 0, 'the pipeline lease is released once the run is queued');
});

test('138 is approved with verified provenance and applied; provenance naming another digest is refused at proposal and queues nothing', async t => {
  if (skip(t)) return;
  await activate(); await run140(); await settle();
  assert.equal(queued(), 1);
  port.files.clear(); port.buildOk(500);
  const ok = await run138();
  assert.match(String(ok.content), /Standing approval granted/, JSON.stringify(ok));
  await settle();
  assert.equal(queued(), 2, 'the 140 and the 138 run');
  port.buildOk(501);
  port.files.set(501, { 'image-reference.txt': `${REPO}@sha256:${'e'.repeat(64)}\n`, 'source-commit.txt': `${COMMIT}\n`, 'build-id.txt': '501\n' });
  h!.now.t += 60_000;
  await run138({ buildId: '501' });
  await settle();
  assert.equal(queued(), 2, 'refused: nothing queued');
  assert.equal((await matches()).at(-1)!.refusal_code, 'provenance_reference_mismatch');
});

test('a commit that is not in main is refused at proposal and falls through to the approver route, unchanged', async t => {
  if (skip(t)) return;
  await activate();
  port.main = { contains: false, behind: 0 };
  const r = await run140();
  assert.equal(r.error, undefined, JSON.stringify(r));
  await settle();
  assert.equal(queued(), 0);
  assert.equal((await matches()).at(-1)!.refusal_code, 'commit_not_in_main');
  assert.equal(activationCards().length, 1, 'the revision stays active; no new card');
});

test('a production pipeline in the same project is refused and never approved by the standing route', async t => {
  if (skip(t)) return;
  await activate();
  await propose({ pipelineId: 999 });
  await settle();
  assert.equal(queued(), 0);
  assert.equal((await matches()).at(-1)!.refusal_code, 'pipeline_out_of_scope');
});

test('an operator who is not a proposer cannot use the standing route; the refusal names the policy and its revision', async t => {
  if (skip(t)) return;
  await run140(OP);
  assert.equal(activationCards().length, 0);
  assert.equal((await matches()).at(-1)!.refusal_code, 'not_proposer');
  const a = await audits('standing:refused:not_proposer');
  assert.equal(a.length, 1);
  assert.equal(a[0]!.target.policyId, POLICY);
  assert.ok('configHash' in a[0]!.target, 'the audit carries the config hash');
  assert.equal(queued(), 0);
});

test('a proposal with no bound issue is refused (no_issue) and leaves no standing action', async t => {
  if (skip(t)) return;
  await activate();
  h!.issues.get(issue.id)!.status = 'done';
  await run140();
  assert.equal((await matches()).at(-1)!.refusal_code, 'no_issue');
  assert.equal((await actions()).length, 0);
});

test('the daily cap is claimed at proposal: the second run of the UTC day is refused as rate_limit and nothing is queued by it', async t => {
  if (skip(t)) return;
  h!.configs.set(COMPANY, cfgOf(true, { maxRunsPerDay: 1 }));
  await activate();
  await run140(); await settle();
  assert.equal(queued(), 1);
  h!.now.t += 60_000;
  await run140(); await settle();
  assert.equal(queued(), 1, 'second run is refused');
  assert.equal((await matches()).at(-1)!.refusal_code, 'rate_limit');
});

test('two proposals at the same time cannot both take the last daily slot', async t => {
  if (skip(t)) return;
  h!.configs.set(COMPANY, cfgOf(true, { maxRunsPerDay: 1 }));
  await activate();
  await Promise.all([run140(), run138()]);
  assert.equal((await actions()).filter((a) => a.status === 'approved').length, 1, 'exactly one approval');
  assert.ok((await matches()).some((m) => m.refusal_code === 'rate_limit'), 'the other is refused as rate_limit');
  await settle();
  assert.equal(queued(), 1);
});

test('two proposals for the same pipeline at the same time: at most one is approved, and one run is queued', async t => {
  if (skip(t)) return;
  await activate();
  await Promise.all([run140(), run140()]);
  assert.equal((await actions()).filter((a) => a.status === 'approved').length, 1, 'the pipeline lease admits one');
  await settle();
  assert.equal(queued(), 1);
});

test('a fresh approved lease on the pipeline refuses (open_action); a stale one is taken over', async t => {
  if (skip(t)) return;
  await activate();
  await h!.pg.execute(`INSERT INTO ${NS}.standing_policy_lease (company_id,pipeline_id,action_id,state,claimed_at) VALUES ($1,140,$2,'approved',$3::timestamptz)`, [COMPANY, randomUUID(), new Date(h!.now.t - 60_000).toISOString()]);
  await run140();
  assert.equal((await matches()).at(-1)!.refusal_code, 'open_action');
  h!.now.t += 2 * 3600_000; // the held approval is older than an action lifetime: it can no longer be applied, so it is taken over
  await run140();
  assert.equal((await actions()).filter((a) => a.status === 'approved').length, 1);
  await settle();
  assert.equal(queued(), 1);
});

test('expiry between approval and apply: the window closes first, so the worker refuses and queues nothing', async t => {
  if (skip(t)) return;
  h!.configs.set(COMPANY, cfgOf(true, { expiresAt: iso(0, '12:30:00') }));
  await activate();
  await run140();
  assert.equal((await actions())[0]!.status, 'approved');
  h!.now.t = Date.parse(iso(0, '12:45:00'));
  await settle();
  assert.equal(queued(), 0);
  assert.equal((await actions())[0]!.status, 'failed');
  assert.equal((await matches()).at(-1)!.refusal_code, 'expired');
});

test('revocation between approval and apply: the worker refuses and queues nothing', async t => {
  if (skip(t)) return;
  await activate();
  await run140();
  h!.configs.set(COMPANY, cfgOf(false));
  await reconcileStanding(svc, h!.host, COMPANY);
  assert.equal((await revisions()).at(-1)!.state, 'revoked');
  await settle();
  assert.equal(queued(), 0);
  assert.equal((await matches()).at(-1)!.refusal_code, 'no_active_revision');
});

test('disable, then enable again with no proposal in between: the grant is not revived, a new card is posted, the old approval is refused', async t => {
  if (skip(t)) return;
  await activate();
  await run140();                              // approved under revision 2
  h!.configs.set(COMPANY, cfgOf(false));
  await reconcileStanding(svc, h!.host, COMPANY); // the configuration-change hook, with no proposal
  h!.configs.set(COMPANY, cfgOf(true));          // switched back on
  assert.equal((await revisions()).at(-1)!.state, 'revoked');
  const again = await run140();
  assert.equal(activationCards().length, 2, 'a new activation card, not a revived grant');
  assert.doesNotMatch(String(again.content), /Standing approval granted/);
  await settle();
  assert.equal(queued(), 0, 'the old approval never applies');
});

test('the read tool reports in force only while the policy is switched on', async t => {
  if (skip(t)) return;
  await activate();
  await run140(); await settle();
  const on = await run('ado_standing_policy_get', {}, ctx(PROPOSER));
  assert.equal(on.error, undefined, JSON.stringify(on));
  const data = on.data as { inForce: boolean; latestRevision: { revision: number; state: string }; recentMatches: unknown[]; scope: { approverUserIds: number; projectName: string } };
  assert.equal(data.inForce, true);
  assert.equal(data.latestRevision.revision, 2);
  assert.ok(data.recentMatches.length >= 1);
  assert.equal(data.scope.approverUserIds, 1, 'the count of approvers, not their ids');
  h!.configs.set(COMPANY, cfgOf(false));
  const off = await run('ado_standing_policy_get', {}, ctx(PROPOSER));
  assert.equal((off.data as { inForce: boolean }).inForce, false, 'switched off: not in force even though the row is still active');
});

test('138: a definition edited between approval and apply is refused (definition_changed)', async t => {
  if (skip(t)) return;
  await activate(); await run140(); await settle();
  await run138();
  port.defRev = 4;
  await settle();
  assert.equal(queued(), 1, 'only the 140 run was queued');
  assert.equal((await matches()).at(-1)!.refusal_code, 'definition_changed');
});

test('138: a deploy environment that changed between approval and apply is refused (environment_mismatch)', async t => {
  if (skip(t)) return;
  await activate(); await run140(); await settle();
  await run138();
  port.envs = ['kippiowl-prod'];
  await settle();
  assert.equal(queued(), 1);
  assert.equal((await matches()).at(-1)!.refusal_code, 'environment_mismatch');
});

test('a definite refusal by Azure DevOps (4xx) fails the action, releases the lease, and a later proposal is applied', async t => {
  if (skip(t)) return;
  await activate();
  fake.fail(/pipelines\/140\/runs$/, 400, 1);
  await run140(); await settle();
  assert.equal((await actions())[0]!.status, 'failed');
  assert.equal((await matches()).at(-1)!.outcome, 'failed');
  assert.equal((await h!.pg.query(`SELECT 1 FROM ${NS}.standing_policy_lease`)).length, 0, 'lease released on a definite refusal');
  h!.now.t += 60_000;
  await run140(); await settle();
  assert.equal(queued(), 2, 'one refused attempt and one applied run');
  assert.equal((await actions()).at(-1)!.status, 'applied');
});

test('an uncertain queue answer (5xx) is never retried: the lease stays uncertain and the pipeline refuses further standing runs', async t => {
  if (skip(t)) return;
  await activate();
  fake.fail(/pipelines\/140\/runs$/, 503, 1);
  await run140(); await settle();
  assert.equal((await actions())[0]!.status, 'failed');
  assert.equal((await actions())[0]!.result?.error, 'queue_uncertain');
  assert.equal((await matches()).at(-1)!.outcome, 'uncertain');
  const lease = await h!.pg.query<{ state: string }>(`SELECT state FROM ${NS}.standing_policy_lease`);
  assert.deepEqual(lease.map((x) => x.state), ['uncertain'], 'the lease is kept');
  h!.now.t += 60_000;
  await run140(); await settle();
  assert.equal((await matches()).at(-1)!.refusal_code, 'open_action');
  assert.equal(queued(), 1, 'no second queue call');
});

test('the preview is made with the queue inputs at the pinned version: a commit that expands to another environment is refused, and the preview body is the queue body', async t => {
  if (skip(t)) return;
  const previews: Array<{ id: number; body: any; version: number }> = [];
  const admin = { getBuildDefinition: async () => ({ repository: { id: 'r1' } }), commitVsBranch: async () => ({ ahead: 0, behind: 0 }),
    pipelineRevision: async () => ({ revision: 7 }), environments: async () => [{ id: 7, name: 'kippiowl-staging' }],
    previewPipeline: async (_p: string, id: number, body: any, version: number) => { previews.push({ id, body, version }); const pinned = body.resources.repositories.self.version === OTHER; return { finalYaml: yamlOf([pinned ? 'kippiowl-prod' : 'kippiowl-staging']) }; } };
  const cfg = cfgOf();
  const direct = standingPort(Object.assign(Object.create(svc), { admin: () => ({ api: admin }) }) as Service, COMPANY, cfg);
  const inputs = { branch: 'main', commit: OTHER, parameters: { imageReference: `${REPO}@${DIGEST}`, sourceCommit: OTHER, buildId: '500' } };
  assert.equal(await direct.pipelineRevision(138), 7);
  assert.deepEqual(deployTargetsOf(String(await direct.preview(138, inputs, 7))), { ok: true, environments: ['kippiowl-prod'], deployments: 1 });
  assert.equal(previews[0]!.version, 7, 'the preview names the pinned version');
  assert.deepEqual(previews[0]!.body, { ...runBody('main', inputs.parameters, OTHER), previewRun: true }, 'the preview sends the queue body with previewRun');
  assert.equal(await direct.environmentId('kippiowl-staging'), 7);
  const queueSrc = readFileSync(new URL('../src/ado/api.ts', import.meta.url), 'utf8');
  assert.match(queueSrc, /body: runBody\(branch, parameters, commit\)/, 'queueRun builds its body with the same function');
  assert.match(queueSrc, /query: \{ pipelineVersion \}/, 'queueRun and the preview carry the pinned version');
  // Through the gate, with the real port: the pinned commit expands to production, so nothing is approved.
  standingHooks.port = (s, c, cf) => standingPort(Object.assign(Object.create(s), { admin: () => ({ api: admin }) }) as Service, c, cf);
  try {
    await activate();
    await run140(); await settle();
    h!.now.t += 60_000;
    await propose({ pipelineId: 138, commit: OTHER, parameters: { imageReference: `${REPO}@${DIGEST}`, sourceCommit: OTHER, buildId: '500' } });
    assert.equal((await matches()).at(-1)!.refusal_code, 'environment_mismatch');
  } finally { standingHooks.port = () => port; }
});

test('the environment id is checked: the staging name that is another environment id refuses', async t => {
  if (skip(t)) return;
  await activate(); await run140(); await settle();
  await run138();
  port.envId = 8;
  await settle();
  assert.equal(queued(), 1);
  assert.equal((await matches()).at(-1)!.refusal_code, 'environment_identity_mismatch');
});

test('removal then restoration of the same configuration, with no proposal in between: the grant is retired, not revived, and the approval from before is refused', async t => {
  if (skip(t)) return;
  await activate();
  await run140();                                   // approved under revision 2
  h!.configs.set(COMPANY, cfgWithoutBlock());
  await reconcileStanding(svc, h!.host, COMPANY);   // the block is gone: the grant is retired
  assert.equal((await revisions()).at(-1)!.state, 'revoked');
  h!.configs.set(COMPANY, cfgOf(true));
  await reconcileStanding(svc, h!.host, COMPANY);   // restored inside the same window
  const again = await run140();
  assert.equal(activationCards().length, 2, 'a new activation card, not a revived grant');
  assert.doesNotMatch(String(again.content), /Standing approval granted/);
  await settle();
  assert.equal(queued(), 0, 'the approval from before the removal never applies');
  assert.equal((await matches()).at(-1)!.refusal_code, 'no_active_revision');
});

test('an approval whose UTC day ended before dispatch is refused at apply; the next day takes a fresh slot', async t => {
  if (skip(t)) return;
  h!.configs.set(COMPANY, cfgOf(true, { maxRunsPerDay: 1 }));
  await activate();
  h!.now.t = Date.parse(iso(-1, '23:59:50'));
  await run140();                                   // approved in the slot of the earlier day
  h!.now.t = Date.parse(iso(0, '00:00:10'));
  await settle();
  assert.equal(queued(), 0, 'the approval of the ended day is not queued');
  assert.equal((await actions())[0]!.status, 'failed');
  assert.equal((await matches()).at(-1)!.refusal_code, 'approval_day_ended');
  await run140(); await settle();                   // the new day has its own slot
  assert.equal(queued(), 1);
});

test('a failed approval write leaves nothing dispatchable: the run takes the approver route and no standing action is queued', async t => {
  if (skip(t)) return;
  await activate();
  const real = h!.host.db.execute;
  h!.host.db.execute = async (sql: string, params?: unknown[]) => {
    if (/INSERT INTO .*standing_policy_match/.test(sql) && params?.[12] === 'approved') throw new Error('write failed');
    return real(sql, params);
  };
  let r: ToolOut;
  try { r = await run140(); } finally { h!.host.db.execute = real; }
  assert.doesNotMatch(String(r.content), /Standing approval granted/);
  assert.equal((await matches()).at(-1)!.refusal_code, 'dispatch_write_failed');
  await settle();
  assert.equal(queued(), 0);
  assert.equal((await actions()).length, 0, 'no standing action exists');
  assert.equal((await h!.pg.query(`SELECT 1 FROM ${NS}.standing_policy_lease`)).length, 0, 'the pipeline is released');
});

test('an approved action with no approval evidence row is refused at apply', async t => {
  if (skip(t)) return;
  await activate(); await run140();
  await h!.pg.execute(`DELETE FROM ${NS}.standing_policy_match WHERE outcome='approved'`);
  await settle();
  assert.equal(queued(), 0);
  assert.equal((await matches()).at(-1)!.refusal_code, 'evidence_missing');
});

test('an issue closed or reassigned between approval and apply: the worker refuses and queues nothing', async t => {
  if (skip(t)) return;
  await activate(); await run140();
  h!.issues.get(issue.id)!.status = 'done';
  await settle();
  assert.equal(queued(), 0);
  assert.equal((await matches()).at(-1)!.refusal_code, 'issue_changed');
  h!.issues.get(issue.id)!.status = 'in_progress';
  await run140();
  h!.issues.get(issue.id)!.assigneeAgentId = OP;
  await settle();
  assert.equal(queued(), 0);
  assert.equal((await matches()).at(-1)!.refusal_code, 'issue_changed');
});

test('a queued run whose outcome cannot be recorded stays applying with the queue_started evidence, and the pipeline stays held', async t => {
  if (skip(t)) return;
  await activate(); await run140();
  const real = h!.host.db.execute;
  h!.host.db.execute = async (sql: string, params?: unknown[]) => {
    if (/INSERT INTO .*standing_policy_match/.test(sql) && params?.[12] === 'applied') throw new Error('write failed');
    return real(sql, params);
  };
  let r: ToolOut;
  try { r = await applyStandingAction(svc, h!.host, ctx(PROPOSER), (await actions())[0]!.id); } finally { h!.host.db.execute = real; }
  assert.equal(queued(), 1, 'the run was queued');
  assert.equal(r.error, 'effect_unrecorded');
  assert.equal((await actions())[0]!.status, 'applying');
  const last = (await matches()).at(-1)!;
  assert.deepEqual([last.outcome, last.refusal_code], ['uncertain', 'queue_started'], 'the queue_started evidence is what a person checks');
  h!.now.t += 60_000;
  await run140();
  assert.equal((await matches()).at(-1)!.refusal_code, 'open_action', 'the pipeline is still held');
});

test('migration 007 applies again without change, creates each table once, and no trigger or function exists', async t => {
  if (skip(t)) return;
  const sql = readFileSync(new URL('../migrations/007_standing_policy.sql', import.meta.url), 'utf8');
  await h!.pg.query(sql);
  const n = await h!.pg.query<{ n: number }>(`SELECT count(*)::int n FROM information_schema.tables WHERE table_schema=$1 AND table_name IN ('standing_policy_revision','standing_policy_match','standing_policy_slot','standing_policy_lease','standing_policy_generation')`, [NS]);
  assert.equal(n[0]!.n, 5);
  assert.equal(/create\s+(or\s+replace\s+)?(trigger|function)/i.test(sql.replace(/--.*$/gm, '')), false, 'no triggers or functions');
});

test('the revision and match tables are insert-only in the store, and the 35-day cap holds in the database', async t => {
  if (skip(t)) return;
  const src = readFileSync(new URL('../src/standing/store.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /UPDATE\s+\$\{NS\}\.standing_policy_(revision|match)/);
  assert.doesNotMatch(src, /DELETE\s+FROM\s+\$\{NS\}\.standing_policy_(revision|match)/);
  const base: Record<string, unknown> = { company_id: COMPANY, policy_id: 'p-cap', config_hash: 'a'.repeat(64), state: 'pending', scope: '{}', grant_ref: 'g', interaction_id: randomUUID(), created_at: new Date().toISOString() };
  const insert = (over: Record<string, unknown>) => { const r = { ...base, ...over }; const cols = Object.keys(r); return h!.pg.execute(`INSERT INTO ${NS}.standing_policy_revision (${cols.join(',')}) VALUES (${cols.map((c, i) => `$${i + 1}${c === 'scope' ? '::jsonb' : ''}`).join(',')})`, cols.map((c) => r[c])); };
  await assert.rejects(insert({ revision: 1, not_before: '2026-11-20T00:00:00Z', expires_at: '2026-12-26T00:00:01Z' }), 'a 35 day and one second window');
  await insert({ revision: 1, not_before: '2026-11-20T00:00:00Z', expires_at: '2026-12-25T00:00:00Z' });
  await assert.rejects(insert({ revision: 1, not_before: '2026-11-20T00:00:00Z', expires_at: '2026-12-25T00:00:00Z' }), 'same revision twice');
});

/** Polls a condition for up to ~10 seconds: a request that has reached the fake, or a state another call has reached. */
async function waitFor(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 2000 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(cond(), 'the awaited state was reached');
}
const lastRow = async () => (await matches()).at(-1)!;

test('a revocation that lands while the queue_started evidence is pending stops the dispatch: nothing is queued (ALRAA-3117 round 4)', async t => {
  if (skip(t)) return;
  await activate(); await run140();
  const id = (await actions())[0]!.id;
  const real = h!.host.db.execute;
  let reached!: () => void; const hit = new Promise<void>((r) => (reached = r));
  let release!: () => void; const gate = new Promise<void>((r) => (release = r));
  // The dispatch statement is held until the configuration change has been observed and written.
  h!.host.db.execute = async (sql: string, params?: unknown[]) => {
    if (/'queue_started'/.test(sql)) { reached(); await gate; }
    return real(sql, params);
  };
  let p: Promise<ToolOut> | null = null;
  try {
    p = applyStandingAction(svc, h!.host, ctx(PROPOSER), id);
    await Promise.race([hit, p]);
    h!.configs.set(COMPANY, cfgOf(false));
    await reconcileStanding(svc, h!.host, COMPANY, cfgOf(false));
  } finally {
    release();
  }
  let r: ToolOut;
  try { r = await p!; } finally { h!.host.db.execute = real; h!.configs.set(COMPANY, cfgOf()); }
  assert.equal(queued(), 0, 'the revocation landed first: no queue call');
  assert.equal(r.error, 'no_active_revision');
  assert.equal((await actions())[0]!.status, 'failed');
  assert.equal((await lastRow()).refusal_code, 'no_active_revision');
  assert.equal((await h!.pg.query(`SELECT 1 FROM ${NS}.standing_policy_lease`)).length, 0, 'the pipeline is released');
});

test('a call that lost the claim changes nothing: its refusal does not fail the claimed action or release the lease another call holds (ALRAA-3117 round 4)', async t => {
  if (skip(t)) return;
  await activate(); await run140();
  const id = (await actions())[0]!.id;
  const db = h!.host.db as unknown as { query: (sql: string, params?: unknown[]) => Promise<unknown[]> };
  const realQuery = db.query;
  // Call B reads the action while it is still approved, then waits before its own checks.
  let armed = true;
  let reachedB!: () => void; const bReached = new Promise<void>((r) => (reachedB = r));
  let releaseB!: () => void; const bGate = new Promise<void>((r) => (releaseB = r));
  db.query = async (sql: string, params?: unknown[]) => {
    const rows = await realQuery.call(h!.host.db, sql, params);
    if (armed && /SELECT id,issue_id,agent_id,status,expires_at,args_redacted,result FROM/.test(sql)) { armed = false; reachedB(); await bGate; }
    return rows;
  };
  let pA: Promise<ToolOut> | null = null; let pB: Promise<ToolOut> | null = null;
  let releaseQueue!: () => void;
  fake.queueGate = new Promise<void>((r) => (releaseQueue = r));
  try {
    pB = applyStandingAction(svc, h!.host, ctx(PROPOSER), id);
    await Promise.race([bReached, pB]);
    db.query = realQuery;
    // Call A claims the action and holds its queue call in flight.
    pA = applyStandingAction(svc, h!.host, ctx(PROPOSER), id);
    await waitFor(() => queued() === 1);
    // The definition moves on, so call B's live check refuses when it resumes.
    port.defRev = 4;
    releaseB();
    const rB = await pB;
    assert.equal(rB.error, 'action_claimed', 'the call that lost the claim reports it and stops');
    assert.equal((await actions())[0]!.status, 'applying', 'the claimed action is not failed by the other call');
    const lease = await h!.pg.query<{ state: string }>(`SELECT state FROM ${NS}.standing_policy_lease`);
    assert.deepEqual(lease.map((l) => l.state), ['applying'], 'the lease is still held by the claimer');
    assert.equal((await matches()).some((m) => m.refusal_code === 'definition_changed'), false, 'no refusal row for a call that changed nothing');
    await run140();
    assert.equal((await lastRow()).refusal_code, 'open_action', 'a new proposal for the pipeline is still held');
  } finally {
    db.query = realQuery;
    releaseB();
    releaseQueue();
    fake.queueGate = null;
    port.defRev = 3;
  }
  const rA = await pA!;
  assert.equal(rA.error, undefined, 'the claimer completes normally');
  assert.equal((await actions())[0]!.status, 'applied');
  assert.equal(queued(), 1);
});

test('two apply calls for the same approved action at the same time: one queues, the other changes nothing', async t => {
  if (skip(t)) return;
  await activate(); await run140();
  const id = (await actions())[0]!.id;
  const [r1, r2] = await Promise.all([applyStandingAction(svc, h!.host, ctx(PROPOSER), id), applyStandingAction(svc, h!.host, ctx(PROPOSER), id)]);
  assert.equal(queued(), 1, 'exactly one queue call');
  assert.equal([r1, r2].filter((r) => r.error === undefined).length, 1, 'exactly one call reports the run');
  assert.equal([r1, r2].filter((r) => r.error !== undefined).every((r) => r.error === 'action_claimed'), true);
  assert.equal((await actions())[0]!.status, 'applied');
  assert.equal((await h!.pg.query(`SELECT 1 FROM ${NS}.standing_policy_lease`)).length, 0);
});

test('a failed approval audit leaves nothing dispatchable, separately from a failed match write (ALRAA-3117 round 4)', async t => {
  if (skip(t)) return;
  await activate();
  const real = h!.host.db.execute;
  h!.host.db.execute = async (sql: string, params?: unknown[]) => {
    if (/INSERT INTO .*\.audit \(/.test(sql) && params?.[8] === 'standing:approved') throw new Error('audit write failed');
    return real(sql, params);
  };
  let r: ToolOut;
  try { r = await run140(); } finally { h!.host.db.execute = real; }
  assert.doesNotMatch(String(r.content), /Standing approval granted/);
  assert.equal((await lastRow()).refusal_code, 'dispatch_write_failed');
  await settle();
  assert.equal(queued(), 0);
  assert.equal((await actions()).length, 0, 'no standing action exists');
  assert.equal((await h!.pg.query(`SELECT 1 FROM ${NS}.standing_policy_lease`)).length, 0, 'the pipeline is released');
});

test('a failed effect audit after the queue: the run is recorded as applied, the audit gap is named, and no success is reported (ALRAA-3117 round 4)', async t => {
  if (skip(t)) return;
  await activate(); await run140();
  const id = (await actions())[0]!.id;
  const real = h!.host.db.execute;
  h!.host.db.execute = async (sql: string, params?: unknown[]) => {
    if (/INSERT INTO .*\.audit \(/.test(sql) && params?.[8] === 'standing:applied') throw new Error('audit write failed');
    return real(sql, params);
  };
  let r: ToolOut;
  try { r = await applyStandingAction(svc, h!.host, ctx(PROPOSER), id); } finally { h!.host.db.execute = real; }
  assert.equal(queued(), 1, 'the run was queued');
  assert.equal(r.error, 'effect_audit_unrecorded');
  assert.equal((await actions())[0]!.status, 'applied');
  const last = await lastRow();
  assert.equal(last.outcome, 'applied', 'the applied match row is the recoverable record');
  assert.equal((await h!.pg.query(`SELECT 1 FROM ${NS}.standing_policy_lease`)).length, 0);
  const comments = h!.issues.get(issue.id)!.comments;
  assert.ok(comments.some((c) => /audit row could not be written/.test(c)), 'the gap is named on the issue');
  assert.ok(!comments.some((c) => /applied to pipeline 140: ADO run/.test(c)), 'no success receipt');
});

test('the dispatch statement checks the authority itself: a wrong day, an expired window or another generation writes no evidence (ALRAA-3117 round 4)', async t => {
  if (skip(t)) return;
  await activate(); await run140();
  const act = (await actions())[0]!;
  const a = act.args_redacted as unknown as { revision: number; configHash: string; configGeneration: number; day: string };
  const store = new StandingStore(h!.host.db);
  const rev = (await store.latest(COMPANY, POLICY))!;
  const base = {
    companyId: COMPANY, policyId: POLICY, revision: a.revision, configHash: a.configHash, configGeneration: a.configGeneration, day: a.day,
    initiatorAgentId: PROPOSER, issueId: issue.id, actionId: act.id, pipelineId: 140, buildId: null, scope: rev.scope, expiresAt: rev.scope.expiresAt,
    nowIso: new Date(h!.now.t).toISOString(),
  };
  const evidence = async () => (await h!.pg.query(`SELECT 1 FROM ${NS}.standing_policy_match WHERE action_id=$1 AND refusal_code='queue_started'`, [act.id])).length;
  assert.equal(await store.recordDispatch({ ...base, day: utcDay(-1) }), false, 'a slot of another UTC day');
  assert.equal(await store.recordDispatch({ ...base, nowIso: iso(26, '00:00:00') }), false, 'after the window');
  assert.equal(await store.recordDispatch({ ...base, configGeneration: a.configGeneration + 1 }), false, 'another configuration generation');
  assert.equal(await store.recordDispatch({ ...base, day: utcDay(-1), nowIso: iso(-1, '12:00:00') }), false,
    'the host clock and the slot agree on the earlier day, but the database clock is on today (ALRAA-3117 iteration 4)');
  assert.equal(await evidence(), 0, 'no evidence was written by a refused dispatch');
  assert.equal(await store.authorityHolds(base, base.nowIso), true, 'the read-only check holds while the authority does');
  assert.equal(await store.authorityHolds({ ...base, configGeneration: a.configGeneration + 1 }, base.nowIso), false, 'and refuses another generation');
  assert.equal(await store.recordDispatch(base), true, 'the same statement writes the evidence while the authority holds');
  assert.equal(await evidence(), 1);
});

test('the UTC day is read on the database clock at dispatch: a slot whose day has ended there is refused though the host clock still shows it (ALRAA-3117 iteration 4)', async t => {
  if (skip(t)) return;
  h!.now.t = Date.parse(iso(-1, '23:59:00'));
  await activate(); await run140();
  h!.now.t = Date.parse(iso(-1, '23:59:30'));
  await settle();
  assert.equal(queued(), 0, 'the database day is later, so nothing is queued');
  assert.equal((await actions())[0]!.status, 'failed');
  assert.equal((await lastRow()).refusal_code, 'authority_changed');
  assert.equal((await h!.pg.query(`SELECT 1 FROM ${NS}.standing_policy_lease`)).length, 0, 'the pipeline is released');
});

test('a window that closes while the dispatch record is pending is refused on the database clock: nothing is queued (ALRAA-3117 iteration 4)', async t => {
  if (skip(t)) return;
  const closeAt = Date.now() + 4000;
  h!.configs.set(COMPANY, cfgOf(true, { expiresAt: new Date(closeAt).toISOString() }));
  h!.now.t = Date.now();
  await activate(); await run140();
  const id = (await actions())[0]!.id;
  const real = h!.host.db.execute;
  // The host clock still shows the window open when the dispatch statement is issued; the statement runs after the window has closed on the database clock.
  h!.host.db.execute = async (sql: string, params?: unknown[]) => {
    if (/'queue_started'/.test(sql)) await sleepUntil(closeAt + 300);
    return real(sql, params);
  };
  let r: ToolOut;
  try { r = await applyStandingAction(svc, h!.host, ctx(PROPOSER), id); } finally { h!.host.db.execute = real; }
  assert.equal(queued(), 0, 'nothing is queued');
  assert.equal(r.error, 'authority_changed');
  assert.equal((await actions())[0]!.status, 'failed');
  assert.equal((await h!.pg.query(`SELECT 1 FROM ${NS}.standing_policy_match WHERE action_id=$1 AND refusal_code='queue_started'`, [id])).length, 0, 'no evidence was written');
  assert.equal((await h!.pg.query(`SELECT 1 FROM ${NS}.standing_policy_lease`)).length, 0, 'the pipeline is released');
});

test('a window that closes after the dispatch record and before the request leaves: the send check refuses, and nothing is sent (ALRAA-3117 iteration 4)', async t => {
  if (skip(t)) return;
  const closeAt = Date.now() + 4000;
  h!.configs.set(COMPANY, cfgOf(true, { expiresAt: new Date(closeAt).toISOString() }));
  h!.now.t = Date.now();
  await activate(); await run140();
  const id = (await actions())[0]!.id;
  const real = h!.host.db.execute;
  // Request preparation after the dispatch record: the record is written, then time passes before the request is allowed to leave.
  h!.host.db.execute = async (sql: string, params?: unknown[]) => {
    const out = await real(sql, params);
    if (/'queue_started'/.test(sql)) await sleepUntil(closeAt + 300);
    return out;
  };
  let r: ToolOut;
  try { r = await applyStandingAction(svc, h!.host, ctx(PROPOSER), id); } finally { h!.host.db.execute = real; }
  assert.equal(queued(), 0, 'no request left Azure DevOps');
  assert.equal(r.error, 'authority_changed');
  assert.equal((await actions())[0]!.status, 'failed');
  const last = await lastRow();
  assert.equal(last.outcome, 'refused', 'a request that never left is a definite refusal, not an uncertain queue call');
  assert.equal(last.refusal_code, 'authority_changed');
  assert.equal((await audits('standing:refused:authority_changed')).length, 1, 'the refusal is audited at the send stage');
  assert.equal((await h!.pg.query(`SELECT 1 FROM ${NS}.standing_policy_lease`)).length, 0, 'the pipeline is released');
});

test('a successful final authority read that reaches the worker after the window has closed starts no request (ALRAA-3117 iteration 5)', async t => {
  if (skip(t)) return;
  const closeAt = Date.now() + 4000;
  h!.configs.set(COMPANY, cfgOf(true, { expiresAt: new Date(closeAt).toISOString() }));
  const startedAt = Date.now();
  h!.now.t = startedAt;
  await activate(); await run140();
  const id = (await actions())[0]!.id;
  const real = h!.host.db.query;
  let delivered = 0;
  // The final authority read is answered "holds" while the window is still open on the database clock; the answer reaches the worker after the window has closed.
  h!.host.db.query = (async (sql: string, params?: unknown[]) => {
    const out = await real(sql, params);
    if (/SELECT 1 AS ok WHERE/.test(sql)) { delivered++; await sleepUntil(closeAt + 300); h!.now.t = closeAt + 300; }
    return out;
  }) as typeof real;
  let r: ToolOut;
  try { r = await applyStandingAction(svc, h!.host, ctx(PROPOSER), id); } finally { h!.host.db.query = real; h!.now.t = startedAt; }
  assert.equal(queued(), 0, 'no request left Azure DevOps');
  assert.equal(delivered, 1, 'the final authority read was the one delivered late');
  assert.equal(r.error, 'authority_changed', 'the host clock, read when the answer arrives, is past the window');
  assert.equal((await actions())[0]!.status, 'failed');
  const last = await lastRow();
  assert.equal(last.outcome, 'refused');
  assert.equal(last.refusal_code, 'authority_changed');
  assert.equal((await audits('standing:refused:authority_changed')).length, 1, 'the refusal is audited at the send stage');
  assert.equal((await h!.pg.query(`SELECT 1 FROM ${NS}.standing_policy_lease`)).length, 0, 'the pipeline is released');
});

test('a successful final authority read that takes longer than the bound is refused as stale, with the window still open: nothing is sent (ALRAA-3117 iteration 5)', async t => {
  if (skip(t)) return;
  const startedAt = Date.now();
  h!.now.t = startedAt;
  await activate(); await run140();
  const id = (await actions())[0]!.id;
  const real = h!.host.db.query;
  let delivered = 0;
  // The host clock moves with the delay: the read is issued at `at` and its answer arrives 2.5 s later.
  h!.host.db.query = (async (sql: string, params?: unknown[]) => {
    const at = h!.now.t;
    const out = await real(sql, params);
    if (/SELECT 1 AS ok WHERE/.test(sql)) { delivered++; await new Promise((r) => setTimeout(r, 2500)); h!.now.t = at + 2500; }
    return out;
  }) as typeof real;
  let r: ToolOut;
  try { r = await applyStandingAction(svc, h!.host, ctx(PROPOSER), id); } finally { h!.host.db.query = real; h!.now.t = startedAt; }
  assert.equal(queued(), 0, 'no request left Azure DevOps');
  assert.equal(delivered, 1, 'the final authority read was the one delivered late');
  assert.equal(r.error, 'authority_stale');
  assert.equal((await actions())[0]!.status, 'failed');
  const last = await lastRow();
  assert.equal(last.outcome, 'refused');
  assert.equal(last.refusal_code, 'authority_stale');
  assert.equal((await h!.pg.query(`SELECT 1 FROM ${NS}.standing_policy_lease`)).length, 0, 'the pipeline is released');
});

test('a replay of an applied action whose audit is recorded says so and queues nothing (ALRAA-3117 iteration 4)', async t => {
  if (skip(t)) return;
  await activate(); await run140(); await settle();
  const id = (await actions())[0]!.id;
  const again = await applyStandingAction(svc, h!.host, ctx(PROPOSER), id);
  assert.equal(queued(), 1);
  assert.equal(again.error, undefined);
  assert.match(String(again.content), /Already applied/);
});

test('a replay after a failed effect audit reports the missing audit against the recorded run and queues nothing again (ALRAA-3117 iteration 4)', async t => {
  if (skip(t)) return;
  await activate(); await run140();
  const id = (await actions())[0]!.id;
  const real = h!.host.db.execute;
  h!.host.db.execute = async (sql: string, params?: unknown[]) => {
    if (/INSERT INTO .*\.audit \(/.test(sql) && params?.[8] === 'standing:applied') throw new Error('audit write failed');
    return real(sql, params);
  };
  let first: ToolOut;
  try { first = await applyStandingAction(svc, h!.host, ctx(PROPOSER), id); } finally { h!.host.db.execute = real; }
  assert.equal(first.error, 'effect_audit_unrecorded');
  const again = await applyStandingAction(svc, h!.host, ctx(PROPOSER), id);
  assert.equal(queued(), 1, 'the replay sends no second queue request');
  assert.equal(again.error, 'effect_audit_unrecorded', 'the replay names the missing audit and reports no success');
  assert.equal((again.data as { runId?: unknown }).runId, (first.data as { runId?: unknown }).runId, 'against the run that was recorded');
  assert.equal((await audits('standing:applied')).length, 0, 'the replay writes no audit row of its own');
  assert.equal((await actions())[0]!.status, 'applied');
});

test('a stop between the applied match row and the closing of the action: the replay reports the recorded run and queues nothing (ALRAA-3117 iteration 4)', async t => {
  if (skip(t)) return;
  await activate(); await run140();
  const id = (await actions())[0]!.id;
  const real = h!.host.db.execute;
  // The process stops after the applied match row is written and before the action is closed.
  h!.host.db.execute = async (sql: string, params?: unknown[]) => {
    if (/UPDATE .*\.action SET status='applied'/.test(sql)) throw new Error('process stopped');
    return real(sql, params);
  };
  let first: ToolOut;
  try { first = await applyStandingAction(svc, h!.host, ctx(PROPOSER), id); } finally { h!.host.db.execute = real; }
  assert.equal(first.error, 'effect_unrecorded');
  assert.equal((await actions())[0]!.status, 'applying');
  const again = await applyStandingAction(svc, h!.host, ctx(PROPOSER), id);
  assert.equal(queued(), 1, 'the replay sends no second queue request');
  assert.equal(again.error, 'effect_unrecorded');
  assert.equal((again.data as { runId?: unknown }).runId, (first.data as { runId?: unknown }).runId, 'against the run that was recorded');
  assert.equal((await actions())[0]!.status, 'applying', 'the replay closes nothing');
});
