// healStuckReviewerPolicies over real SQL + the fake ADO server: a queued "Minimum number of reviewers" policy with empty context is refreshed
// by the reviewer identity's own vote (0, wait, restore) and counted as recovered only when a later policy read shows it approved.
// Only the reviewer identity's own positive vote is written; no policy re-evaluation is sent for a reviewer policy.
import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeAdo } from './fake-ado.ts';
import { baseConfig, COMPANY, makeHarness, type Harness } from './test-host.ts';
import { Service } from '../src/service.ts';
import { parseConfig } from '../src/config.ts';

let fake: FakeAdo; let h: Harness | null; let svc: Service;
test.before(async () => {
  fake = await new FakeAdo().start();
  h = await makeHarness(fake);
  if (!h) return;
  svc = new Service(h.host);
});
test.after(async () => { await h?.stop(); await fake.stop(); });

// The harness keeps metrics and logs for the whole file: each test starts with empty arrays so its counts are its own.
const ok = (name: string, fn: () => Promise<void>) => test(name, async (t) => { if (!h) return t.skip('embedded Postgres not available'); h.metrics.length = 0; h.logs.length = 0; await fn(); });
const project = () => parseConfig(baseConfig(fake)).projects[0]!;
const cfg = () => parseConfig(baseConfig(fake));
const BOT = 'reviewer-bot';
const HUMAN = 'human-reviewer';
const REF = 'refs/heads/alice/eng-600-heal';
const look = (pr: number) => svc.syncPr(COMPANY, cfg(), project(), 'r1', pr, 'test');
const stuck = (over: Record<string, unknown> = {}) => ({ status: 'queued', configuration: { isBlocking: true, isEnabled: true, type: { displayName: 'Minimum number of reviewers' } }, ...over }) as any;
const bot = (vote: number) => [{ id: BOT, displayName: 'Paperclip Reviewer', vote }];
const MIN = 60_000;
const count = (name: string) => h!.metrics.filter(([n]) => n === name).length;
const logged = (prefix: string, pr?: number) => h!.logs.filter((l) => l.includes(prefix) && (pr === undefined || l.includes(`"pr":${pr}`))).length;
/** Every vote written to a reviewer identity on this pull request, in order (the body of each reviewer PUT). */
const votesWritten = (pr: number, id = BOT) => fake.calls.filter((c) => c.method === 'PUT' && c.path.includes(`/pullrequests/${pr}/reviewers/${id}`)).map((c) => (c.body as { vote: number }).vote);
/** Every reviewer PUT for this pull request, whoever the identity is. */
const reviewerPuts = (pr: number) => fake.calls.filter((c) => c.method === 'PUT' && c.path.includes(`/pullrequests/${pr}/reviewers/`)).map((c) => decodeURIComponent(c.path.split('/reviewers/')[1]!));
/** Any policy re-evaluation sent for this pull request. Must stay zero for a reviewer policy. */
const policyWrites = (pr: number) => fake.calls.filter((c) => c.method === 'PATCH' && c.path.includes(`/policy/evaluations/ev-${pr}-`)).length;
const voteOf = (pr: number, id = BOT) => fake.prs.get(pr)!.reviewers.find((r) => r.id === id)?.vote ?? 0;
const hookSleep = (fn: () => void) => { h!.host.clientDeps = { ...h!.host.clientDeps, sleep: async () => fn() }; };
const resetSleep = () => { h!.host.clientDeps = { ...h!.host.clientDeps, sleep: async () => {} }; };
const hourAligned = () => { h!.now.t = Math.ceil(h!.now.t / 3600_000) * 3600_000 + 60_000; };
const add = (pr: number, reviewers: Array<{ id: string; displayName: string; vote: number }>, evals: unknown[]) => {
  fake.addPr({ pullRequestId: pr, title: 'Stuck reviewer policy', sourceRefName: REF, reviewers });
  // Azure DevOps evaluation ids are unique per evaluation; the fake's default e0, e1 ... would collide across pull requests in the dedup key.
  fake.evaluations.set(pr, evals.map((e, i) => ({ evaluationId: `ev-${pr}-${i}`, ...(e as object) })) as any);
};
/** Two looks on the same head, the second at least 8 minutes after the first: the heal runs on the second. */
const twoLooks = async (pr: number) => { await look(pr); h!.now.t += 9 * MIN; await look(pr); };

