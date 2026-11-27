import test from 'node:test';
import assert from 'node:assert/strict';
import type { Db } from '../src/host.ts';
import { BundleStore, OPEN_STATUSES } from '../src/bundle/store.ts';
import { Store } from '../src/store.ts';
import { pgTextArray } from '../src/pg-array.ts';

// Records every {sql, params} the store sends. The host binds a JS array as a row, so no call may carry one.
function recordingDb() {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const db = {
    async query(sql: string, params: unknown[] = []) { calls.push({ sql, params }); return []; },
    async execute(sql: string, params: unknown[] = []) { calls.push({ sql, params }); return { rowCount: 1 }; },
  } as unknown as Db;
  return { db, calls };
}

const ARRAY_LITERAL = '{"awaiting_confirmation","active","building","built","deploying"}';
const NOW = '2026-10-25T10:00:00.000Z';

test('the real OPEN_STATUSES value is the array literal the store sends', () => {
  assert.equal(pgTextArray(OPEN_STATUSES), ARRAY_LITERAL);
});

test('openFor, open, finish and envApprovalMove send the array as a string literal, never a JS array', async () => {
  const { db, calls } = recordingDb();
  const bundles = new BundleStore(db);
  const store = new Store(db);

  await bundles.openFor('co-1', 'proj-1');
  await bundles.open('co-1');
  await bundles.finish('co-1', 'bundle-1', OPEN_STATUSES, 'failed', NOW, { reason: 'test' });
  await store.envApprovalMove('co-1', 'action-1', ['applying'], { status: 'failed', result: {}, nowIso: NOW }, 'lease-1');

  assert.equal(calls.length, 4);
  const [openFor, open, finish, envMove] = calls as [typeof calls[number], typeof calls[number], typeof calls[number], typeof calls[number]];

  // Exact SQL keeps the ANY($n::text[]) form; the array sits at that index as one string.
  assert.match(openFor!.sql, /= ?ANY\(\$3::text\[\]\)/);
  assert.equal(openFor!.params[2], ARRAY_LITERAL);
  assert.match(open!.sql, /= ?ANY\(\$2::text\[\]\)/);
  assert.equal(open!.params[1], ARRAY_LITERAL);
  assert.match(finish!.sql, /= ?ANY\(\$3::text\[\]\)/);
  assert.equal(finish!.params[2], ARRAY_LITERAL);
  assert.match(envMove!.sql, /= ?ANY\(\$3::text\[\]\)/);
  assert.equal(envMove!.params[2], '{"applying"}');

  for (const c of calls) assert.equal(c.params.some(Array.isArray), false, `no JS array parameter in: ${c.sql.slice(0, 80)}`);
});
