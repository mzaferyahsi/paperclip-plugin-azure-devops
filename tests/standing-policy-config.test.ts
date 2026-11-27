// Standing approval (ALRAA-3117): configuration rules, the 35-day cap, and the tool surface (read only, no agent-side create or revoke).
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseConfig, validateConfig, type Config } from '../src/config.ts';
import { TOOLS } from '../src/tools/catalog.ts';
import { scopeHashOf, scopeOf } from '../src/standing/model.ts';
import { PROJECT, PROPOSER, U, rawConfig } from './bundle-helpers.ts';

const OPERATOR = U(11);
const VALID = {
  enabled: true, policyId: 'kippiowl-staging-standing', grantRef: 'ALRAA-3112#doc-rev-7', grantIssueId: U(900), projectId: PROJECT,
  buildPipelineId: 140, deployPipelineId: 138, environment: 'kippiowl-staging', environmentId: 7, proposerAgentIds: [PROPOSER], approverUserIds: ['user-1'],
  notBefore: '2026-11-20T00:00:00Z', expiresAt: '2026-12-20T00:00:00Z', maxCommitsBehind: 5, maxRunsPerDay: 5,
};
function raw(sa: Record<string, unknown> = {}, roles: Record<string, unknown> = {}) {
  const r = rawConfig() as Record<string, any>;
  r.roles.operatorAgentIds = [PROPOSER, OPERATOR];
  r.projects[0].name = 'alroze-technologies'; // the fixed project (ALRAA-3117)
  r.roles = { ...r.roles, ...roles };
  r.platformAdmin.deployApproval.standingApproval = { ...VALID, ...sa };
  return r;
}
const errorsOf = (r: unknown): string[] => validateConfig(parseConfig(r) as Config).errors.filter((e) => e.includes('standingApproval'));

test('the standing block is off by default and then validates clean', () => {
  const cfg = parseConfig(rawConfig());
  assert.equal(cfg.platformAdmin.deployApproval.standingApproval.enabled, false);
  assert.deepEqual(errorsOf(rawConfig()), []);
  assert.deepEqual(errorsOf(raw()), [], 'the valid enabled block has no standing error');
  const off = parseConfig(raw({ enabled: false, policyId: '' }));
  assert.equal(off.platformAdmin.deployApproval.standingApproval.enabled, false);
});

test('unknown keys and wrong types are refused by the strict parser', () => {
  assert.throws(() => parseConfig(raw({ autoApprove: true })), /standingApproval/);
  assert.throws(() => parseConfig(raw({ enabled: 'yes' })), /standingApproval/);
  assert.throws(() => parseConfig(raw({ maxRunsPerDay: '5' })), /standingApproval/);
});

const bad: Array<[string, Record<string, unknown>, RegExp, Record<string, unknown>?]> = [
  ['policyId shape', { policyId: 'A' }, /policyId/],
  ['grantRef empty', { grantRef: ' ' }, /grantRef/],
  ['grantIssueId not an id', { grantIssueId: 'ALRAA-900' }, /grantIssueId/],
  ['unknown project', { projectId: U(77) }, /projectId/],
  ['environment not on the staging list', { environment: 'kippiowl-prod' }, /environment must be one/],
  ['no environment id', { environmentId: 0 }, /environmentId is required/],
  ['pipeline 140 not in the build list', { buildPipelineId: 141 }, /buildPipelineId must be in/],
  ['pipeline 138 not in the deploy list', { deployPipelineId: 139 }, /deployPipelineId must be in/],
  ['the same pipeline twice', { deployPipelineId: 140 }, /must differ/],
  ['no proposer', { proposerAgentIds: [] }, /needs one or two/],
  ['a proposer who is not an operator', { proposerAgentIds: [U(12)] }, /roles.operatorAgentIds/],
  ['no approver user', { approverUserIds: [] }, /approverUserIds is required/],
  ['expiry before the start', { expiresAt: '2026-11-19T00:00:00Z' }, /after notBefore/],
  ['a window of 36 days', { expiresAt: '2026-12-26T00:00:00Z' }, /35 days/],
  ['a time that is not a time', { notBefore: 'soon' }, /ISO 8601/],
  ['zero runs a day', { maxRunsPerDay: 0 }, /maxRunsPerDay must be between 1 and 20/],
  ['too many commits behind', { maxCommitsBehind: 21 }, /maxCommitsBehind must be between 0 and 20/],
];
for (const [name, over, re] of bad) {
  test(`standing validation refuses: ${name}`, () => {
    const errs = errorsOf(raw(over));
    assert.ok(errs.some((e) => re.test(e)), `expected ${re} in ${JSON.stringify(errs)}`);
  });
}