ok('a stuck reviewer policy with the bot vote 10: the bot is zeroed, then restored to 10; metric and log; no policy re-evaluation', async () => {
  resetSleep();
  add(600, bot(10), [stuck()]);
  await twoLooks(600);
  assert.deepEqual(votesWritten(600), [0, 10], 'zero, then restore to the original vote');
  assert.equal(voteOf(600), 10, 'the bot vote is back at 10');
  assert.equal(policyWrites(600), 0, 'no policy re-evaluation for a reviewer policy');
  assert.equal(count('ado.policy.reviewer_refresh_sent'), 1);
  assert.equal(count('ado.policy.reviewer_recovered'), 0, 'a sent refresh is not a recovery');
  // The harness info logger keeps the message only (no context), so an info line is matched exactly.
  assert.equal(h!.logs.filter((l) => l === 'i:refreshed the reviewer vote on a stuck reviewer policy').length, 1);
});

ok('the same refresh with the bot vote 5 restores 5', async () => {
  resetSleep();
  add(601, bot(5), [stuck()]);
  await twoLooks(601);
  assert.deepEqual(votesWritten(601), [0, 5]);
  assert.equal(voteOf(601), 5);
});

ok('recovery is counted only by a later read showing the policy approved on the same head, and only once', async () => {
  resetSleep();
  add(602, bot(10), [stuck()]);
  await twoLooks(602);
  h!.now.t += 9 * MIN; await look(602);
  assert.equal(count('ado.policy.reviewer_recovered'), 0, 'still queued after the refresh: not a recovery');
  fake.evaluations.get(602)![0]!.status = 'approved';
  h!.now.t += 9 * MIN; await look(602);
  assert.equal(count('ado.policy.reviewer_recovered'), 1, 'a later read shows the policy approved');
  h!.now.t += 9 * MIN; await look(602);
  assert.equal(count('ado.policy.reviewer_recovered'), 1, 'counted once per policy and head');
  assert.deepEqual(votesWritten(602), [0, 10], 'no second refresh once the policy is approved');
});

ok('the head changed between the two looks: nothing is written', async () => {
  resetSleep();
  add(603, bot(10), [stuck()]);
  await look(603);
  fake.prs.get(603)!.lastMergeSourceCommit = { commitId: 'b'.repeat(40) };
  h!.now.t += 9 * MIN; await look(603);
  assert.deepEqual(votesWritten(603), [], 'a changed head is not stuck on the same head');
  h!.now.t += 9 * MIN; await look(603);
  assert.deepEqual(votesWritten(603), [0, 10], 'same head on two looks: refreshed');
});

ok('the head changes during the wait: the zero is sent, the restore is withheld, the vote stays 0 and a loud warning is logged', async () => {
  add(604, bot(10), [stuck()]);
  await look(604);
  hookSleep(() => { fake.prs.get(604)!.lastMergeSourceCommit = { commitId: 'c'.repeat(40) }; });
  try { h!.now.t += 9 * MIN; await look(604); } finally { resetSleep(); }
  assert.deepEqual(votesWritten(604), [0], 'no restore on a changed head');
  assert.equal(voteOf(604), 0, 'left at 0 on the old head: a fresh review is needed anyway');
  assert.equal(logged('reviewer vote was NOT restored after a refresh: the head changed', 604), 1);
  assert.equal(count('ado.policy.reviewer_recovered'), 0);
});

ok('the vote is changed by someone else during the wait: the other value is left as it is', async () => {
  add(605, bot(10), [stuck()]);
  await look(605);
  hookSleep(() => { fake.prs.get(605)!.reviewers.find((r) => r.id === BOT)!.vote = -10; });
  try { h!.now.t += 9 * MIN; await look(605); } finally { resetSleep(); }
  assert.deepEqual(votesWritten(605), [0], 'no overwrite of the other value');
  assert.equal(voteOf(605), -10, 'the rejection written during the wait survives');
  assert.equal(logged('was changed by someone else', 605), 1);
});

ok('a failed restore is read back and retried after a fresh read; when it keeps failing the warning says the vote needs a check by hand', async () => {
  add(606, bot(10), [stuck()]);
  await look(606);
  hookSleep(() => { fake.reviewerPutFailures = 10; });
  try { h!.now.t += 9 * MIN; await look(606); } finally { resetSleep(); fake.reviewerPutFailures = 0; }
  // No transport retry: each restore is one PUT. The zero landed; the restore failed twice, each time after a read back.
  assert.deepEqual(votesWritten(606), [0, 10, 10], 'zero, then the restore and its one retry; both restores failed');
  assert.equal(voteOf(606), 0, 'the restore did not land');
  assert.equal(h!.logs.some((l) => l.includes('reviewer vote was NOT restored after a refresh') && l.includes('check the reviewer vote by hand') && l.includes('"pr":606')), true);
  assert.equal(count('ado.policy.reviewer_recovered'), 0);
});

