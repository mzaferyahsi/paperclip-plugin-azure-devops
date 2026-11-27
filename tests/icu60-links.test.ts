import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureIcu60SonameDir, planIcu60Sonames, releaseIcu60SonameDir } from './icu60-links.ts';

const SONAMES = ['libicuuc.so.60', 'libicui18n.so.60', 'libicudata.so.60'];

function fixture(withSonames: boolean, withRealFiles: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), 'icu60-test-'));
  for (const name of SONAMES) {
    if (withRealFiles) writeFileSync(join(dir, `${name}.2`), 'x');
    if (withSonames) symlinkSync(join(dir, `${name}.2`), join(dir, name));
  }
  return dir;
}

test('icu60 plan: links missing with bundled .so.60.2 files present -> symlink plan', () => {
  const dir = fixture(false, true);
  const plan = planIcu60Sonames(dir, 'linux', 'x64');
  assert.equal(plan.action, 'symlink');
  assert.equal(plan.links.length, 3);
  assert.deepEqual(plan.links.map((l) => l.link.split('/').pop()).sort(), [...SONAMES].sort());
  // no-op on other platforms: nothing bundled, runner-independent
  assert.equal(planIcu60Sonames(dir, 'linux', 'arm64').action, 'skip');
  assert.equal(planIcu60Sonames(dir, 'darwin', 'x64').action, 'skip');
  rmSync(dir, { recursive: true, force: true });
});

test('icu60 plan: soname links already exist -> already-linked (no-op)', () => {
  const dir = fixture(true, true);
  assert.equal(planIcu60Sonames(dir, 'linux', 'x64').action, 'already-linked');
  const made = ensureIcu60SonameDir(dir, 'linux', 'x64');
  assert.equal(made, null);
  assert.deepEqual(readdirSync(dir).sort(), [...SONAMES, ...SONAMES.map((n) => `${n}.2`)].sort());
  assert.equal(ensureIcu60SonameDir(dir, 'darwin', 'x64'), null);
  assert.equal(ensureIcu60SonameDir(dir, 'linux', 'arm64'), null);
  rmSync(dir, { recursive: true, force: true });
});

test('icu60 plan: bundled .so.60.2 files missing and links missing -> fail naming them', () => {
  const dir = fixture(false, false);
  const plan = planIcu60Sonames(dir, 'linux', 'x64');
  assert.equal(plan.action, 'fail');
  assert.deepEqual(plan.missing, SONAMES.map((n) => join(dir, `${n}.2`)));
  assert.throws(() => ensureIcu60SonameDir(dir, 'linux', 'x64'), /libicuuc\.so\.60\.2/);
  rmSync(dir, { recursive: true, force: true });
});

test('icu60 plan: non-linux-x64 platforms are a no-op even with nothing bundled', () => {
  const dir = fixture(false, false);
  assert.equal(planIcu60Sonames(dir, 'darwin', 'x64').action, 'skip');
  assert.equal(planIcu60Sonames(dir, 'linux', 'arm64').action, 'skip');
  rmSync(dir, { recursive: true, force: true });
});

test('icu60 ensure: creates a temp dir with symlinks, does not touch the lib dir, and releases it', () => {
  const dir = fixture(false, true);
  const before = readdirSync(dir).sort();
  const tmp = ensureIcu60SonameDir(dir, 'linux', 'x64');
  assert.ok(tmp);
  assert.deepEqual(readdirSync(dir).sort(), before); // node_modules never mutated
  assert.deepEqual(readdirSync(tmp!).sort(), [...SONAMES].sort());
  releaseIcu60SonameDir(tmp);
  assert.equal(existsSync(tmp!), false);
  rmSync(dir, { recursive: true, force: true });
});
