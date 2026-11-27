import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// The Paperclip host checks the leading token of each migration statement and rejects a comment there (ALRAA-3220: 0.18.1 migration 009).
// 001-008 are shipped and already applied, so only newer files are held to this rule.
const dir = join(import.meta.dirname, '..', 'migrations');
const newer = readdirSync(dir).filter((f) => /^\d{3}_.*\.sql$/.test(f) && Number(f.slice(0, 3)) >= 9);

test('migration 009 is checked', () => assert.ok(newer.includes('009_effect_owner_outcome.sql')));

for (const file of newer) {
  test(`${file}: every statement starts with a keyword, not a comment`, () => {
    const statements = readFileSync(join(dir, file), 'utf8').split(';').map((s) => s.trim()).filter(Boolean);
    assert.ok(statements.length > 0);
    for (const s of statements) assert.match(s, /^(ALTER|CREATE|INSERT|UPDATE|DROP)\b/i);
  });
}
