# Scoped auto-complete for KippiOwl pull requests (runbook)

Status: ALRAA-3157 (design ALRAA-3153), enabled by ALRAA-3176 on the Board's authorisation (ALRAA-3150). Shipped **off**: `platformAdmin.autoComplete.enabled` defaults to `false`. An operator switches the route on in the plugin settings, after the reviewed merge and release. The Board accepted the interval between the final read and the completion request. No Azure DevOps setting locks the target, so the route relies on the live re-read in the send guard (see *The target basis*).

> **Authorisation scope (ALRAA-3150).** Azure DevOps organisation `alroze`, project `alroze-technologies`, repository `KippiOwl`, target `refs/heads/main` only, with no stated expiry. Anything else is refused. Unrelated repositories, targets, approval routes and credentials are not touched.

## What it does

An author agent, or an operator, arms **one** completion for **one** exact head of a KippiOwl pull request into `main`. The arm never completes anything itself. The settle (the worker tick, and the pull request webhook for that pull request) re-checks every gate on live Azure DevOps state. Only when every gate holds does it complete the pull request through the existing `completePr`, with `lastMergeSourceCommit` set to the armed head and `bypassPolicy` false. No approval card and no merge task are created.

A new push retires the armed request. Re-arming at the new head is the only way forward. An old verdict never covers a new head.

The same scope applies to the [staging light gate](staging-light-gate.md), which adds a cardless `ado_pr_complete_apply` entry point when enabled.

## The fixed scope

These values are in code (`AUTOCOMPLETE_FIXED` in `src/config.ts`). No setting widens them, and the runtime checks use the constants:

- organisation `alroze`, project `alroze-technologies`, repository `KippiOwl` (matched by name and by the repository id that the request pins at arm time);
- target `refs/heads/main` only;
- source: a branch of the same repository. A fork, or a source that is `main` itself, is refused.

Anything else is refused with a stable code and an audit row, and nothing is sent to Azure DevOps.

## The target basis (ALRAA-3176)

The completion PATCH cannot carry a target precondition. The plugin cannot make the target of a pull request immutable by itself, and no Azure DevOps setting it reads does so. The earlier build required an Azure DevOps-enforced control here and kept the route closed. The Board has since accepted the interval between the final read and the completion request (ALRAA-3150). The shipped basis is therefore `BOARD_ACCEPTED_INTERVAL` in `src/autocomplete/target-control.ts`. It is not an enforced control, and a saved setting is never the basis.