test('a proposer that is also a reviewer or the deploy approver is refused', () => {
  const r = raw({ proposerAgentIds: [OPERATOR] }, { reviewerAgentIds: [OPERATOR] });
  assert.ok(errorsOf(r).some((e) => /cannot be a reviewer/.test(e)));
  const approver = raw({}); (approver.platformAdmin.deployApproval as Record<string, unknown>).approverAgentIds = [PROPOSER];
  assert.ok(errorsOf(approver).some((e) => /cannot be a reviewer, a release attestation agent or an approver/.test(e)));
});

test('a window of exactly 35 days is allowed; 35 days and one second is not', () => {
  assert.deepEqual(errorsOf(raw({ notBefore: '2026-11-20T00:00:00Z', expiresAt: '2026-12-25T00:00:00Z' })), []);
  assert.ok(errorsOf(raw({ notBefore: '2026-11-20T00:00:00Z', expiresAt: '2026-12-25T00:00:01Z' })).some((e) => /35 days/.test(e)));
});

test('the fixed scope holds in configuration: another organisation, project or pipeline is refused, even when it is in the general allowlists', () => {
  const withOrg = (name: string) => { const r = raw(); r.organization = { name }; return r; };
  assert.ok(errorsOf(withOrg('other-org')).some(e => /organization must be alroze/.test(e)), 'organisation');
  const otherProject = () => { const r = raw(); r.projects[0].name = 'alroze-other'; return r; };
  assert.ok(errorsOf(otherProject()).some(e => /must be the alroze-technologies project/.test(e)), 'project');
  const otherPipeline = () => { const r = raw({ buildPipelineId: 141 }); r.platformAdmin.deployApproval.buildPipelineIds = [140, 141]; return r; };
  assert.ok(errorsOf(otherPipeline()).some(e => /pipelines are fixed/.test(e)), 'pipeline 141 is in the allowlist but not the fixed scope');
  const prodEnv = () => { const r = raw({ environment: 'kippiowl-prod' }); r.platformAdmin.environments = ['kippiowl-staging', 'kippiowl-prod']; r.platformAdmin.deployApproval.environments = ['kippiowl-staging', 'kippiowl-prod']; return r; };
  assert.ok(validateConfig(parseConfig(prodEnv()) as Config).errors.some(e => /non-production/.test(e)), 'a production environment is refused');
});

test('the scope is the hash: any change in the scope is a new revision, a switch is not', () => {
  const h = (over: Record<string, unknown> = {}) => scopeHashOf(scopeOf(parseConfig(raw(over))));
  assert.equal(h(), h({ enabled: false }));
  assert.notEqual(h(), h({ expiresAt: '2026-12-19T00:00:00Z' }));
  assert.notEqual(h(), h({ maxRunsPerDay: 4 }));
  assert.notEqual(h(), h({ proposerAgentIds: [OPERATOR] }));
});

test('the agent surface is read only: one get tool, and nothing that creates, revokes or activates a policy', () => {
  const t = TOOLS.find((x) => x.name === 'ado_standing_policy_get');
  assert.ok(t, 'the read tool exists');
  assert.equal(t!.cls, 'R');
  const names = TOOLS.map((x) => x.name).filter((n) => /standing/.test(n));
  assert.deepEqual(names, ['ado_standing_policy_get']);
});
