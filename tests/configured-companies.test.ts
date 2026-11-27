// The worker reads config only for companies delivered through onConfigChanged; the host refuses config.get for every other company.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestHarness } from '@paperclipai/plugin-sdk/testing';
import { ConfiguredCompanies } from '../src/configured.ts';
import plugin from '../src/worker.ts';
import manifest from '../manifest.json' with { type: 'json' };

const A = '11111111-1111-4111-8111-aaaaaaaaaaaa';
const B = '22222222-2222-4222-8222-bbbbbbbbbbbb';
const C = '33333333-3333-4333-8333-cccccccccccc';
const cfg = { organization: { name: 'alroze-technologies' }, projects: [] };
const CONTEXT_REFUSED = new Error('"config.get": company context is required');
const SCOPE_REFUSED = new Error('"config.get": Missing or unknown invocation scope');

type Step = 'ok' | 'context' | 'scope' | 'transient';

/** A fake config.get for one company: each call takes the next step (after the script runs out, the read succeeds). Every call is recorded. */
function host(steps: Step[]) {
  const calls: string[] = [];
  let i = 0;
  const read = async (companyId: string): Promise<unknown> => {
    calls.push(companyId);
    const step = i < steps.length ? steps[i++]! : 'ok';
    if (step === 'context') throw CONTEXT_REFUSED;
    if (step === 'scope') throw SCOPE_REFUSED;
    if (step === 'transient') throw new Error('socket hang up');
    return cfg;
  };
  return { calls, read };
}

/** A fake config.get for several companies: a stored company answers, any other company is refused the way the host refuses it. */
function fakeConfigGet(stored: Record<string, unknown>) {
  const calls: string[] = [];
  const read = async (companyId: string): Promise<unknown> => {
    calls.push(companyId);
    if (!(companyId in stored)) throw CONTEXT_REFUSED;
    return stored[companyId];
  };
  return { calls, read };
}

test('only companies delivered through onConfigChanged are read: B and C never reach config.get', async () => {
  const configured = new ConfiguredCompanies();
  configured.note(A, cfg);
  const h = fakeConfigGet({ [A]: cfg });
  assert.deepEqual(await configured.list(h.read), [A]);
  assert.deepEqual(h.calls, [A]);
  assert.equal(h.calls.includes(B) || h.calls.includes(C), false);
});

test('one and two refusals keep the company; the third in a row skips it, and later runs make no config.get call', async () => {
  const configured = new ConfiguredCompanies();
  configured.note(A, cfg);
  const h = host(['context', 'scope', 'context']);
  assert.deepEqual(await configured.list(h.read), []);
  assert.deepEqual(h.calls, [A]);
  assert.deepEqual(await configured.list(h.read), []);
  assert.deepEqual(h.calls, [A, A], 'the second refusal is still probed: the company is kept');
  assert.deepEqual(await configured.list(h.read), []);
  assert.deepEqual(h.calls, [A, A, A], 'the third refusal in a row probes once more');
  assert.deepEqual(await configured.list(h.read), []);
  assert.deepEqual(await configured.list(h.read), []);
  assert.deepEqual(h.calls, [A, A, A], 'a skipped company must not be probed again');
});

test('a company that is answered after one or two refusals is included in that run', async () => {
  const configured = new ConfiguredCompanies();
  configured.note(A, cfg);
  const h = host(['context', 'scope', 'ok']);
  assert.deepEqual(await configured.list(h.read), []);
  assert.deepEqual(await configured.list(h.read), []);
  assert.deepEqual(await configured.list(h.read), [A]);
  assert.deepEqual(h.calls, [A, A, A]);
});

test('refusal, refusal, success, refusal keeps the company: the success reset the count', async () => {
  const configured = new ConfiguredCompanies();
  configured.note(A, cfg);
  const h = host(['context', 'context', 'ok', 'context']);
  assert.deepEqual(await configured.list(h.read), []);
  assert.deepEqual(await configured.list(h.read), []);
  assert.deepEqual(await configured.list(h.read), [A]);
  assert.deepEqual(await configured.list(h.read), []);
  assert.deepEqual(await configured.list(h.read), [A], 'still tracked after the fourth call: one refusal since the reset');
  assert.deepEqual(h.calls, [A, A, A, A, A]);
});

test('a refusal with the scope message counts exactly like the company-context message, including mixed', async () => {
  const scopeOnly = new ConfiguredCompanies();
  scopeOnly.note(A, cfg);
  const s = host(['scope', 'scope', 'scope']);
  for (let run = 0; run < 3; run++) assert.deepEqual(await scopeOnly.list(s.read), []);
  assert.deepEqual(s.calls, [A, A, A]);
  assert.deepEqual(await scopeOnly.list(s.read), []);
  assert.deepEqual(s.calls, [A, A, A], 'three scope refusals skip the company');

  const mixed = new ConfiguredCompanies();
  mixed.note(A, cfg);
  const m = host(['scope', 'context', 'scope']);
  for (let run = 0; run < 3; run++) assert.deepEqual(await mixed.list(m.read), []);
  assert.deepEqual(await mixed.list(m.read), []);
  assert.deepEqual(m.calls, [A, A, A], 'three mixed refusals in a row skip the company');
});

