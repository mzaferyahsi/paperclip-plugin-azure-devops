// Standing approval (ALRAA-3117): the pure rules. Every refusal code is reached by a table row; the live reads are plain values here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseConfig, type Config } from '../src/config.ts';
import { deployTargetsOf, evaluateStandingRun, liveChecks, cheapChecks, scopeHashOf, scopeOf, type CurrentState, type LiveFacts, type Revision, type StandingRequest } from '../src/standing/model.ts';
import { DIGEST, REPO, COMMIT, PROJECT, PROPOSER, U, AUTHOR_ID, rawConfig } from './bundle-helpers.ts';
import type { RunFacts } from '../src/bundle/model.ts';

const OPERATOR = U(11);
const NOW = Date.parse('2026-11-25T12:00:00Z');
const cur = (hash: string, enabled = true): CurrentState => ({ enabled, hash });

function cfgStanding(sa: Record<string, unknown> = {}): Config {
  const raw = rawConfig() as Record<string, any>;
  raw.roles.operatorAgentIds = [PROPOSER, OPERATOR];
  raw.platformAdmin.deployApproval.standingApproval = {
    enabled: true, policyId: 'kippiowl-staging-standing', grantRef: 'ALRAA-3112#doc-rev-7', grantIssueId: U(900), projectId: PROJECT,
    buildPipelineId: 140, deployPipelineId: 138, environment: 'kippiowl-staging', environmentId: 7, proposerAgentIds: [PROPOSER], approverUserIds: ['user-1'],
    notBefore: '2026-11-20T00:00:00Z', expiresAt: '2026-12-20T00:00:00Z', maxCommitsBehind: 5, maxRunsPerDay: 5, ...sa,
  };
  return parseConfig(raw);
}

function revisionFor(cfg: Config, over: Partial<Revision> = {}): Revision {
  const scope = scopeOf(cfg);
  return { policyId: scope.policyId, revision: 2, configHash: scopeHashOf(scope), state: 'active', scope, grantRef: scope.grantRef, interactionId: U(1), approvedByUserId: 'user-1', approvedAt: '2026-11-25T09:00:00Z', notBefore: scope.notBefore, expiresAt: scope.expiresAt, createdAt: '2026-11-25T09:00:00Z', configGeneration: 1, ...over };
}

const buildReq = (over: Partial<StandingRequest> = {}): StandingRequest => ({ org: 'alroze', projectName: 'alroze-technologies', projectId: PROJECT, pipelineId: 140, branch: 'refs/heads/main', commit: COMMIT, parameters: {}, initiatorAgentId: PROPOSER, initiatorIsApprover: false, ...over });
const deployReq = (over: Partial<StandingRequest> = {}, params: Record<string, string> = {}): StandingRequest => buildReq({ pipelineId: 138, parameters: { imageReference: `${REPO}@${DIGEST}`, sourceCommit: COMMIT, buildId: '500', ...params }, ...over });

function goodRun(over: Partial<RunFacts> = {}): RunFacts {
  return { id: 500, definitionId: 140, status: 'completed', result: 'succeeded', sourceVersion: COMMIT, sourceBranch: 'refs/heads/main', reason: 'manual', requestedForId: AUTHOR_ID, requestedById: AUTHOR_ID, queueTime: null, templateParameters: {}, variables: {}, resources: { repositories: {}, extra: [] }, ...over };
}
const goodProv = { ok: true as const, digest: DIGEST, imageReference: `${REPO}@${DIGEST}`, sourceCommit: COMMIT, buildId: 500 };
/** An expanded pipeline with one deployment job per environment name, as the preview returns it. */
const yamlOf = (envs: string[]): string => ['jobs:', ...envs.map((e, i) => `- deployment: d${i}\n  environment: ${e}`)].join('\n') + '\n';
function live(over: Partial<LiveFacts> = {}): LiveFacts {
  return { authorId: AUTHOR_ID, main: { contains: true, behind: 0 }, previewYaml: yamlOf(['kippiowl-staging']), latestRevision: 3, environmentId: 7, build: { run: goodRun(), provenance: goodProv }, ...over };
}