ok('the zeroing itself fails: nothing is restored, the vote stays as it was and no refresh is counted as sent', async () => {
  add(607, bot(10), [stuck()]);
  await look(607);
  fake.reviewerPutFailures = 10;
  try { h!.now.t += 9 * MIN; await look(607); } finally { fake.reviewerPutFailures = 0; }
  assert.ok(votesWritten(607).every((v) => v === 0), 'only the zeroing was attempted: no restore was sent');
  assert.equal(voteOf(607), 10, 'the bot vote never left 10');
  assert.equal(count('ado.policy.reviewer_refresh_sent'), 0);
  assert.equal(logged('could not refresh the reviewer vote on a stuck reviewer policy', 607), 1);
});

ok('no positive vote of the bot, or the bot absent: nothing is written; another reviewer is never written, even with vote 10', async () => {
  resetSleep();
  const cases: Array<[number, Array<{ id: string; displayName: string; vote: number }>, string]> = [
    [610, bot(0), 'bot vote 0'],
    [611, bot(-5), 'bot vote -5'],
    [612, bot(-10), 'bot vote -10'],
    [613, [{ id: HUMAN, displayName: 'Human', vote: 10 }], 'bot absent, another reviewer voted 10'],
    [614, [{ id: BOT, displayName: 'Paperclip Reviewer', vote: 10 }, { id: HUMAN, displayName: 'Human', vote: 10 }], 'bot 10 and another reviewer 10'],
  ];
  for (const [pr, reviewers, label] of cases) {
    add(pr, reviewers, [stuck()]);
    await twoLooks(pr);
    assert.equal(reviewerPuts(pr).filter((id) => id !== BOT).length, 0, `${label}: no write to any other identity`);
    if (label.startsWith('bot 10 and')) {
      assert.deepEqual(votesWritten(pr), [0, 10], `${label}: only the bot is refreshed`);
      assert.equal(voteOf(pr, HUMAN), 10, `${label}: the other reviewer's vote is untouched`);
    } else {
      assert.deepEqual(reviewerPuts(pr), [], `${label}: no reviewer vote is written`);
    }
    assert.equal(policyWrites(pr), 0, `${label}: no policy re-evaluation`);
  }
});

ok('a draft PR, a non-blocking policy, a Build policy, a policy with a non-empty context, and a look less than 8 minutes after the last one are not refreshed', async () => {
  resetSleep();
  add(620, bot(10), [stuck()]); fake.prs.get(620)!.isDraft = true;
  add(621, bot(10), [stuck({ configuration: { isBlocking: false, isEnabled: true, type: { displayName: 'Minimum number of reviewers' } } })]);
  add(622, bot(10), [{ status: 'queued', configuration: { isBlocking: true, isEnabled: true, type: { displayName: 'Build' } } }]);
  add(623, bot(10), [stuck({ context: { minimumApproverCount: 2 } })]);
  add(624, bot(10), [stuck()]);
  for (const pr of [620, 621, 622, 623]) await twoLooks(pr);
  await look(624); h!.now.t += 4 * MIN; await look(624);
  for (const [pr, label] of [[620, 'draft'], [621, 'non-blocking'], [622, 'Build'], [623, 'non-empty context'], [624, 'less than 8 minutes']] as const) {
    assert.deepEqual(votesWritten(pr), [], `${label}: no vote written`);
  }
});

ok('the stored reviewer identity never decides: the authenticated reviewer is refreshed, a former principal with a vote is not', async () => {
  resetSleep();
  const nowIso = () => new Date(h!.now.t).toISOString();
  try {
    // The stored row names a previous principal, which still holds vote 10. The authenticated reviewer (BOT) holds 0 here.
    await svc.store.setConnection(COMPANY, 'reviewer', { identityId: 'old-principal', authKind: 'pat', ok: true }, nowIso());
    add(630, [{ id: 'old-principal', displayName: 'Former reviewer', vote: 10 }], [stuck()]);
    await twoLooks(630);
    assert.deepEqual(reviewerPuts(630), [], 'the former principal\'s vote is not the reviewer identity\'s own vote');
    // The stored row names someone else; the authenticated BOT holds 10 and is the one refreshed.
    add(631, bot(10), [stuck()]);
    await twoLooks(631);
    assert.deepEqual(votesWritten(631), [0, 10], 'the authenticated reviewer\'s own positive vote counts whatever the stored row says');
    assert.deepEqual(reviewerPuts(631).filter((id) => id !== BOT), [], 'nothing written to another identity');
  } finally {
    await svc.store.setConnection(COMPANY, 'reviewer', { identityId: BOT, authKind: 'pat', ok: true }, nowIso());
  }
});