test('a transient read error does not count toward the three refusals', async () => {
  const configured = new ConfiguredCompanies();
  configured.note(A, cfg);
  const h = host(['transient', 'transient', 'transient', 'context', 'context', 'context']);
  for (let run = 0; run < 3; run++) assert.deepEqual(await configured.list(h.read), []);
  assert.deepEqual(h.calls, [A, A, A]);
  assert.deepEqual(await configured.list(h.read), []);
  assert.deepEqual(await configured.list(h.read), []);
  assert.deepEqual(h.calls, [A, A, A, A, A], 'the company is still tracked after three transient errors');
  assert.deepEqual(await configured.list(h.read), []);
  assert.deepEqual(await configured.list(h.read), []);
  assert.equal(h.calls.length, 6, 'the third refusal after the transient errors skips the company');
});

test('after the company is skipped, a later onConfigChanged re-includes it', async () => {
  const configured = new ConfiguredCompanies();
  configured.note(A, cfg);
  const refused = host(['context', 'context', 'context']);
  for (let run = 0; run < 3; run++) await configured.list(refused.read);
  assert.deepEqual(await configured.list(refused.read), []);
  assert.equal(refused.calls.length, 3);

  configured.note(A, cfg); // the host delivers the config again
  const healed = host([]);
  assert.deepEqual(await configured.list(healed.read), [A]);
  assert.deepEqual(healed.calls, [A]);
});

test('an onConfigChanged resets the refusal count: two refusals before it, two after it, and it is still tracked', async () => {
  const configured = new ConfiguredCompanies();
  configured.note(A, cfg);
  const before = host(['context', 'context']);
  assert.deepEqual(await configured.list(before.read), []);
  assert.deepEqual(await configured.list(before.read), []);

  configured.note(A, cfg);
  const after = host(['context', 'context']);
  assert.deepEqual(await configured.list(after.read), []);
  assert.deepEqual(await configured.list(after.read), []);
  assert.deepEqual(await configured.list(after.read), [A], 'the delivery reset the count, so the company was not skipped on its first refusal');
  assert.deepEqual(after.calls, [A, A, A]);
});

test('a config delivered without an organization name removes the company', async () => {
  const configured = new ConfiguredCompanies();
  configured.note(A, cfg);
  configured.note(A, {}); // the config was cleared
  const h = fakeConfigGet({ [A]: cfg });
  assert.deepEqual(await configured.list(h.read), []);
  assert.deepEqual(h.calls, []);
});

test('a read that returns no organization name drops the company without another probe', async () => {
  const configured = new ConfiguredCompanies();
  configured.note(A, cfg);
  const h = fakeConfigGet({ [A]: {} });
  assert.deepEqual(await configured.list(h.read), []);
  assert.deepEqual(await configured.list(h.read), []);
  assert.deepEqual(h.calls, [A]);
});

test('worker wiring: only the company delivered through onConfigChanged is read, the others are never probed', async () => {
  const harness = createTestHarness({ manifest: manifest as never });
  const reads: string[] = [];
  harness.ctx.config.get = async (companyId: string) => {
    reads.push(companyId);
    if (companyId !== A) throw CONTEXT_REFUSED;
    return cfg;
  };
  await plugin.definition.setup(harness.ctx);
  await plugin.definition.onConfigChanged!(cfg, { companyId: A });
  const health = await plugin.definition.onHealth!();
  assert.deepEqual(Object.keys(health.details ?? {}), [A]);
  assert.deepEqual(reads, [A]);
});

/** A worker in the SDK harness where A is configured and the first config.get is refused with the scope message, as an occasional refusal of a configured company. */
async function workerWithOneScopeRefusal() {
  const harness = createTestHarness({ manifest: manifest as never });
  const reads: string[] = [];
  let calls = 0;
  harness.ctx.config.get = async (companyId: string) => {
    reads.push(companyId);
    calls++;
    if (calls === 1) throw SCOPE_REFUSED;
    return cfg;
  };
  await plugin.definition.setup(harness.ctx);
  await plugin.definition.onConfigChanged!(cfg, { companyId: A });
  return { harness, reads };
}

test('a configured company with one scope refusal is not read in that run, and reconcile runs for it on the next run', async () => {
  const { harness, reads } = await workerWithOneScopeRefusal();
  const reconciledA = () => harness.metrics.filter((m) => m.name === 'ado.reconcile.prs' && m.tags?.company === A).length;

  await harness.runJob('reconcile'); // the first read is refused: only the tracker read happens
  assert.deepEqual(reads, [A]);
  assert.equal(reconciledA(), 0);

  await harness.runJob('reconcile'); // refused once, still tracked: the company is read and reconciled
  assert.deepEqual(reads, [A, A, A]);
  assert.equal(reconciledA(), 1);
});

test('a configured company with one scope refusal keeps running inbox-drain on the next run', async () => {
  const { harness, reads } = await workerWithOneScopeRefusal();

  await harness.runJob('inbox-drain'); // the first read is refused: only the tracker read happens
  assert.deepEqual(reads, [A]);

  const before = reads.length;
  await harness.runJob('inbox-drain'); // the tracker read, then the job's own config read for the company
  assert.deepEqual(reads.slice(before), [A, A]);
});
