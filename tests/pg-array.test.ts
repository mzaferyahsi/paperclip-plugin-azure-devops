import test from 'node:test';
import assert from 'node:assert/strict';
import { pgTextArray, noArrayParams } from '../src/pg-array.ts';

test('pgTextArray: every element is double-quoted and an empty array is {}', () => {
  assert.equal(pgTextArray(['a', 'b']), '{"a","b"}');
  assert.equal(pgTextArray(['awaiting_confirmation']), '{"awaiting_confirmation"}');
  assert.equal(pgTextArray([]), '{}');
});

test('pgTextArray: commas, spaces, quotes, backslashes, NULL and the empty string stay literal', () => {
  assert.equal(pgTextArray(['a,b', 'c d', 'x"y', 'z\\w', 'NULL', '']), '{"a,b","c d","x\\"y","z\\\\w","NULL",""}');
});

test('pgTextArray: a non-string element is refused', () => {
  assert.throws(() => pgTextArray([1 as unknown as string]), TypeError);
});

function fakeDb() {
  const calls: Array<{ kind: string; sql: string; params?: unknown[] }> = [];
  const db = {
    namespace: 'plugin_test_ns',
    async query<T>(sql: string, params?: unknown[]): Promise<T[]> { calls.push({ kind: 'query', sql, params }); return [{ ok: 1 }] as unknown as T[]; },
    async execute(sql: string, params?: unknown[]) { calls.push({ kind: 'execute', sql, params }); return { rowCount: 1 }; },
  };
  return { db, calls };
}

test('noArrayParams: scalars, strings and null pass through query and execute unchanged', async () => {
  const { db, calls } = fakeDb();
  const guarded = noArrayParams(db);
  assert.deepEqual(await guarded.query('SELECT $1, $2, $3', ['x', 3, null]), [{ ok: 1 }]);
  assert.deepEqual(await guarded.execute('UPDATE t SET a=$1', ['{"a"}']), { rowCount: 1 });
  await guarded.query('SELECT 1');
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[0]!.params, ['x', 3, null]);
  assert.deepEqual(calls[1]!.params, ['{"a"}']);
});

test('noArrayParams: a JS array parameter is refused by query and execute, and the message names the $ index', async () => {
  const { db, calls } = fakeDb();
  const guarded = noArrayParams(db);
  await assert.rejects(guarded.query('SELECT 1 WHERE status = ANY($2::text[])', ['c', ['a', 'b']]), /ctx\.db: array parameter at \$2; use pgTextArray\(\)/);
  await assert.rejects(guarded.execute('UPDATE t SET a=$1', [['x']]), /ctx\.db: array parameter at \$1; use pgTextArray\(\)/);
  assert.equal(calls.length, 0, 'a refused call never reaches the host');
});

test('noArrayParams: the namespace and other host members pass through', () => {
  const { db } = fakeDb();
  const guarded = noArrayParams(db);
  assert.equal(guarded.namespace, 'plugin_test_ns');
});