ok('once per evaluation, head and hour: a later look in the same hour does not refresh again; the next hour does', async () => {
  resetSleep();
  hourAligned();
  add(640, bot(10), [stuck()]);
  await twoLooks(640);
  assert.deepEqual(votesWritten(640), [0, 10]);
  h!.now.t += 9 * MIN; await look(640);
  assert.deepEqual(votesWritten(640), [0, 10], 'same hour: no second refresh');
  h!.now.t += 61 * MIN; await look(640);
  assert.deepEqual(votesWritten(640), [0, 10, 0, 10], 'next hour with unchanged conditions: refreshed again');
});

ok('recording the refresh fails: the restore still runs, so the vote is not left at 0', async () => {
  resetSleep();
  const realOnce = svc.store.once.bind(svc.store);
  svc.store.once = async (c: string, k: string, n: string) => { if (k.startsWith('reviewerheal-sent:')) throw new Error('store unavailable'); return realOnce(c, k, n); };
  try {
    add(650, bot(10), [stuck()]);
    await twoLooks(650);
  } finally { svc.store.once = realOnce; }
  assert.deepEqual(votesWritten(650), [0, 10], 'zero, then the restore, despite the failed record');
  assert.equal(voteOf(650), 10, 'the bot vote is back at 10');
  assert.equal(logged('could not record a reviewer refresh', 650), 1);
});


// --- Transport retries, lost answers and changes in the window before a retry (ALRAA-2970, SecurityEng iteration 4) ---

/** The reviewer writes and pull request reads for one pull request since `from`, in order: 'W' a reviewer PUT, 'R' a read of the pull request. */
const trail = (pr: number, from: number) => fake.calls.slice(from)
  .filter((c) => (c.method === 'GET' && c.path.endsWith(`/pullrequests/${pr}`)) || (c.method === 'PUT' && c.path.includes(`/pullrequests/${pr}/reviewers/`)))
  .map((c) => (c.method === 'PUT' ? 'W' : 'R')).join('');
/** Two looks on the same head; `arm` runs after the first look, before the second one (where the heal runs). Returns the call index of the second look. */
const secondLookAfter = async (pr: number, arm: () => void) => { await look(pr); arm(); const mark = fake.calls.length; h!.now.t += 9 * MIN; await look(pr); return mark; };
const setBotVote = (pr: number, vote: number) => { fake.prs.get(pr)!.reviewers.find((r) => r.id === BOT)!.vote = vote; };
const resetFakeHooks = () => { fake.reviewerPutFailures = 0; fake.reviewerPutLostAnswers = 0; fake.onReviewerPutFailed = null; };
const warnsWith = (text: string, pr: number) => h!.logs.some((l) => l.includes(text) && l.includes(`"pr":${pr}`));

ok('a transient failure of the zeroing is not retried inside the client: the write is read back and sent again only after a fresh read', async () => {
  resetSleep();
  add(660, bot(10), [stuck()]);
  const mark = await secondLookAfter(660, () => { fake.reviewerPutFailures = 1; });
  try {
    assert.deepEqual(votesWritten(660), [0, 0, 10], 'zero (failed, not applied), zero again after a fresh read, then the restore');
    assert.equal(trail(660, mark).includes('WW'), false, 'no two reviewer writes without a read of the pull request between them');
    assert.ok(trail(660, mark).includes('WRW'), 'a read separates the failed write from its retry');
    assert.equal(voteOf(660), 10, 'the bot vote ends at 10');
  } finally { resetFakeHooks(); }
});

ok('the zeroing lands but its answer is lost: the readback shows 0, which is not proof, so it is not sent again and nothing is restored; the warning asks for a check by hand', async () => {
  resetSleep();
  add(661, bot(10), [stuck()]);
  const mark = await secondLookAfter(661, () => { fake.reviewerPutLostAnswers = 1; });
  try {
    assert.deepEqual(votesWritten(661), [0], 'one zero, not sent again; no restore over a 0 that may be a withdrawal');
    assert.equal(trail(661, mark).includes('WW'), false);
    assert.equal(voteOf(661), 0, 'left at 0: the zeroing is not confirmed');
    assert.equal(count('ado.policy.reviewer_refresh_sent'), 0, 'an unconfirmed zeroing is not counted as sent');
    assert.equal(warnsWith('the zeroing is not confirmed; the vote was NOT restored', 661), true);
  } finally { resetFakeHooks(); }
});

ok('the zeroing fails and the reviewer withdraws its approval in the same window: the readback reads 0, so the withdrawal is not overwritten', async () => {
  resetSleep();
  add(668, bot(10), [stuck()]);
  await secondLookAfter(668, () => { fake.reviewerPutFailures = 1; fake.onReviewerPutFailed = () => setBotVote(668, 0); });
  try {
    assert.deepEqual(votesWritten(668), [0], 'the failed zero is the only write: no restore to 10 over the withdrawal');
    assert.equal(voteOf(668), 0, 'the withdrawal survives');
    assert.equal(count('ado.policy.reviewer_refresh_sent'), 0);
    assert.equal(count('ado.policy.reviewer_recovered'), 0);
    assert.equal(warnsWith('the zeroing is not confirmed; the vote was NOT restored', 668), true);
  } finally { resetFakeHooks(); }
});

