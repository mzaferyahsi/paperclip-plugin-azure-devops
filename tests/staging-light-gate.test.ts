import assert from 'node:assert/strict';
import test from 'node:test';
import { classify, normalizePath, requiredFunctions, validSensitiveGlobs } from '../src/gate/staging-policy.ts';
import { parseConfig, stagingLightGateOf, validateConfig } from '../src/config.ts';
import { dutyOn, setDuty } from '../src/ui/matrix.ts';
import { getConfig, saveConfig } from '../src/ui/api.ts';
import { FakeAdo } from './fake-ado.ts';
import { AUTHOR_AGENT, REVIEWER_AGENT, baseConfig } from './test-host.ts';
import { toolsForRole } from '../src/ui/setup.ts';

const globs = ['apps/api/src/auth/**', 'packages/ledger/migrations/*.sql', '**/secret?.ts'];
const light = { enabled: true, sensitiveGlobs: globs };
const complete = (...paths: string[]) => ({ state: 'complete' as const, paths });

test('ordinary changes require only TechLead in the fixed scope and preserve the old list elsewhere', () => {
  const legacy = ['qa', 'security'];
  assert.deepEqual(requiredFunctions(true, complete('README.md'), light, legacy).required, ['techlead']);
  assert.equal(requiredFunctions(false, complete('README.md'), light, legacy).required, legacy);
  assert.equal(requiredFunctions(true, complete('README.md'), { ...light, enabled: false }, legacy).required, legacy);
});

test('each sensitive glob matches, including nested, case-insensitive and root globstar matches', () => {
  for (const [i, path] of ['/Apps/API/src/Auth/session.ts', 'packages/ledger/migrations/0001.sql', '/Secret1.ts'].entries()) {
    const result = classify(complete(path), globs);
    assert.equal(result.state, 'sensitive');
    assert.deepEqual(result.matchedGlobs, [globs[i]]);
    assert.deepEqual(requiredFunctions(true, complete(path), light, []).required, ['techlead', 'security']);
  }
  assert.equal(classify(complete('packages/ledger/migrations/nested/0001.sql', 'secret12.ts'), globs).state, 'ordinary');
  assert.equal(classify(complete('apps/api/src/author.ts'), globs).state, 'ordinary');
});

test('both sides of a rename count and audit path samples are bounded', () => {
  for (const paths of [['/apps/api/src/auth/old.ts', '/docs/new.ts'], ['/docs/old.ts', '/apps/api/src/auth/new.ts']]) {
    assert.equal(classify(complete(...paths), globs).state, 'sensitive');
  }
  const result = classify(complete(...Array.from({ length: 12 }, (_, i) => `secret${i % 10}.ts`)), globs);
  assert.equal(result.pathCount, 12);
  assert.equal(result.paths.length, 10);
});

test('incomplete and unavailable evidence require Security', () => {
  for (const evidence of [
    { state: 'incomplete', reason: 'page_invalid' },
    { state: 'unavailable', reason: 'changes_unreadable' },
  ] as const) {
    assert.deepEqual(requiredFunctions(true, evidence, light, []).required, ['techlead', 'security']);
  }
});

test('ambiguous paths fail closed and glob syntax is bounded', () => {
  for (const path of ['', '/', '//src/a', 'src//a', '../a', 'src/./a', 'src/../a', 'a\\b', 'a\0b', 'a\nb']) {
    assert.equal(normalizePath(path), null);
    assert.equal(classify(complete(path), globs).state, 'incomplete');
  }
  assert.equal(normalizePath('/apps/README.md'), 'apps/README.md');
  assert.equal(classify(complete('src/../a'), globs).state, 'incomplete');
  for (const invalid of [[''], ['[x]'], ['/root'], ['src/../a'], ['a'.repeat(201)], Array(51).fill('a'), [7]]) {
    assert.equal(validSensitiveGlobs(invalid), false);
  }
  assert.equal(validSensitiveGlobs(globs), true);
});

