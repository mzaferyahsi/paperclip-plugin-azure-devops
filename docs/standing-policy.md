# Standing approval for KippiOwl staging (runbook)

Status: candidate for ALRAA-3117. Shipped **off**. Enabling it is a separate, human-gated step.

## What it does

A proposal from a listed operator agent for the staging build (pipeline 140) or the staging deploy (pipeline 138), on branch `main`, is **approved without an approver card** while a revision of the standing policy is active and every check below holds. The worker then queues it, after checking everything again. Anything that fails a check takes the existing approver or board route unchanged. The policy never lifts the environment Approval check, the source PR acceptance, the independent QA and Security verdicts, or ADO branch policy.

Out of scope, always: production pipelines, other environments, other organisations and projects, PR refs, secrets, grants, spend and public exposure.

## The fixed scope

These values are in code (`STANDING_FIXED` in `src/config.ts`). No setting can widen them; validation refuses any other value while the policy is enabled, even when that value is in the general allowlists, and the runtime checks use the constants, not the configuration:

- organisation `alroze`, project `alroze-technologies`;
- build pipeline `140`, deploy pipeline `138`;
- branch `refs/heads/main` only.

## Settings

All keys live under `platformAdmin.deployApproval.standingApproval`. Unknown keys are refused.

| Key | Meaning |
| --- | --- |
| `enabled` | Master switch. `false` (the default) leaves today's behaviour exactly as it is. |
| `policyId` | Lower-case id, 3 to 64 characters. |
| `grantRef` | The decision revision that grants the policy (for example the ALRAA-3112 document revision). |
| `grantIssueId` | Issue that carries the human activation card. Part of the scope hash. |
| `projectId` | Must be in `projects[]`, and that project must be named `alroze-technologies`. |
| `buildPipelineId`, `deployPipelineId` | Must be 140 and 138 (the fixed scope), each in its deploy approval list. |
| `environment` | The private staging environment name, from `deployApproval.environments`. Production names are refused. |
| `environmentId` | The Azure DevOps id of that environment. Required. The run's target is checked against this id, not only the name. Part of the scope hash. |
| `proposerAgentIds` | One or two operator agents (PlatformEng). They must not be reviewers, release attestation agents or approvers. |
| `approverUserIds` | People who may activate the policy. |
| `notBefore`, `expiresAt` | ISO 8601 window. At most 35 days. |
| `maxCommitsBehind` | 0 to 20. The commit must be in main, at most this many commits behind the tip. |
| `maxRunsPerDay` | 1 to 20. Daily slots of a **UTC** day (see below). |

Any change to a field above changes the scope hash. A changed scope is a new revision and needs a new activation. Switching `enabled` does not change the scope hash, but switching it off retires the active revision (see below).

## Activate

1. Set `enabled: true` in the plugin settings (with a complete block, as above).
2. The first proposal from a proposer creates **one** human-only confirmation card on `grantIssueId` and is refused with `activation_requested`. Nothing is approved by it. The card names the whole scope: organisation, project, both pipelines, environment and its id, image repository, proposers, the number of people who may accept, the window, the caps, the grant and the scope hash.
3. A listed person accepts the card on that issue. An agent cannot accept it, and an accepted card from someone who is not in `approverUserIds` does not activate.
4. The next proposal records revision N+1 as `active` and is approved. The worker queues it within about a minute.

Check the state at any time with `ado_standing_policy_get` (operator role). `inForce` is true only while the policy is switched on and the latest revision is active and inside its window.

## Configuration generations

The plugin keeps one persisted **configuration generation** per company (`standing_policy_generation`). Every observation of the configuration (a configuration-change event, each worker tick, and every proposal and apply) compares the switch, the policy id and the scope hash with the last one recorded. A difference starts the next generation, and every open revision of an earlier generation is retired:

- switching `enabled` off, **removing the block**, or **replacing** the policy or its scope retires the active or pending revision (`revoked`, with the reason);
- a restored configuration is a new generation: it needs a new activation card. A retired grant is never revived by restoring the old settings;
- an approved action carries the generation it was approved under and is refused (`config_generation_changed`) if the generation moved.

## How a run flows