test('deployTargetsOf reads the environment of every deployment job and refuses what it cannot read', () => {
  const t = (y: string) => deployTargetsOf(y);
  assert.deepEqual(t('jobs:\n- deployment: d\n  environment: kippiowl-staging\n'), { ok: true, environments: ['kippiowl-staging'], deployments: 1 });
  assert.deepEqual(t("jobs:\n- deployment: d\n  environment: 'kippiowl-staging'\n"), { ok: true, environments: ['kippiowl-staging'], deployments: 1 });
  assert.deepEqual(t('jobs:\n- deployment: d\n  environment: { name: kippiowl-staging, resourceType: VirtualMachine }\n'), { ok: true, environments: ['kippiowl-staging'], deployments: 1 }, 'flow form of the environment');
  assert.deepEqual(t('jobs:\n- deployment: d\n  environment:\n    name: kippiowl-staging\n    resourceType: VirtualMachine\n'), { ok: true, environments: ['kippiowl-staging'], deployments: 1 }, 'mapping form');
  assert.deepEqual(t('jobs:\n- deployment: d\n  environment: kippiowl-staging\n- deployment: e\n  environment: kippiowl-prod\n'), { ok: true, environments: ['kippiowl-staging', 'kippiowl-prod'], deployments: 2 });
  assert.deepEqual(t('jobs:\n- deployment: d\n  environment: kippiowl-staging\n  strategy:\n    runOnce:\n      deploy:\n        steps:\n        - script: echo hi\n          env:\n            environment: kippiowl-prod\n'),
    { ok: true, environments: ['kippiowl-staging'], deployments: 1 }, 'an environment key in a step is not a target');
  assert.deepEqual(t('jobs:\n- job: build\n  steps:\n  - script: echo\n    env:\n      environment: kippiowl-prod\n'), { ok: false, code: 'target_missing' }, 'no deployment job');
  assert.deepEqual(t('jobs:\n- deployment: d\n  steps:\n  - script: echo\n'), { ok: false, code: 'target_missing' }, 'a deployment with no environment');
  assert.deepEqual(t('jobs:\n- deployment: d\n  environment: kippiowl-staging\n  environment: kippiowl-prod\n'), { ok: false, code: 'target_ambiguous' });
  assert.deepEqual(t('jobs:\n- deployment: d\n  environment:\n    name: kippiowl-staging\n    name: kippiowl-prod\n'), { ok: false, code: 'target_ambiguous' });
  assert.deepEqual(t('jobs:\n- deployment: d\n  environment:\n    name: kippiowl-staging\n    tags: x\n'), { ok: false, code: 'target_unreadable' });
  assert.deepEqual(t('jobs:\n- deployment: d\n  environment: $(envName)\n'), { ok: false, code: 'target_unreadable' });
  assert.deepEqual(t('jobs:\n- deployment: d\n  environment: kippiowl-staging/../kippiowl-prod\n'), { ok: false, code: 'target_unreadable' }, 'a path-like value');
  assert.deepEqual(t('jobs:\n- {deployment: d, environment: kippiowl-staging}\n'), { ok: false, code: 'target_unparsed' }, 'a deployment in a flow mapping');
  assert.deepEqual(t('steps:\n- script: echo hi\n'), { ok: false, code: 'target_missing' });
});