What holds in its place, on every call: the live re-read in the send guard (repository, target, head, policies, verdicts, threads, hold, authority), a last read of the pull request's repository, target and armed head after the guard's writes and immediately before the call (a refusal or an unreadable read sends nothing; the read's connection bookkeeping is written after the call, so no database write waits between the read and the request), the claim and the UTC slot, and the readback. A completion that lands in another target is recorded as `failed` (`completed_wrong_target`) and reported to a person.

Withdrawing the basis (`WITHDRAWN_TARGET_CONTROL`, or a reviewed change to the constant) refuses every arm (`target_withdrawn`) and retires an armed request as `disabled` before anything is sent. The send guard reads the basis at the moment of the call. The switch (`enabled`) and the basis are both required: either one off stops the route.

**Constraint on record (ALRAA-3157, accepted by the Board in ALRAA-3176).** The Pull Requests Update call that completes a pull request takes no precondition on `targetRefName`, and the plugin reads no Azure DevOps setting that makes the target of a pull request immutable. The residual window is the interval between the final read and the call. The Board accepted that interval for this route. A retarget inside it is not prevented. The readback detects it and reports it. SecurityEng reviews this basis on the PR.

## Settings

All keys live under `platformAdmin.autoComplete`. Unknown keys are refused. The block is optional: without it the feature is off.

| Key | Meaning |
| --- | --- |
| `enabled` | Master switch. `false` (the default). `true` enables the route for the fixed scope; the validator checks the scope and the agents. Switching it off retires armed requests at the next observation. |
| `proposerAgentIds` | Author agents allowed to arm (one to ten). Each must be an author or operator agent, and not a reviewer or an approver. Operators may always arm. |
| `requiredVerdictFunctions` | Default `["security"]`. The legacy rule requires `security` while the staging light gate is off. Each listed function must have a verdict agent in `approval.verdictFunctions`. With the light gate on, exact-head changed-file evidence determines whether Security is required in addition to TechLead. |
| `armTtlMinutes` | Default 1440, range 15 to 4320. An armed request expires after this. |
| `maxCompletionsPerDay` | Default 10, range 1 to 20. Daily slots of one UTC day, reserved per company (see below). |
| `mergeStrategy` | `squash` (default) or `noFastForward`. |
| `deleteSourceBranch` | Default `true`. |

A saved `targetRetargetingOffVerified` key is refused by the strict parser: an attestation is not a setting.

## Readiness (all must hold at settle time, and again in the send guard)

1. Scope as above, the switch on, and the target basis active (`BOARD_ACCEPTED_INTERVAL`, see *The target basis*).
2. The pull request is active, not a draft, merge status `succeeded`, and not `completed` or `abandoned` by anyone else.
3. The head equals the armed head H0. A different head retires the request (`head_changed`).
4. Every blocking policy is approved, and no reviewer votes -5 or lower (the existing completion gate). The policy list that decides readiness is **one validated read**, and the audit records that same list. The policy evaluations must be readable and well formed; otherwise `policies_unreadable`.
5. With the staging light gate enabled, the worker requires an approved blocking Build policy, excludes PR authors from the qualifying verdicts, and re-reads the changed files to determine the required functions. Each required verdict function has a qualifying verdict **on H0** in the plugin ledger, from an agent other than the arming agent, with no later -5 from that agent.
6. No active or pending non-system review thread. A thread in a status that does not resolve it (including an unknown or missing status) counts. A thread whose comment list is missing is unreadable, never an empty thread. Threads that cannot be read, or are malformed, are not ready.
7. No hold: no cancel (the request is `cancelled`), no `hold` label on the pull request (a label that cannot be read or is malformed is not ready), and the bound issue is still in progress or in review, assigned to the arming agent (not cancelled, blocked or done).
8. Authority, through the **binding**: the pull request has one **exact** link to the bound issue (a title-inferred link is never a binding). An author arm needs that same link to name the arming agent as the author; an operator arm needs the exact link. Otherwise `authority_revoked` or `unlinked`.
9. The daily cap of the UTC day is not reached, and the request has not expired.

A not-ready result keeps the request armed and records the evaluation. It is retried on each observation. These codes retire a request: `head_changed`, `expired`, `disabled`, `out_of_scope`, `not_active`, `authority_revoked`, `unlinked`. The others (`not_ready`, `verdict_missing`, `evidence_unavailable`, `threads_active`, `threads_unreadable`, `policies_unreadable`, `hold`, `hold_unreadable`, `daily_cap`, `paused`, `day_rolled`, `guard_unreadable`) keep it armed.

## Arm, hold and read

- `ado_pr_autocomplete_arm_apply { prId, repository, project?, issueId?, reason? }`: author of that pull request, through the exact link to the issue (listed in `proposerAgentIds`), or operator. The issue must be yours, in progress or in review. Admission reads only: a read-only snapshot and the plugin ledger, so a refused arm writes nothing to Azure DevOps. Refusals: `disabled`, `target_withdrawn`, `out_of_scope`, `role_denied`, `no_bound_issue`, `not_active`, `already_armed`. Nothing is completed inline.
- `ado_pr_complete_apply { prId, repository, project?, issueId? }`: with the light gate enabled in this fixed scope, uses the same arm route and returns `armed`. Without scoped auto-complete enabled it returns `not_enabled`.
- `ado_pr_autocomplete_cancel_apply { prId, repository, reason }`: the hold. Operator, author, reviewer or approver agents. Effective at once while the request is armed. During the apply, or when the request is uncertain, it returns `cancel_too_late`, which is audited. Nothing in this build reconciles an in-flight or uncertain completion by hand.
- `ado_pr_autocomplete_get { prId, repository }`: the newest request, its state, armed head, expiry, the last evaluation and the merge commit when applied. Operators, authors and reviewers only.

The names end in `apply` on purpose. The host infers a tool's risk from its name, and a name without a write verb reads as a read.

## Requests and states

One row per armed completion in `autocomplete_request` (migration 008, additive). A partial unique index allows one open request per company, repository and pull request. Open means `armed`, `applying` or `uncertain`. The daily slots are counted in `autocomplete_day_cap`, one counter per company and UTC day.

| State | Meaning |
| --- | --- |
| `armed` | Waiting for every gate. |
| `applying` | Claimed by one caller and holding one daily slot. The applying audit is written. The dispatch is marked immediately before the request leaves, inside the send guard. |
| `applied` | Completed on H0 and **attributed** to this request: Azure DevOps answered this call with the completion at H0 (`accepted_kind` `immediate`). The merge commit is recorded. |
| `completed_unattributed` | The pull request is completed on H0, but no immediate answer from this request's call ties the completion to it. This includes a queued answer, which is acknowledged but not attributed (see *Attribution*). Reported as the pull request's state only; never as an auto-complete success. |
| `failed` | Final. Azure DevOps refused the call (4xx, 429 included), the applying audit could not be written, the pull request completed on another head or into another target, it was abandoned, or the call was never dispatched (`not_dispatched`). Never retried. |
| `uncertain` | No definite answer (5xx, 408 or no answer). **Never retried, and never released** by expiry, age, a queue flag or a hand decision. Only a readback decides it. |
| `retired` | Ended without a call: head changed, expired, disabled, out of scope, no longer active, authority revoked, or unlinked. |
| `cancelled` | The hold, while armed. |

## How a completion flows

The steps below run on the worker tick and on the pull request webhook for that pull request, once the switch is on and the basis is active.

1. Settle observes the request live (read only). It retires the request, or records the evaluation and keeps it armed.
2. It claims the request in two statements, each atomic: first one slot is reserved on the day's counter, and only while the counter is below the cap; then the request moves `armed` to `applying`. A caller that loses either step gives its slot back. The plugin runtime allows one statement per call and no transaction, so a crash between the two statements leaks one slot, which fails closed until the UTC day ends.
3. It observes live state again, reads the configuration, and runs the readiness rules. A failing check is applied before anything is written: a retiring code retires the request (and gives the slot back); a waiting code (for example `hold`, or `paused`) returns it to `armed`. Nothing is sent on any refusal.
4. It calls `completePr(H0, { mergeStrategy, deleteSourceBranch, transitionWorkItems: false })`, with `bypassPolicy` false. The **send guard** runs inside that call, after the credential is prepared and right before the request leaves. Its order is fixed. It observes the pull request, the threads, the labels, the policies, the verdicts and the bound issue first. Then it reads the link to the bound issue and the bound issue, then the configuration (route, target basis, pause), the stored claim, the scope, the clock and the UTC reservation, so a change made during the reads before is seen by the reads after. A refusal is recorded as `autocomplete:not_sent` with its code, and nothing is sent. A guard that cannot read anything refuses (`guard_unreadable`).
5. Only when that check passes, it writes the audit row `autocomplete:applying` with the **evaluation the guard decided on** (actor, head, UTC time, the policy and verdict snapshot) and stores that same evaluation on the request. If the audit row cannot be written, nothing is sent and the request fails with `applying_audit_unwritten`. Then the mutable authority is decided on again (the same reads, in the same order), after the audit and its database write. A failing condition is recorded as `autocomplete:not_sent` and nothing is sent; the applying row stays as the record of what was decided. Otherwise the dispatch is marked (`dispatched_at`) by one statement that holds only if the claim is still the same, the request has not expired and the UTC day is still the day of the reserved slot. An applying row therefore always records a decision, and a dispatch always follows a decision that still held when it was marked.
6. The answer to the call is recorded on the request before any readback decides. A **definite immediate** answer (completed at H0, into `main` in the fixed repository) sets `accepted_at` with `accepted_kind` `immediate`. A **definite queued** answer (still active at H0, with a completion queued after the dispatch and under the completion options this call sent) sets `accepted_at` with `accepted_kind` `queued`: the queue is acknowledged, and nothing is attributed by it.
7. It reads the pull request back. Completed on H0 with `accepted_kind` `immediate`: `applied`, with the audit row `autocomplete:applied` and a receipt on the bound issue. Completed on H0 with no immediate answer: after a queued answer, after an uncertain call, or after the attribution window with no answer, the readback reports `completed_unattributed`. Completed into another target or repository: `failed` (`completed_wrong_target`), reported to a person. Still active (including queued): it stays `applying` and is read back on later observations.

Replays never call Azure DevOps again. Concurrent observations produce one call, because only one request update can win.

**Attribution.** A completion is `applied` only when Azure DevOps answered this request's own call with the completion at the armed head (immediate). A queued answer does not attribute: Azure DevOps reports only the most recent queue entry on the pull request, and no provider evidence ties that queued operation to the completion that later lands, or rules out a superseding attempt or another route. A queued completion is therefore reported as `completed_unattributed`. Any other completion at H0 is also `completed_unattributed`, including one made by the same identity through another route, or one whose answer was lost (a 5xx after the write). No success receipt is written for it. Each terminal move is conditioned on the acceptance evidence that justified it, so a classification never overrides an answer recorded meanwhile.

**Concurrent readbacks.** A readback that sees the completion at H0 while a dispatched call has not yet recorded its answer does not decide. It waits, so that the answer of the call decides, for up to ten minutes after the dispatch. After that window, or once the call ended with no answer (`uncertain`), the completion is reported as `completed_unattributed`.

**What is not guaranteed.** The completion PATCH cannot be made conditional on the target, and it cannot be made conditional on the armed authority. The last check and the conditioned dispatch mark narrow the window. The mark is a database write that can wait, so expiry and the UTC day are read again after it returns, and nothing awaits between that read and the request leaving. A stale clock clears the mark, and nothing is sent. The mutable authority is read before the mark, not after it: a change that lands during the mark's write is not seen until the next decision, and a change that lands after the clock read, before Azure DevOps receives the request, is not prevented. Changes to the provider state (threads, labels, policies) are read once, in the guard's observation, and not again after the applying audit. This residual risk is the interval the Board accepted (ALRAA-3150). It is recorded for SecurityEng review. A retarget inside it is reported as `completed_wrong_target`.

## Holds (no hand release)

An `uncertain` request, and a dispatched `applying` request, is held until a readback decides: completed (applied or completed_unattributed), abandoned (failed), or completed into another target (failed). Nothing else releases it. An active pull request with no native auto-complete flag does not prove an ambiguous call is over, and a grace period does not prove the client call ended, so this build has **no operator reconcile**. A held pull request cannot be armed again until a readback decides. A person can still complete or abandon the pull request by hand, and the readback then reports that.

## Activate, hold and roll back

- **Enable**: set `platformAdmin.autoComplete.enabled` to `true` in the plugin settings. TechLead or PlatformEng owns the switch, after the reviewed merge and the release (`upgrade-from-main.sh`). Record the prior release and the switch value for rollback. Never enable it from a build in place in the live plugin checkout.
- **Hold one pull request**: `ado_pr_autocomplete_cancel_apply`, or add the `hold` label to the pull request. Either stops it before the claim.
- **Roll back**: set `enabled` to `false`. Armed requests retire at the next observation. An applying or uncertain request is never cancelled from here: its readback decides. Or reinstall the previous exact version. The migration is additive; nothing needs to be undone.

## Verify

- `npm run typecheck`, `npm run build` and the full test suite must be green. The auto-complete tests are `tests/autocomplete.test.ts` (the rules and the configuration) and `tests/autocomplete.pg.test.ts` (ledger, settle, send guard, tools, the fake ADO cases, including the review findings: target basis, admission, authority at the send guard, binding, strict reads, the cap and attribution).
- For a live check, `ado_pr_autocomplete_get` on the pull request shows the state and the last evaluation; the audit rows `autocomplete:applying`, `autocomplete:not_sent` and `autocomplete:applied` show who and when.

## Failure table

| Code | Where | Meaning | What to do |
| --- | --- | --- | --- |
| `disabled` | arm, settle, send guard | The switch is off, or the target basis is withdrawn. | Set the switch on (operator), or restore the basis by a reviewed change. |
| `target_withdrawn` | arm | The target basis is withdrawn. Every arm is refused. | Restore the basis by a reviewed change. |
| `out_of_scope` | arm, settle, cancel, send guard | Organisation, project, repository, target, fork or source is outside the fixed scope. | Nothing. This is the boundary. |
| `role_denied` | arm, cancel, get | The caller may not do this, or is not the author through the exact link. | Use an allowed agent or an operator. |
| `no_bound_issue` | arm | No issue of yours in progress or in review, or no exact link between the pull request and the issue. A title match is not a link. | Arm from your own issue, after linking the pull request with ado_link_create. |
| `already_armed` | arm | An open request exists. | Cancel it, or wait for its result. |
| `not_ready` | settle, send guard | A blocking policy, a reviewer vote or the review status holds. | Wait. The request stays armed. |
| `verdict_missing` | settle, send guard | No security verdict on H0 from another agent. | Post the verdict on this head. |
| `threads_active`, `threads_unreadable` | settle, send guard | Discussion is open, in an unresolved status, or cannot be read (a missing comment list included). | Resolve the threads. |
| `policies_unreadable` | settle, send guard | The policy evaluations are missing or malformed. | Wait for Azure DevOps to answer cleanly. |
| `hold`, `hold_unreadable` | settle, send guard | The hold label, or the bound issue is on hold; or labels cannot be read. | Remove the hold. |
| `paused` | settle, send guard | The company reconcile is paused. | Resume it. |
| `authority_revoked`, `unlinked` | settle, send guard | The arming agent lost its authority, or the exact link is gone. The request is retired. | Arm again as an authorised agent, after linking. |
| `daily_cap` | settle | The UTC day's slots are used. | Wait for the next UTC day, or raise the cap within bounds. |
| `day_rolled` | send guard | The UTC day changed after the claim. The request is armed again and counted on the new day. | Nothing. |
| `guard_unreadable` | send guard | The final read failed. Nothing was sent. | Nothing; the next observation decides. |
| `not_sent:<code>` | audit (`autocomplete:not_sent`) | The send guard or a pre-send failure refused the call. Nothing was sent. | Read the code: it names the refusal. |
| `head_changed` | settle | The pull request has a new head. | Re-arm at the new head. |
| `expired` | settle, send guard | The armed request has expired. | Arm again. |
| `cancel_too_late` | cancel | The completion is already being applied, or is uncertain. | Read the result with `get`. |
| `ado_refused_<status>` | settle | Azure DevOps refused the call (4xx or 429). Final. | Check the pull request, then arm again. |
| `ado_no_answer:<status>` | settle | No definite answer (5xx, 408). Uncertain. | Wait for the readback. Nothing is retried, and no hand release exists in this build. |
| `not_dispatched` | settle | A claim was never dispatched after the grace period. Nothing was sent; its slot is returned. | Arm again. |
| `applying_audit_unwritten` | settle | The applying audit could not be written. Nothing was sent. | Check the audit table, then arm again. |
| `completed_wrong_target` | settle | Completed into another target or repository. Failed, not reported as success. | A person checks the pull request. |
| `completed_unattributed` | settle | Completed on H0, not attributed to this request's call. Reported as the pull request's state. | Nothing for the automation; check who completed it. |
| `effect_audit_unrecorded` | settle | Completed and recorded, but the applied audit row is missing. | Check the request row, which is the record. |

## Known limits

- The daily cap reserves a slot before the claim. A crash between the reservation and the claim leaks one slot until the UTC day ends (fail closed). A slot is returned when a claim is given back, and never twice.
- An `uncertain` or dispatched request is held until a readback decides. If the pull request stays active and nothing completes or abandons it, the request stays held and blocks a new arm on that pull request. This is fail closed by design; a person can complete or abandon the pull request, and then the readback reports it. An operator path that can prove the ambiguous call is over is a follow-up decision.
- The completion PATCH carries no target or authority precondition. The send guard narrows the window but does not close it. The Board accepted that interval (ALRAA-3150). A retarget inside it is detected by the readback and reported as `completed_wrong_target`; it is not prevented.
- The queued answer is recognised by `completionQueueTime` set after the dispatch, with the completion options this call sent, and by `status` active at H0. This follows the Pull Requests Update contract as the plugin reads it. The comparison allows 60 seconds of clock skew between the plugin and Azure DevOps. The recognition only records the acknowledgement: a queued completion is never `applied` in this build. Attributing a queued completion would need provider evidence that links the queued operation to the completion, and none is evidenced. Confirm the field and its meaning against the live contract before any activation.
- A dispatched call whose answer is not recorded within ten minutes leaves a completion at H0 unattributed, even if this call caused it. That is the conservative outcome.
- The `hold` label, the threads and the policies are read through the plugin's Azure DevOps read path. If any cannot be read or is malformed, the request is not ready (fail closed).