**Propose** (the gate, when the run is proposed). The run must carry a verified issue: in progress and assigned to the proposer (`no_issue` otherwise). The cheap checks run first, then the live reads, using the exact inputs the queue call will send, at the pipeline's latest `revision` (the pinned version). On a match the plugin, in this order:

1. claims the pipeline lease (`approved` state): one open standing run per pipeline (`open_action` otherwise);
2. claims a daily slot of the UTC day, atomically, so two proposals cannot both take the last one (`rate_limit` otherwise);
3. writes the **approval evidence first**: the match row `approved`, then the audit row `standing:approved`;
4. writes the action (`approved`, with revision, config hash, configuration generation, pinned pipeline version and the UTC day of the slot).

Only step 4 makes the run dispatchable. If step 3 or 4 fails, nothing is dispatchable: the lease is released, a `refused` row with `dispatch_write_failed` is written, and the run takes the approver route.

Nothing is queued by the proposal. The response says the worker will queue it.

**Apply** (the worker, `settleApprovedActions`, through the gate). Everything is checked again against the live state:

- the approval evidence row exists (`evidence_missing` otherwise);
- the UTC day of the slot is still today (`approval_day_ended` otherwise; an approval never spends the next day's quota);
- the bound issue is still in progress and assigned to the proposer (`issue_changed` otherwise);
- the configuration generation, the revision (still active, the one approved), the window, the switch and the scope hash;
- the live facts at the **pinned pipeline version**, and the latest pipeline revision still equal to it (`definition_changed` otherwise).

Then the call that moves the action from `approved` to `applying` **claims** it. Only one call can win that move. Another call changes nothing and reports `action_claimed`. The winner then:

1. observes the configuration again (a change retires the grant here) and reads the bound issue again;
2. writes the `queue_started` evidence row in **one statement** that checks the authority when the statement runs. The newest revision is this one and active, inside its window, in the configuration generation the action was approved under, and the UTC day is the day of the slot. The window and the day are judged on the **host clock and on the database clock**: the database clock is read when the statement runs, so a window that closed, or a day that ended, while the statement was waiting still refuses. The statement also locks the configuration generation row for share, so a configuration change either waits for this statement to commit or is seen by it. If the authority no longer holds, the statement writes nothing and nothing is queued (`no_active_revision`, `config_generation_changed`, `approval_day_ended` or `authority_changed`);
3. queues the run at the pinned pipeline version, directly after that statement. The client checks the same authority once more **after it has prepared the credential and before the request leaves** (read only, no write). That final read is judged again **when its answer arrives** (ALRAA-3117 iteration 5): the host clock is read after the answer returns, and the request is refused if the window or the UTC day ends within 5 seconds of that reading, or if the answer took more than 2 seconds to return (`authority_stale`). A refused or unreadable check means the request is not sent: the action fails with `authority_changed`, `authority_stale` or `authority_unreadable`, the match row is `refused`, and the lease is released. A request that was not sent is a definite refusal, not an uncertain queue call.

Apply refusals fail the action and release its lease. A refusal before the claim touches only a row still `approved`. A refusal after the claim is written by the call that holds it. Nothing is queued in either case.

A replay of the same action never queues again. An action that is `applied` is reported as `Already applied` only when its effect audit row (`standing:applied`) exists. Otherwise the replay returns `effect_audit_unrecorded` with the recorded run id. An action still `applying` whose applied match row exists (the process stopped before the close) returns `effect_unrecorded` with that run id. The replay writes nothing; a person checks the record.

## Queue outcomes

| Answer from Azure DevOps | Action | Lease | Match row (last one for the action) |
| --- | --- | --- | --- |
| Run queued | `applied` with the run id | released | `applied` (written before the action is closed) |
| 4xx (not 408) or 429: Azure DevOps refused | `failed` | released | `failed` |
| 5xx, 408 or no answer: the request may have reached Azure DevOps | `failed` with `queue_uncertain` | **kept, state `uncertain`** | `uncertain` with `queue_uncertain` |
| Queued, but the `applied` row or the action close could not be written | stays `applying` | kept | `uncertain` with `queue_started` (the last row) |
| Queued and recorded as `applied`, but the effect audit row (`standing:applied`) could not be written | `applied` | released | `applied` is the record. The call returns `effect_audit_unrecorded`, and the receipt names the missing audit row. A replay returns the same answer with the same run id and queues nothing |
| Not sent: the authority check before the request leaves refused, or could not be read | `failed` with `authority_changed` or `authority_unreadable` | released | `refused` with the same code. The audit row is `standing:refused:<code>` at stage `send` |

Nothing is retried automatically after an uncertain answer, and the pipeline refuses further standing runs (`open_action`) while the lease is there. To close it: check Azure DevOps for a run of that pipeline on that commit. If there is one, record it as the run; if there is none, delete the lease row for that pipeline. Do this by hand, with the reason on the issue.

A `queue_started` row as the last row of an action means the plugin cannot tell whether the run was queued. Check Azure DevOps before closing the lease. The worker reports `effect_unrecorded` with the run id when it has one.

## Revoke and roll back

- **Roll back (preferred):** set `enabled: false`, or remove the block. The configuration change starts a new generation and retires the active or pending revision at once (`revoked`, reason `policy switched off or removed`). Proposals then use the approver route, exactly as before this feature.
- **Re-enable:** a new activation card is required. A revoked revision is never reused, and an approval made under it is refused at apply.
- Any configuration change that alters the scope retires the active revision the same way (`configuration changed`).
- Retirement runs on the configuration-change event and on every worker tick, not only on the next proposal.

## Verify a standing run

Each run leaves these traces:

- An `action` row with `gate_mode = 'standing_policy'`, `approved_by_policy_id`, `approved_by_policy_revision`, and status `approved` then `applying` then `applied` (or `failed`).
- `standing_policy_match` rows in order (the `seq` column): `refused` (activation), `approved` (evidence, before dispatch), `uncertain` with `queue_started` (written by the dispatch statement, immediately before the queue call), then `applied`, `failed`, `uncertain` with `queue_uncertain`, or `refused` with a code.
- `standing_policy_slot`: the daily slot the approval took (kept, even when the run was later refused).
- `standing_policy_generation`: the current configuration generation.
- `audit` rows `standing:approved`, `standing:applied`, `standing:failed:<code>`, `standing:uncertain:<code>` or `standing:refused:<code>`. Each one carries the policy id, the revision, the config hash and the action id.
- A receipt comment on the proposer's issue. A failed comment is logged; the rows above are the record.

The approval audit (`standing:approved`) and the effect audit (`standing:applied`) are **required**. If the approval audit cannot be written, the approval is not published and the run takes the approver route (`dispatch_write_failed`). If the effect audit cannot be written after the queue, the applied match row is the record, the call returns `effect_audit_unrecorded`, and the receipt names the gap. No success is reported in that case.

Refusals at proposal write a `refused` match row and a `standing:refused:<code>` audit row, and the run falls through to the approver route.

Refusal codes at proposal include `not_proposer`, `approver_initiator`, `no_issue`, `pipeline_out_of_scope`, `branch`, `parameters`, `commit_required`, `commit_mismatch`, `not_yet_active`, `expired`, `disabled`, `config_changed`, `config_generation_changed`, `org_or_project`, `main_unreadable`, `commit_not_in_main`, `commit_too_far_behind`, `definition_unreadable`, `environment_unreadable`, `environment_mismatch`, `environment_identity_mismatch`, `target_missing`, `target_ambiguous`, `target_unreadable`, `target_unparsed`, `build_not_found`, `build_definition`, `build_foreign`, `build_not_completed`, `build_not_succeeded`, `build_branch`, `build_commit`, `provenance_missing`, `provenance_<reason>`, `provenance_reference_mismatch`, `open_action`, `rate_limit`, `dispatch_write_failed`, `activation_requested`, `activation_pending`, `activation_rejected`, `activation_card_missing` and `activation_card_failed`.

Apply refusals add `no_active_revision`, `revision_changed`, `definition_changed`, `action_expired`, `definition_unreadable`, `approval_day_ended`, `evidence_missing`, `issue_changed`, `evidence_write_failed`, `authority_changed`, `config_generation_changed`, `open_action`, and `action_claimed`. The last one is returned to a call that did not win the claim, and that call changes nothing.

## How the 138 run is checked

1. The parameters are exactly `imageReference`, `sourceCommit` and `buildId`, all strings, and the run commit equals `sourceCommit`.
2. `imageReference` is `<imageRepository>@sha256:<64 hex>`, and it equals the digest in the build's artifact.
3. The build `buildId` is a completed, succeeded 140 run queued by the author identity, on main, at `sourceCommit`.
4. Its `image-provenance` artifact parses, and its commit and build id equal the pinned values.
5. The expanded YAML of 138, read at the **pinned pipeline version** with a preview of the same body the queue call sends (`runBody`: ref, pinned commit and parameters), is parsed by a small fail-closed block-YAML reader (`src/standing/yaml.ts`; the plugin declares no YAML library). The deployment jobs are the `deployment` keys of a job in the root `jobs` or in a stage's `jobs`. Each one must have exactly one `environment` key, in a form the reader understands: a name, a quoted name, or a mapping with `name` and optionally `resourceType`. A `deployment` key anywhere else, the text of a block scalar (a script), a duplicate key, an anchor, an alias, a tag, a second document, tab indentation, a multi-line scalar and a job container in flow form all refuse. An `environment` key outside a deployment job is not a target. Line breaks are LF or CRLF only: a bare CR, or a Unicode line or next-line separator, refuses, so no line can be skipped with a comment.
6. The environment named by the configuration has the configured `environmentId` in Azure DevOps. A same-named environment with another id refuses.
7. The pipeline's latest revision is the version the approval pinned (`definition_changed` otherwise).

Every ADO read uses the admin identity. Without `identities.admin`, the policy refuses. The Azure DevOps API takes the pinned version as the `pipelineVersion` query parameter on the run (`POST pipelines/{id}/runs`) and on the preview.

## Storage

- `standing_policy_revision` (migration 007): append-only. The store only inserts. The primary key `(company_id, policy_id, revision)` makes a racing writer fail, not overwrite. A database check refuses windows longer than 35 days. Each row carries its configuration generation.
- `standing_policy_generation`: one row per company, the current generation and the fingerprint it was observed with. Advanced only by a single conditional update.
- `standing_policy_match`: one row per refusal, approval, pre-queue marker or effect, with the revision and the scope snapshot. `seq` orders the rows.
- `standing_policy_slot`: the daily slot claims. Primary key `(company, policy, UTC day, slot)`. Slots are kept, never released.
- `standing_policy_lease`: one row per pipeline, state `approved`, `applying` or `uncertain`.
- `action.approved_by_policy_id` and `action.approved_by_policy_revision`: link the approved action to its revision.

## Known limits

- The card is accepted by a person, but the plugin does not check that person's ADO permissions. The list in `approverUserIds` is the only check.
- A configuration that is removed or switched off and restored again **between two observations** (no change event delivered, no worker tick in between) looks unchanged to the plugin. The grant then stays active. Observed changes, including a removal followed by a restoration that the plugin sees, always retire it.
- A revocation that commits **after the request has passed its last authority check** can still let that one run go. The last check runs just before the request leaves, so the gap is the final client step before the socket write, not the credential preparation or the database round trip. Nothing holds a database lock across the queue call. The run is audited with its revision and its `queue_started` row, so it is visible. A queue request already sent to Azure DevOps has Azure DevOps's own outcome.
- The database clock and the host clock are both checked. The database check can only refuse more, never less. The last word is the host clock read when the final authority answer arrives, with a 5-second margin, which absorbs a small difference between the two clocks. A difference larger than that is a deployment fault, not something the code absorbs.
- The live facts (main, the definition revision, the preview and the build) are read before the claim. The dispatch statement checks the authority again, not those facts. A commit that leaves main in between is not re-read.
- Approval and apply are separate steps: a proposal returns `approved`, and the run is queued by the worker, within about a minute.
- An approved action that is never applied before its lifetime (one hour) is not applied, and its pipeline lease can be taken over by a later proposal. An `uncertain` or `applying` lease is never taken over.
- A daily slot is claimed at proposal and belongs to its UTC day. An approval whose day has ended at apply is refused; the run must be proposed again on the new day.
- Daily caps count UTC days, not a rolling 24 hours.
- An uncertain queue answer, or a `queue_started` row without a later outcome, needs a person to check Azure DevOps and close the lease. The plugin does not query ADO to reconcile it.
- The preview's use of the pinned version follows the Azure DevOps REST reference for the run endpoint; the preview endpoint takes the same parameter in this implementation. Confirm it on the first staging run by comparing the preview's expansion with the queued run's definition revision.