test('deployTargetsOf walks the job containers: every deployment job is read, whatever the key style, and nothing else counts (ALRAA-3117 round 4)', () => {
  const t = (y: string) => deployTargetsOf(y);
  const ok = (environments: string[], deployments: number) => ({ ok: true, environments, deployments });
  assert.deepEqual(t('jobs:\n- "deployment": d\n  "environment": kippiowl-staging\n'), ok(['kippiowl-staging'], 1), 'quoted keys are keys');
  assert.deepEqual(t("stages:\n- stage: s\n  jobs:\n  - deployment: d\n    environment: kippiowl-staging\n"), ok(['kippiowl-staging'], 1), 'a deployment in a stage');
  assert.deepEqual(t('stages:\n- stage: a\n  jobs:\n  - deployment: d\n    environment: kippiowl-staging\n- stage: b\n  jobs:\n  - deployment: e\n    environment: kippiowl-prod\n'),
    ok(['kippiowl-staging', 'kippiowl-prod'], 2), 'two stages, both read');
  assert.deepEqual(t('jobs:\n- job: build\n  steps:\n  - script: |\n      echo\n      - deployment: x\n        environment: kippiowl-prod\n- deployment: d\n  environment: kippiowl-staging\n'),
    ok(['kippiowl-staging'], 1), 'a deployment written inside a script is text, not a job');
  assert.deepEqual(t('jobs:\n- job: build\n  steps:\n  - script: |\n      echo\n      - deployment: x\n        environment: kippiowl-prod\n'), { ok: false, code: 'target_missing' }, 'the script text alone is no deployment');
  assert.deepEqual(t('jobs:\n- deployment: d\n  environment: kippiowl-staging\n  steps:\n  - script: echo\n    deployment: nested\n'), { ok: false, code: 'target_unparsed' }, 'a deployment key inside a step refuses');
  assert.deepEqual(t('variables:\n  deployment: x\njobs:\n- deployment: d\n  environment: kippiowl-staging\n'), { ok: false, code: 'target_unparsed' }, 'a deployment key outside a job refuses');
  assert.deepEqual(t('jobs: [ {deployment: d, environment: kippiowl-staging} ]\n'), { ok: false, code: 'target_unparsed' }, 'a job container in flow form refuses');
  assert.deepEqual(t('jobs:\n  deployment: d\n  environment: kippiowl-staging\n'), { ok: false, code: 'target_unparsed' }, 'jobs that are not a sequence refuse');
  assert.deepEqual(t('jobs:\n- deployment: d\n  environment: &e kippiowl-staging\n'), { ok: false, code: 'target_unparsed' }, 'an anchor refuses');
  assert.deepEqual(t('jobs:\n- deployment: d\n  environment: *e\n'), { ok: false, code: 'target_unparsed' }, 'an alias refuses');
  assert.deepEqual(t('jobs:\n- deployment: d\n  environment: kippiowl-staging\n---\njobs: []\n'), { ok: false, code: 'target_unparsed' }, 'a second document refuses');
  assert.deepEqual(t('jobs:\n\t- deployment: d\n'), { ok: false, code: 'target_unparsed' }, 'tab indentation refuses');
  assert.deepEqual(t('jobs:\n- deployment: d\n  environment: kippiowl-staging\n  displayName: a\n    b\n'), { ok: false, code: 'target_unparsed' }, 'a multi-line plain value refuses');
  assert.deepEqual(t('jobs:\n- deployment: d\n  environment: "kippiowl-staging\n'), { ok: false, code: 'target_unparsed' }, 'an unclosed quote refuses');
  assert.deepEqual(t('jobs:\n- deployment: d\n  environment: kippiowl-staging\n- deployment: e\n  environment: {name: kippiowl-staging, resourceType: VirtualMachine, resourceName: vm1}\n'),
    { ok: false, code: 'target_unreadable' }, 'an environment mapping with an extra key refuses');
  assert.deepEqual(t(''), { ok: false, code: 'target_missing' });
});

test('deployTargetsOf reads every line: a bare CR or a Unicode line separator refuses, and mixed CRLF and LF endings are read in full (ALRAA-3117 iteration 4)', () => {
  const t = (y: string) => deployTargetsOf(y);
  const ok = (environments: string[], deployments: number) => ({ ok: true, environments, deployments });
  const ls = String.fromCharCode(0x2028), nel = String.fromCharCode(0x85);
  // A comment chunk after a bare CR, then a deployment job: the job must not be skipped with the comment.
  assert.deepEqual(t('jobs:\n- job: build\n  steps:\n  - script: echo\r# comment\r- deployment: p\r  environment: kippiowl-prod\n- deployment: d\n  environment: kippiowl-staging\n'),
    { ok: false, code: 'target_unparsed' }, 'a bare CR before a comment refuses');
  assert.deepEqual(t('jobs:\n- deployment: d\n  environment: kippiowl-staging\r# a comment\r- deployment: e\r  environment: kippiowl-prod\n'),
    { ok: false, code: 'target_unparsed' }, 'bare CRs around a comment refuse');
  assert.deepEqual(t('jobs:\r\n- deployment: d\r\n  environment: kippiowl-staging\n# a comment\r\n- deployment: e\n  environment: kippiowl-prod\r\n'),
    ok(['kippiowl-staging', 'kippiowl-prod'], 2), 'mixed CRLF and LF endings are read in full');
  assert.deepEqual(t(`jobs:\n- deployment: d\n  environment: kippiowl-staging${ls}- deployment: e\n  environment: kippiowl-prod\n`), { ok: false, code: 'target_unparsed' }, 'a Unicode line separator refuses');
  assert.deepEqual(t(`jobs:\n- deployment: d\n  environment: kippiowl-staging${nel}- deployment: e\n  environment: kippiowl-prod\n`), { ok: false, code: 'target_unparsed' }, 'a next-line character refuses');
});