ok('the restore lands but its answer is lost: the readback shows the original vote, so it is not sent again', async () => {
  resetSleep();
  add(662, bot(10), [stuck()]);
  await look(662);
  hookSleep(() => { fake.reviewerPutLostAnswers = 1; });
  try { h!.now.t += 9 * MIN; await look(662); } finally { resetFakeHooks(); resetSleep(); }
  assert.deepEqual(votesWritten(662), [0, 10], 'the restore was sent once');
  assert.equal(voteOf(662), 10);
  assert.equal(count('ado.policy.reviewer_recovered'), 0, 'a sent refresh is not a recovery');
  assert.equal(logged('reviewer vote was NOT restored', 662), 0, 'no warning: the restore is confirmed');
});

ok('a concurrent rejection between a failed zeroing and its retry: the retry sees the rejection and writes nothing; the rejection survives', async () => {
  resetSleep();
  add(663, bot(10), [stuck()]);
  await secondLookAfter(663, () => { fake.reviewerPutFailures = 1; fake.onReviewerPutFailed = () => setBotVote(663, -10); });
  try {
    assert.deepEqual(votesWritten(663), [0], 'one zero, which failed; nothing was sent after the rejection');
    assert.equal(voteOf(663), -10, 'the rejection written in the window survives');
  } finally { resetFakeHooks(); }
});

ok('a concurrent push between a failed zeroing and its retry: the retry sees the new head and writes nothing', async () => {
  resetSleep();
  add(664, bot(10), [stuck()]);
  await secondLookAfter(664, () => { fake.reviewerPutFailures = 1; fake.onReviewerPutFailed = () => { fake.prs.get(664)!.lastMergeSourceCommit = { commitId: 'd'.repeat(40) }; }; });
  try {
    assert.deepEqual(votesWritten(664), [0], 'the failed zero was the only write');
    assert.equal(voteOf(664), 10, 'the vote on the new head is not touched');
  } finally { resetFakeHooks(); }
});

ok('a concurrent rejection between a failed restore and its retry: the retry sees the rejection and writes nothing', async () => {
  add(665, bot(10), [stuck()]);
  await look(665);
  hookSleep(() => { fake.reviewerPutFailures = 1; fake.onReviewerPutFailed = () => setBotVote(665, -10); });
  try { h!.now.t += 9 * MIN; await look(665); } finally { resetFakeHooks(); resetSleep(); }
  assert.deepEqual(votesWritten(665), [0, 10], 'zero, then one restore that failed; no retry after the rejection');
  assert.equal(voteOf(665), -10, 'the rejection survives');
  assert.equal(warnsWith('was changed by someone else', 665), true);
});

ok('the reviewer is removed during the wait: the restore does not add it back, and the warning says so', async () => {
  add(666, bot(10), [stuck()]);
  await look(666);
  hookSleep(() => { const pr = fake.prs.get(666)!; pr.reviewers = pr.reviewers.filter((r) => r.id !== BOT); });
  try { h!.now.t += 9 * MIN; await look(666); } finally { resetSleep(); }
  assert.deepEqual(votesWritten(666), [0], 'only the zeroing was sent; no restore that would recreate the removed reviewer');
  assert.equal(fake.prs.get(666)!.reviewers.some((r) => r.id === BOT), false, 'the reviewer stays removed');
  assert.equal(warnsWith('was removed from the pull request during the refresh', 666), true);
  assert.equal(count('ado.policy.reviewer_recovered'), 0);
});

ok('a reviewer entry that is present with an explicit 0 is restored; a missing entry is never read as 0', async () => {
  resetSleep();
  add(667, bot(10), [stuck()]);
  await twoLooks(667);
  assert.deepEqual(votesWritten(667), [0, 10], 'the present zero entry is the precondition for the restore');
  assert.equal(voteOf(667), 10);
});

// ALRAA-2987 (review round 2): the 8 minutes are measured from the first look that saw the policy stuck, not from the previous look.
// syncPr runs on every read, so a gap-based rule never fires on a pull request that is read often.
ok('a stuck reviewer policy read every 2 minutes is refreshed once, at the first look 8 minutes after it was first seen', async () => {
  resetSleep(); hourAligned();
  add(670, bot(10), [stuck()]);
  const seen: number[] = [];
  for (let i = 0; i < 6; i++) { if (i > 0) h!.now.t += 2 * MIN; await look(670); seen.push(votesWritten(670).length); }
  assert.deepEqual(seen, [0, 0, 0, 0, 2, 2], 'the refresh lands on the look 8 minutes after the first look (0, 2, 4, 6, 8, 10 minutes)');
  assert.deepEqual(votesWritten(670), [0, 10]);
  assert.equal(policyWrites(670), 0);
  assert.equal(count('ado.policy.reviewer_refresh_sent'), 1);
});

