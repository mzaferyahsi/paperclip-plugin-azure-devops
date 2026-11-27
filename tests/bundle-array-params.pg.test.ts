import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeAdo } from './fake-ado.ts';
import { makeHarness, COMPANY, type Harness } from './test-host.ts';
import { rig, PROJECT } from './bundle-helpers.ts';
import { BundleStore, OPEN_STATUSES } from '../src/bundle/store.ts';
import { pgTextArray } from '../src/pg-array.ts';
import { NS } from '../src/namespace.ts';

// The pg driver used by the other tests accepts JS arrays natively, which is why they never caught the host failure.
// These run the string-literal form on a real server.
let fake: FakeAdo; let h: Harness | null;
test.before(async () => { fake = await new FakeAdo().start(); h = await makeHarness(fake); });
test.after(async () => { await h?.stop(); await fake.stop(); });
test.beforeEach(async () => { if (h) await h.pg.execute(`DELETE FROM ${NS}.release_bundle`); });

test('open, openFor and finish with the array-literal string return the right rows on a real server', async t => {
  if (!h) return t.skip('embedded Postgres not available');
  h.now.t = Date.parse('2026-10-25T10:00:00Z');
  const row = await rig(h).propose(); // awaiting_confirmation is an open status
  const bundles = new BundleStore(h.host.db);
  const nowIso = new Date(h.now.t).toISOString();

  assert.deepEqual((await bundles.open(COMPANY)).map(b => b.id), [row.id]);
  assert.equal((await bundles.openFor(COMPANY, PROJECT))?.id, row.id);
  assert.equal(await bundles.openFor(COMPANY, 'c0000000-0000-4000-8000-0000000000ff'), null, 'another project has no open bundle');

  assert.equal(await bundles.finish(COMPANY, row.id, ['active'], 'failed', nowIso), false, 'a from-list without the current status moves nothing');
  assert.equal(await bundles.finish(COMPANY, row.id, OPEN_STATUSES, 'failed', nowIso, { reason: 'test' }), true);

  assert.equal((await bundles.get(COMPANY, row.id))?.status, 'failed');
  assert.deepEqual(await bundles.open(COMPANY), []);
});

test('the array-literal form round-trips through a real text[] unchanged', async t => {
  if (!h) return t.skip('embedded Postgres not available');
  const values = ['a,b', 'c d', 'x"y', 'z\\w', 'NULL', '', '{x}'];
  const rows = await h.pg.query<{ v: string[] }>('SELECT $1::text[] AS v', [pgTextArray(values)]);
  assert.deepEqual(rows[0]!.v, values);
  const empty = await h.pg.query<{ v: string[] }>('SELECT $1::text[] AS v', [pgTextArray([])]);
  assert.deepEqual(empty[0]!.v, []);
});