test('scope hash changes with every policy field and is blind to the on/off switch', () => {
  const base = cfgStanding();
  const h0 = scopeHashOf(scopeOf(base));
  assert.equal(h0, scopeHashOf(scopeOf(cfgStanding())), 'same config, same hash');
  assert.equal(h0, scopeHashOf(scopeOf(cfgStanding({ enabled: false }))), 'switching off is not a scope change');
  for (const change of [{ expiresAt: '2026-12-21T00:00:00Z' }, { maxRunsPerDay: 6 }, { maxCommitsBehind: 4 }, { grantRef: 'ALRAA-3112#doc-rev-8' }, { approverUserIds: ['user-2'] }, { grantIssueId: U(901) }]) {
    assert.notEqual(scopeHashOf(scopeOf(cfgStanding(change))), h0, JSON.stringify(change));
  }
});

test('a pipeline run on main for 140 with the commit in main needs no parameters and matches', () => {
  const cfg = cfgStanding();
  const rev = revisionFor(cfg);
  assert.deepEqual(cheapChecks(rev, buildReq(), NOW, cur(rev.configHash)), { ok: true });
  assert.deepEqual(liveChecks(rev, buildReq(), live({ build: null })), { ok: true });
});

test('a deploy run for 138 with verified provenance matches', () => {
  const cfg = cfgStanding();
  const rev = revisionFor(cfg);
  assert.deepEqual(cheapChecks(rev, deployReq(), NOW, cur(rev.configHash)), { ok: true });
  assert.deepEqual(liveChecks(rev, deployReq(), live()), { ok: true });
});

type Case = { name: string; rev?: (c: Config) => Revision | null; req?: Partial<StandingRequest> | ((c: Config) => StandingRequest); hash?: string; now?: number; code: string; live?: Partial<LiveFacts>; deploy?: boolean };
const cheapCases: Case[] = [
  { name: 'no revision at all', rev: () => null, code: 'no_active_revision' },
  { name: 'a revoked revision', rev: (c) => revisionFor(c, { state: 'revoked' }), code: 'no_active_revision' },
  { name: 'a pending activation is not a policy', rev: (c) => revisionFor(c, { state: 'pending' }), code: 'no_active_revision' },
  { name: 'before the window', now: Date.parse('2026-11-19T00:00:00Z'), code: 'not_yet_active' },
  { name: 'after the window', now: Date.parse('2026-12-20T00:00:00Z'), code: 'expired' },
  { name: 'the configuration changed since activation', hash: 'f'.repeat(64), code: 'config_changed' },
  { name: 'another project', req: { projectId: U(77) }, code: 'org_or_project' },
  { name: 'another organisation', req: { org: 'other-org' }, code: 'org_or_project' },
  { name: 'another project name, even with the configured id', req: { projectName: 'alroze-other' }, code: 'org_or_project' },
  { name: 'a pipeline id from another run of the same project', req: { pipelineId: 141 }, code: 'pipeline_out_of_scope' },
  { name: 'an agent that is not a proposer', req: { initiatorAgentId: OPERATOR }, code: 'not_proposer' },
  { name: 'a proposer who also approves', req: (c) => ({ ...buildReq(), initiatorIsApprover: true }), code: 'approver_initiator' },
  { name: 'a PR merge ref instead of main', req: { branch: 'refs/pull/12/merge' }, code: 'branch' },
  { name: 'a feature branch', req: { branch: 'feature/x' }, code: 'branch' },
  { name: 'a production pipeline', req: { pipelineId: 999 }, code: 'pipeline_out_of_scope' },
  { name: 'no commit given', req: { commit: null }, code: 'commit_required' },
  { name: 'a short commit', req: { commit: 'abc123' }, code: 'commit_required' },
  { name: '140 with a template parameter', req: { parameters: { foo: 'bar' } }, code: 'parameters' },
  { name: '138 missing buildId', deploy: true, req: () => ({ ...deployReq(), parameters: { imageReference: `${REPO}@${DIGEST}`, sourceCommit: COMMIT } }), code: 'parameters' },
  { name: '138 with an extra variable name', deploy: true, req: () => deployReq({}, { extra: 'x' }), code: 'parameters' },
  { name: '138 with a non-numeric buildId', deploy: true, req: () => deployReq({}, { buildId: 'abc' }), code: 'parameters' },
  { name: '138 with an image of another repository', deploy: true, req: () => deployReq({}, { imageReference: `other.io/x@${DIGEST}` }), code: 'parameters' },
  { name: '138 with a tag instead of a digest', deploy: true, req: () => deployReq({}, { imageReference: `${REPO}:latest` }), code: 'parameters' },
  { name: '138 whose sourceCommit is not the run commit', deploy: true, req: () => deployReq({}, { sourceCommit: 'b'.repeat(40) }), code: 'commit_mismatch' },
];
for (const c of cheapCases) {
  test(`refused before any live read: ${c.name}`, () => {
    const cfg = cfgStanding();
    const rev = c.rev ? c.rev(cfg) : revisionFor(cfg);
    const base = c.deploy ? deployReq() : buildReq();
    const req = typeof c.req === 'function' ? c.req(cfg) : { ...base, ...(c.req ?? {}) };
    const verdict = cheapChecks(rev, req, c.now ?? NOW, cur(c.hash ?? rev?.configHash ?? 'x'));
    assert.deepEqual(verdict, { ok: false, code: c.code });
  });
}