ok('a new head starts its own 8 minutes: nothing is refreshed until 8 minutes after the first stuck look on that head', async () => {
  resetSleep(); hourAligned();
  add(651, bot(10), [stuck()]);
  await look(651); h!.now.t += 2 * MIN; await look(651); h!.now.t += 2 * MIN; await look(651);
  fake.prs.get(651)!.lastMergeSourceCommit = { commitId: 'c'.repeat(40) };
  h!.now.t += 2 * MIN; await look(651); // first look on the new head
  h!.now.t += 6 * MIN; await look(651); // 6 minutes after it
  assert.deepEqual(votesWritten(651), [], 'not yet: only 6 minutes since the first look on the new head');
  h!.now.t += 2 * MIN; await look(651); // 8 minutes
  assert.deepEqual(votesWritten(651), [0, 10]);
});

ok('a policy that clears and is stuck again on the same head starts a new 8 minutes', async () => {
  resetSleep(); hourAligned();
  add(652, bot(10), [stuck()]);
  await look(652); h!.now.t += 2 * MIN; await look(652); h!.now.t += 2 * MIN; await look(652); // stuck since the first look
  fake.evaluations.set(652, [{ evaluationId: 'ev-652-0', ...stuck({ status: 'approved' }) }] as any);
  h!.now.t += 2 * MIN; await look(652); // cleared: its first-seen record is forgotten
  fake.evaluations.set(652, [{ evaluationId: 'ev-652-0', ...stuck() }] as any);
  h!.now.t += 2 * MIN; await look(652); // stuck again: a new first look
  h!.now.t += 6 * MIN; await look(652); // 6 minutes after the new first look
  assert.deepEqual(votesWritten(652), [], 'no refresh 6 minutes after the policy was stuck again');
  h!.now.t += 2 * MIN; await look(652); // 8 minutes
  assert.deepEqual(votesWritten(652), [0, 10]);
});

/**
 * ALRAA-2987 review round 3: a look writes its first-seen record and then its save fails, so the stored pull request row never shows the policy stuck.
 * The next look that shows the policy cleared (or missing) must forget that record, so a recurrence on the same head waits the full 8 minutes again.
 */
const interruptedSaveThen = async (pr: number, clear: unknown[]) => {
  resetSleep(); hourAligned();
  add(pr, bot(10), [stuck()]);
  const realUpsert = svc.store.upsertPr.bind(svc.store);
  svc.store.upsertPr = async () => { throw new Error('injected save failure'); };
  try { await assert.rejects(look(pr), /injected save failure/); } finally { svc.store.upsertPr = realUpsert; } // stuck seen at t0; record written; nothing saved
  h!.now.t += 2 * MIN; fake.evaluations.set(pr, clear as any); await look(pr); // cleared or missing: the record goes, even with no saved row to show it
  h!.now.t += 2 * MIN; fake.evaluations.set(pr, [{ evaluationId: `ev-${pr}-0`, ...stuck() }] as any); await look(pr); // stuck again on the same head: a new first look (t0+4)
  h!.now.t += 6 * MIN; await look(pr); // 10 minutes after t0, but 6 after the new first look: a record that survived would refresh here
  assert.deepEqual(votesWritten(pr), [], 'no refresh 6 minutes after the policy was stuck again');
  h!.now.t += 2 * MIN; await look(pr); // 8 minutes after the new first look
  assert.deepEqual(votesWritten(pr), [0, 10]);
};
ok('an interrupted save does not leave a first-seen record: a policy seen cleared afterwards restarts the 8 minutes when it is stuck again', async () => {
  await interruptedSaveThen(681, [{ evaluationId: 'ev-681-0', ...stuck({ status: 'approved' }) }]);
});
ok('an interrupted save does not leave a first-seen record: a policy missing from the next look restarts the 8 minutes when it is stuck again', async () => {
  await interruptedSaveThen(682, []);
});

ok('a Build policy with no build is requeued once, 8 minutes after the first look that saw it, however often it is read', async () => {
  hourAligned();
  add(653, bot(10), [{ status: 'queued', configuration: { isBlocking: true, isEnabled: true, type: { displayName: 'Build' } } }]);
  const seen: number[] = [];
  for (let i = 0; i < 6; i++) { if (i > 0) h!.now.t += 2 * MIN; await look(653); seen.push(policyWrites(653)); }
  assert.deepEqual(seen, [0, 0, 0, 0, 1, 1], 'one requeue, at the look 8 minutes after the first look');
  assert.deepEqual(votesWritten(653), [], 'a Build policy never changes a vote');
});

