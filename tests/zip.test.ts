// Pure units of the minimal ZIP reader: stored and deflate entries, size caps, duplicate and structural refusals.
import test from 'node:test';
import assert from 'node:assert/strict';
import { zipOf } from './zip-fixture.ts';
import { zipEntries } from '../src/zip.ts';

test('zipEntries: stored and deflate entries are extracted, capped by size', () => {
  const buf = zipOf([
    { name: 'deploy-receipt.json', data: '{"schema":1}' },
    { name: 'image-reference.txt', data: 'x'.repeat(5000), deflate: true },
  ]);
  assert.deepEqual(zipEntries(buf, ['deploy-receipt.json', 'image-reference.txt'], 6000), {
    'deploy-receipt.json': '{"schema":1}',
    'image-reference.txt': 'x'.repeat(5000),
  });
  assert.equal(zipEntries(buf, ['deploy-receipt.json', 'image-reference.txt'], 4999), null, 'oversized entry is a refusal');
  assert.equal(zipEntries(buf, ['deploy-receipt.json', 'absent.txt'], 6000), null, 'a missing requested file is a refusal');
});

test('zipEntries: structural garbage is a refusal, never a guess', () => {
  assert.equal(zipEntries(Buffer.from('not a zip'), ['a.txt'], 100), null);
  assert.equal(zipEntries(Buffer.alloc(10), ['a.txt'], 100), null);
  const buf = zipOf([{ name: 'a.txt', data: 'hi' }, { name: 'a.txt', data: 'ho' }]);
  assert.equal(zipEntries(buf, ['a.txt'], 100), null, 'duplicate entry name is a refusal');
  const good = zipOf([{ name: 'a.txt', data: 'hi' }]);
  good[good.length - 20] ^= 0xff; // corrupt the EOCD signature
  assert.equal(zipEntries(good, ['a.txt'], 100), null);
});

test('zipEntries: directories and unrelated members before a required file do not desync the walk', () => {
  const buf = zipOf([
    { name: 'logs/', data: '' },
    { name: 'logs/build-output.txt', data: 'y'.repeat(3000), deflate: true },
    { name: 'image-reference.txt', data: 'registry/img@sha256:abc\n' },
    { name: 'source-commit.txt', data: 'c'.repeat(40), deflate: true },
  ]);
  assert.deepEqual(zipEntries(buf, ['image-reference.txt', 'source-commit.txt'], 1000), {
    'image-reference.txt': 'registry/img@sha256:abc\n',
    'source-commit.txt': 'c'.repeat(40),
  }, 'ordinary extra entries are skipped and the required files are still found');
});

test('zipEntries: an oversized inflate is refused without decompressing past the cap', () => {
  // A deflate entry whose declared size is honest but whose cap is smaller: the inflate itself must not run past maxOutputLength.
  const buf = zipOf([{ name: 'big.txt', data: 'z'.repeat(50_000), deflate: true }]);
  assert.equal(zipEntries(buf, ['big.txt'], 1000), null);
  // A lying declared size (says small, inflates huge) is caught by the inflate bound, not by trusting the header.
  const lying = zipOf([{ name: 'lie.txt', data: 'w'.repeat(50_000), deflate: true }]);
  const central = lying.length - 22 - (46 + 'lie.txt'.length); // start of the last central-directory record
  lying.writeUInt32LE(7, central + 24); // under-report the uncompressed size
  assert.equal(zipEntries(lying, ['lie.txt'], 1000), null, 'a header that under-reports the real size cannot bypass the inflate cap');
});