test('evaluateStandingRun reads nothing from ADO when a cheap check refuses', async () => {
  const cfg = cfgStanding();
  let reads = 0;
  const v = await evaluateStandingRun(revisionFor(cfg), buildReq({ branch: 'feature/x' }), NOW, cur(revisionFor(cfg).configHash), async () => { reads++; return live(); });
  assert.equal(v.ok, false); assert.equal((v as { code: string }).code, 'branch');
  assert.equal(reads, 0);
});

const liveCases: Array<{ name: string; req?: 'build' | 'deploy'; live: Partial<LiveFacts>; code: string }> = [
  { name: 'commit not in main', live: { main: { contains: false, behind: 0 } }, code: 'commit_not_in_main' },
  { name: 'main unreadable', live: { main: null }, code: 'main_unreadable' },
  { name: 'commit too far behind main', live: { main: { contains: true, behind: 6 } }, code: 'commit_too_far_behind' },
  { name: 'definition revision unreadable', live: { latestRevision: null }, code: 'definition_unreadable' },
  { name: 'deploy environment is not staging', req: 'deploy', live: { previewYaml: yamlOf(['kippiowl-prod']) }, code: 'environment_mismatch' },
  { name: 'deploy environment unreadable', req: 'deploy', live: { previewYaml: null }, code: 'environment_unreadable' },
  { name: 'deploy environment id unreadable', req: 'deploy', live: { environmentId: null }, code: 'environment_unreadable' },
  { name: 'the environment name is staging but its id is another environment', req: 'deploy', live: { environmentId: 8 }, code: 'environment_identity_mismatch' },
  { name: 'a deployment whose environment cannot be read', req: 'deploy', live: { previewYaml: 'jobs:\n- deployment: d\n  environment: $(e)\n' }, code: 'target_unreadable' },
  { name: 'an environment key outside any deployment job does not satisfy the check', req: 'deploy', live: { previewYaml: 'steps:\n- script: echo\n  env:\n    environment: kippiowl-staging\n' }, code: 'target_missing' },
  { name: 'deploy has two environments', req: 'deploy', live: { previewYaml: yamlOf(['kippiowl-staging', 'kippiowl-prod']) }, code: 'environment_mismatch' },
  { name: 'the build run does not exist', req: 'deploy', live: { build: { run: null, provenance: goodProv } }, code: 'build_not_found' },
  { name: 'the build is another pipeline', req: 'deploy', live: { build: { run: goodRun({ definitionId: 141 }), provenance: goodProv } }, code: 'build_definition' },
  { name: 'the build was queued by someone else', req: 'deploy', live: { build: { run: goodRun({ requestedForId: U(99) }), provenance: goodProv } }, code: 'build_foreign' },
  { name: 'the build is still running', req: 'deploy', live: { build: { run: goodRun({ status: 'inProgress' }), provenance: goodProv } }, code: 'build_not_completed' },
  { name: 'the build failed', req: 'deploy', live: { build: { run: goodRun({ result: 'failed' }), provenance: goodProv } }, code: 'build_not_succeeded' },
  { name: 'the build ran on another branch', req: 'deploy', live: { build: { run: goodRun({ sourceBranch: 'refs/pull/3/merge' }), provenance: goodProv } }, code: 'build_branch' },
  { name: 'the build ran another commit', req: 'deploy', live: { build: { run: goodRun({ sourceVersion: 'c'.repeat(40) }), provenance: goodProv } }, code: 'build_commit' },
  { name: 'no provenance artifact', req: 'deploy', live: { build: { run: goodRun(), provenance: null } }, code: 'provenance_missing' },
  { name: 'provenance digest malformed', req: 'deploy', live: { build: { run: goodRun(), provenance: { ok: false, reason: 'digest_format' } } }, code: 'provenance_digest_format' },
  { name: 'provenance commit differs', req: 'deploy', live: { build: { run: goodRun(), provenance: { ok: false, reason: 'commit_mismatch' } } }, code: 'provenance_commit_mismatch' },
  { name: 'provenance names another digest than the parameter', req: 'deploy', live: { build: { run: goodRun(), provenance: { ...goodProv, imageReference: `${REPO}@sha256:${'e'.repeat(64)}` } } }, code: 'provenance_reference_mismatch' },
];
for (const c of liveCases) {
  test(`refused after the live reads: ${c.name}`, () => {
    const cfg = cfgStanding(); const rev = revisionFor(cfg);
    const req = c.req === 'deploy' ? deployReq() : buildReq();
    assert.deepEqual(liveChecks(rev, req, live(c.live)), { ok: false, code: c.code });
  });
}