// --- ALRAA-3019: a queued reviewer policy that already shows the current head as evaluatedSourceCommit (KippiOwl !362) ---
// The reviewer identity must not be the last pusher of the source branch, and a failed pushes read writes nothing (fail closed).
const AUTHOR = 'author-bot';
const HEAD = 'a'.repeat(40);
const onHeadStuck = (over: Record<string, unknown> = {}) => stuck({ context: { evaluatedSourceCommit: HEAD }, ...over });
/** Pushes reads since call index `from` (the fake keeps every call of the file). */
const pushesSince = (from: number) => fake.calls.slice(from).filter((c) => c.method === 'GET' && /\/pushes$/.test(c.path)).length;
const resetPushes = () => { fake.lastPusherId = null; fake.lastPushHead = null; fake.lastPushRefUpdates = null; fake.failures.length = 0; };

ok('a queued reviewer policy on the current head, bot vote 10, last pushed by another identity: zeroed, restored to 10, not re-evaluated', async () => {
  resetSleep(); resetPushes();
  fake.lastPusherId = AUTHOR;
  const mark = fake.calls.length;
  add(700, bot(10), [onHeadStuck()]);
  await twoLooks(700);
  assert.deepEqual(votesWritten(700), [0, 10], 'zero, then restore to the original vote');
  assert.equal(voteOf(700), 10);
  assert.equal(policyWrites(700), 0, 'no policy re-evaluation for a reviewer policy');
  assert.equal(count('ado.policy.reviewer_refresh_sent'), 1);
  assert.equal(pushesSince(mark) > 0, true, 'the last pusher was read for the head shape');
  resetPushes();
});

ok('the same head shape with the bot vote 5 restores 5', async () => {
  resetSleep(); resetPushes();
  fake.lastPusherId = AUTHOR;
  add(701, bot(5), [onHeadStuck()]);
  await twoLooks(701);
  assert.deepEqual(votesWritten(701), [0, 5]);
  assert.equal(voteOf(701), 5);
  resetPushes();
});

ok('the head shape: the reviewer identity is the last pusher, so nothing is written', async () => {
  resetSleep(); resetPushes();
  fake.lastPusherId = BOT;
  add(702, bot(10), [onHeadStuck()]);
  await twoLooks(702);
  assert.deepEqual(reviewerPuts(702), [], 'no reviewer write when the bot pushed last');
  assert.equal(policyWrites(702), 0);
  assert.equal(count('ado.policy.reviewer_refresh_sent'), 0);
  resetPushes();
});

ok('the head shape: the last-pusher read fails, so nothing is written (fail closed)', async () => {
  resetSleep(); resetPushes();
  fake.lastPusherId = AUTHOR;
  add(703, bot(10), [onHeadStuck()]);
  await look(703); h!.now.t += 9 * MIN;
  fake.fail(/GET .*\/pushes$/, 500, 20);
  try { await look(703); } finally { fake.failures.length = 0; }
  assert.deepEqual(reviewerPuts(703), [], 'no reviewer write without a confirmed last pusher');
  assert.equal(policyWrites(703), 0);
  assert.equal(count('ado.policy.reviewer_refresh_sent'), 0);
  resetPushes();
});

ok('the head shape: no pusher listed at all, so nothing is written (fail closed)', async () => {
  resetSleep(); resetPushes();
  add(704, bot(10), [onHeadStuck()]);
  await twoLooks(704);
  assert.deepEqual(reviewerPuts(704), [], 'an empty pushes list is not proof that the bot did not push');
});

ok('the head shape: bot vote 0, -5 or absent, and another reviewer with 10 only: nothing is written', async () => {
  resetSleep(); resetPushes();
  fake.lastPusherId = AUTHOR;
  const cases: Array<[number, Array<{ id: string; displayName: string; vote: number }>, string]> = [
    [705, bot(0), 'bot vote 0'],
    [706, bot(-5), 'bot vote -5'],
    [707, [{ id: HUMAN, displayName: 'Human', vote: 10 }], 'bot absent, another reviewer voted 10'],
  ];
  for (const [pr, reviewers, label] of cases) {
    add(pr, reviewers, [onHeadStuck()]);
    await twoLooks(pr);
    assert.deepEqual(reviewerPuts(pr), [], `${label}: no reviewer vote is written`);
    assert.equal(policyWrites(pr), 0, `${label}: no policy re-evaluation`);
  }
  resetPushes();
});

ok('the head shape with a stale commit in the context: nothing is written', async () => {
  resetSleep(); resetPushes();
  fake.lastPusherId = AUTHOR;
  add(708, bot(10), [onHeadStuck({ context: { evaluatedSourceCommit: 'b'.repeat(40) } })]);
  await twoLooks(708);
  assert.deepEqual(reviewerPuts(708), [], 'a stale evaluation is not stuck on this head');
  resetPushes();
});