const security = 'a0000000-0000-4000-8000-000000000004';
const settings = () => {
  const fake = new FakeAdo();
  fake.org = 'alroze';
  fake.project.name = 'alroze-technologies';
  return baseConfig(fake, {
    roles: { authorAgentIds: [AUTHOR_AGENT], reviewerAgentIds: [REVIEWER_AGENT, security] },
    approval: { verdictFunctions: { techlead: [REVIEWER_AGENT], security: [security] }, stagingLightGate: light },
    platformAdmin: { autoComplete: { enabled: true, proposerAgentIds: [AUTHOR_AGENT], requiredVerdictFunctions: [] } },
  });
};

test('staging light gate is off by default and rejects invalid setting shapes and unknown keys', () => {
  assert.deepEqual(stagingLightGateOf(parseConfig({})), { enabled: false, sensitiveGlobs: [] });
  for (const stagingLightGate of [null, [], true, { enable: true }, { enabled: 'true' }, { sensitiveGlobs: null }, { sensitiveGlobs: ['../a'] }]) {
    assert.throws(() => parseConfig({ approval: { stagingLightGate } }), /Invalid approval\.stagingLightGate/);
  }
});

test('light gate validates scope, reviewer duties, separation and non-empty globs', () => {
  const raw = settings();
  assert.deepEqual(validateConfig(parseConfig(raw)).errors, []);
  const check = (override: object, message: RegExp) =>
    assert.match(validateConfig(parseConfig({ ...raw, ...override })).errors.join('\n'), message);
  check({ projects: [] }, /fixed KippiOwl/);
  check({ projects: [{ ...raw.projects[0], repositories: ['widgets'] }] }, /fixed KippiOwl/);
  check({ ...raw, approval: { verdictFunctions: { techlead: [AUTHOR_AGENT], security: [security] }, stagingLightGate: light } }, /must be a reviewer/);
  check({ ...raw, approval: { approverAgentIds: [REVIEWER_AGENT], verdictFunctions: { techlead: [REVIEWER_AGENT], security: [security] }, stagingLightGate: light } }, /cannot also be an approver/);
  check({ ...raw, approval: { verdictFunctions: { techlead: [security], security: [security] }, stagingLightGate: light } }, /cannot also be an approver or a Security/);
  check({ ...raw, approval: { verdictFunctions: { techlead: [REVIEWER_AGENT] }, stagingLightGate: light } }, /requires reviewer agents for security/);
  check({ ...raw, approval: { verdictFunctions: { security: [security] }, stagingLightGate: light } }, /requires reviewer agents for techlead/);
  check({ ...raw, approval: { stagingLightGate: { ...light, sensitiveGlobs: [] } } }, /at least one sensitive glob/);
  check({ ...raw, approval: { stagingLightGate: { ...light, enabled: false } } }, /requiredVerdictFunctions must include security/);
  assert.deepEqual(validateConfig(parseConfig({ ...raw, platformAdmin: { autoComplete: { enabled: false } } })).errors, []);
});

test('loading settings, changing verdict duties and saving preserves the light gate block', async (t) => {
  const raw = settings();
  let saved: unknown;
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    if (init.method === 'GET') return Response.json({ configJson: raw });
    saved = JSON.parse(String(init.body)).configJson;
    return new Response(null, { status: 204 });
  });
  const loaded = await getConfig('company');
  const edited = setDuty(loaded, 'techlead', 'another-lead', true);
  assert.equal(dutyOn(edited, 'techlead', 'another-lead'), true);
  assert.equal(dutyOn(edited, 'reviewer', 'another-lead'), true);
  assert.equal(dutyOn(setDuty(edited, 'reviewer', 'another-lead', false), 'techlead', 'another-lead'), false);
  await saveConfig('company', edited);
  assert.deepEqual(stagingLightGateOf(parseConfig(saved)), light);
});


test('role profiles expose native completion to authors only when the light gate is enabled', () => {
  const tools = [{ name: 'ado_pr_complete_apply', cls: 'G' as const, role: 'proposer' }];
  assert.deepEqual(toolsForRole(tools, 'author'), []);
  assert.deepEqual(toolsForRole(tools, 'author', true), ['mzaferyahsi.azure-devops:ado_pr_complete_apply']);
  assert.deepEqual(toolsForRole(tools, 'reviewer', true), []);
});