test('a 138 run whose provenance is missing or foreign refuses, even with every parameter right', async () => {
  const cfg = cfgStanding(); const rev = revisionFor(cfg);
  const v = await evaluateStandingRun(rev, deployReq(), NOW, cur(rev.configHash), async () => live({ build: { run: goodRun({ requestedForId: U(42) }), provenance: goodProv } }));
  assert.deepEqual(v, { ok: false, code: 'build_foreign', revision: 2 });
});

test('a switched-off policy refuses even when the revision and the scope still match', () => {
  const cfg = cfgStanding(); const rev = revisionFor(cfg);
  assert.deepEqual(cheapChecks(rev, buildReq(), NOW, cur(rev.configHash, false)), { ok: false, code: 'disabled' });
});

test('a pipeline revision changed after the proposal refuses; an unchanged one passes; a proposal with no pin is not compared', () => {
  const cfg = cfgStanding(); const rev = revisionFor(cfg);
  const applying = (r: StandingRequest) => liveChecks(rev, r, live({ latestRevision: 4 }));
  assert.deepEqual(applying({ ...buildReq(), pinnedRevision: 3 }), { ok: false, code: 'definition_changed' });
  assert.deepEqual(applying({ ...buildReq(), pinnedRevision: 4 }), { ok: true });
  assert.deepEqual(liveChecks(rev, buildReq(), live({ latestRevision: 4 })), { ok: true }, 'at proposal there is nothing to compare with');
});

test('a configuration generation that moved refuses before any live read, even when the hash matches', () => {
  const cfg = cfgStanding(); const rev = revisionFor(cfg);
  assert.deepEqual(cheapChecks(rev, buildReq(), NOW, { enabled: true, hash: rev.configHash, generation: 2 }), { ok: false, code: 'config_generation_changed' });
  assert.deepEqual(cheapChecks(rev, buildReq(), NOW, { enabled: true, hash: rev.configHash, generation: 1 }), { ok: true });
});

test('the scope names the organisation, the project name and the grant issue, so a changed one is a new revision', () => {
  const base = scopeHashOf(scopeOf(cfgStanding()));
  assert.notEqual(scopeHashOf({ ...scopeOf(cfgStanding()), projectName: 'other' }), base);
  assert.notEqual(scopeHashOf({ ...scopeOf(cfgStanding()), org: 'other' }), base);
});