ok('the head shape with an extra context key: nothing is written', async () => {
  resetSleep(); resetPushes();
  fake.lastPusherId = AUTHOR;
  add(709, bot(10), [onHeadStuck({ context: { evaluatedSourceCommit: HEAD, buildId: 7 } })]);
  await twoLooks(709);
  assert.deepEqual(reviewerPuts(709), []);
  resetPushes();
});

ok('the head shape: a draft, a non-active pull request and a non-blocking policy are not refreshed', async () => {
  resetSleep(); resetPushes();
  fake.lastPusherId = AUTHOR;
  add(710, bot(10), [onHeadStuck()]); fake.prs.get(710)!.isDraft = true;
  add(711, bot(10), [onHeadStuck()]); fake.prs.get(711)!.status = 'completed';
  add(712, bot(10), [onHeadStuck({ configuration: { isBlocking: false, isEnabled: true, type: { displayName: 'Minimum number of reviewers' } } })]);
  for (const pr of [710, 711, 712]) await twoLooks(pr);
  for (const pr of [710, 711, 712]) assert.deepEqual(votesWritten(pr), [], `PR ${pr}: no vote written`);
  resetPushes();
});

ok('the head shape: a look less than 8 minutes after the first is not refreshed; the second look in the same hour is not refreshed again', async () => {
  resetSleep(); resetPushes(); hourAligned();
  fake.lastPusherId = AUTHOR;
  add(713, bot(10), [onHeadStuck()]);
  await look(713); h!.now.t += 4 * MIN; await look(713);
  assert.deepEqual(votesWritten(713), [], 'not yet 8 minutes');
  h!.now.t += 5 * MIN; await look(713);
  assert.deepEqual(votesWritten(713), [0, 10], 'refreshed once, 9 minutes after the first look');
  h!.now.t += 9 * MIN; await look(713);
  assert.deepEqual(votesWritten(713), [0, 10], 'same hour: no second refresh');
  resetPushes();
});

ok('the empty-context shape reads no pusher at all (its behaviour is unchanged)', async () => {
  resetSleep(); resetPushes();
  const mark = fake.calls.length;
  add(714, bot(10), [stuck()]);
  await twoLooks(714);
  assert.deepEqual(votesWritten(714), [0, 10]);
  assert.equal(pushesSince(mark), 0, 'no pushes read for an empty-context evaluation');
});

// ALRAA-3019 review: the pusher is taken only from a push that set the exact source ref to this head. Anything else is unknown, so nothing is written.
ok('the head shape: the newest push moved the source ref to another commit than this head, so it does not show who pushed this head: nothing is written', async () => {
  resetSleep(); resetPushes();
  fake.lastPusherId = AUTHOR; fake.lastPushHead = 'c'.repeat(40);
  add(715, bot(10), [onHeadStuck()]);
  await twoLooks(715);
  assert.deepEqual(reviewerPuts(715), [], 'a push to a newer commit is not evidence for this head');
  assert.equal(policyWrites(715), 0);
  resetPushes();
});

ok('the head shape: the newest push reports no ref update at all (missing evidence): nothing is written', async () => {
  resetSleep(); resetPushes();
  fake.lastPusherId = AUTHOR; fake.lastPushRefUpdates = [];
  add(716, bot(10), [onHeadStuck()]);
  await twoLooks(716);
  assert.deepEqual(reviewerPuts(716), []);
  resetPushes();
});

ok('the head shape: the newest push set another ref to this head (a same-named ref elsewhere): nothing is written', async () => {
  resetSleep(); resetPushes();
  fake.lastPusherId = AUTHOR; fake.lastPushRefUpdates = [{ name: 'refs/heads/other-branch', newObjectId: HEAD }];
  add(717, bot(10), [onHeadStuck()]);
  await twoLooks(717);
  assert.deepEqual(reviewerPuts(717), [], 'the ref update is for another ref');
  resetPushes();
});

ok('the head shape on a fork pull request: refused without reading the target repository, nothing is written', async () => {
  resetSleep(); resetPushes();
  fake.lastPusherId = AUTHOR;
  add(718, bot(10), [onHeadStuck()]); fake.prs.get(718)!.forkSource = { repository: { id: 'fork-repo', name: 'fork' } };
  const mark = fake.calls.length;
  await twoLooks(718);
  assert.deepEqual(reviewerPuts(718), [], 'the source branch is in the fork, not in the target repository');
  assert.equal(pushesSince(mark), 0, 'the target repository is not asked for pushes of a fork branch');
  resetPushes();
});
