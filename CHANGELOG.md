# Changelog

## 0.18.2
- `ado_pipeline_find` with a pipeline id also returns the definition's `repositoryId`, so the deploy repository GUID for `pipelineEvents.deployRepositoryId` can be read through the plugin.

## 0.18.1

- Opt-in automatic light review requests for ready KippiOwl PRs into main (ALRAA-3216). The plugin requires a verified producer link and uses the staging light gate's reviewer policy. Each new head gets its own request and preserves prior tasks. Delta review requires approval from the assigned reviewer on the latest prior requested head. Otherwise the request calls for a full review and a recheck of prior findings. Request failures are audited and do not change the completion gate.

## 0.18.0

- Staging light gate (ALRAA-3215, default off) for same-repository KippiOwl PRs into main. Requires an exact-head TechLead verdict and approved blocking policies, plus Security for a sensitive or unverified changed-file list. Both completion entry points share the auto-complete engine and send guard. Settings and approval readback expose the required functions and changed-file classification. See [the staging light gate runbook](docs/staging-light-gate.md).

## 0.17.7

- New read tool `ado_pipeline_trigger_get` (operator role; ALRAA-3190, design ALRAA-3189). It reports the effective CI trigger settings of KippiOwl pipeline 140: the definition revision, the queue state, whether the definition overrides the YAML, and the effective branch filters and batch setting. The target is fixed in code (organization `alroze`, project `alroze-technologies`, repository `KippiOwl`, pipeline 140, YAML commit `39be367...`). Anything else is refused as `target_not_allowed` before any Azure DevOps call. Only `expectedRevision` 28, the Board-approved revision, is accepted; any other value is refused as `target_not_allowed` before any Azure DevOps call. Nothing is read unless the live revision is 28 too; a mismatch returns only the revision pair. A field that cannot be read is `unknown` with a reason. One successful read or one revision mismatch ends the approved read: exclusive admission is taken before the first GET, and the outcome is one row. Later calls return `already_read` with no Azure DevOps call; a call that loses the admission race returns `read_in_progress`. A failure that happens before the terminal outcome write (a refused or failed GET) releases the admission. Once the terminal write is attempted the admission is never released: a failed or unacknowledged write is read back once, a durable row answers as the recorded outcome, and otherwise the call returns `outcome_unconfirmed` with no data and later calls return `read_in_progress` (an operator checks the ledger). The handler makes GET requests only (`getBuildDefinition`, and `repoItemText` for the YAML when the definition does not override it), on the primary read identity only (no author fallback). Provider refusals map to stable codes with fixed messages and no provider text. No new permission, identity or configuration field.
- `AdoApi.getBuildDefinition` return type gains the `settingsSourceType`, `branchFilters` and `batchChanges` fields of the trigger. `ado_pipeline_find` output is unchanged.

## Unreleased

- Scoped auto-complete for KippiOwl pull requests into `main` can be enabled (ALRAA-3176, Board authorisation ALRAA-3150). `platformAdmin.autoComplete.enabled: true` passes validation for the fixed scope (organisation `alroze`, project `alroze-technologies`, repository `KippiOwl`, target `refs/heads/main`). The route no longer requires an Azure DevOps-enforced control: the Board accepted the interval between the final read and the completion request, and the shipped basis is `BOARD_ACCEPTED_INTERVAL`. The send guard still re-reads repository, target, head, policies, verdicts, threads, hold and authority right before the call; a retarget in the interval is reported as `completed_wrong_target`. Arm refusal `target_unverified` is replaced by `target_withdrawn`, which applies only when the basis is withdrawn. The switch stays off by default. Policy bypass stays off.
- Scoped head-bound auto-complete for KippiOwl pull requests into `main` (ALRAA-3157, design ALRAA-3153; shipped off). An author agent or operator arms one completion for one exact head. A settle on the existing tick and PR webhook re-checks every gate on live state and completes through `completePr` (`lastMergeSourceCommit` = armed head, `bypassPolicy` false). No approval card and no merge task. Tools `ado_pr_autocomplete_arm_apply`, `ado_pr_autocomplete_cancel_apply`, `ado_pr_autocomplete_get`. Config `platformAdmin.autoComplete` (strict, default off). Migration 008 (`autocomplete_request`, one open request per pull request), additive. Runbook: `docs/autocomplete.md`.
- Standing approval policy for KippiOwl staging (ALRAA-3117 candidate, shipped off). A scoped run of the staging build (140) or deploy (138) on `main`, proposed by a listed operator agent, can be applied without an approver card while a human-activated revision is in force. Every other case takes the existing approver or board route unchanged. Design, activation and rollback: `docs/standing-policy.md`.
- Config: `platformAdmin.deployApproval.standingApproval` (strict, default off). Enabling it requires platformAdmin, deployApproval, identities.admin and identities.author, and a 35-day cap on the validity window.
- Migration 007 (`standing_policy_revision`, `standing_policy_match`, two columns on `action`). Additive and idempotent; revisions are insert-only.
- New read tool `ado_standing_policy_get` (operator role): the policy in force, its scope without approver ids, and recent matches and refusals. No tool creates, revokes or activates a policy.
- Activation is a human-only confirmation card on the grant issue, accepted by a listed person. An agent acceptance, or a card from someone not listed, never activates.
- Nothing changes while the flag is off: the approver route, the environment Approval check and every review gate are as before.
- Review fixes (SecurityEng, PR !384): a proposal only approves and claims a daily slot and a pipeline lease; the worker queues it after every check is repeated against live state, including the revision, the window, the switch and the pipeline definition revision. A switch off or a scope change retires the revision on the configuration-change event.
- The deploy preview uses the exact body the queue call sends (`runBody`), and an environment value is read in full or refused. Organisation, project and pipelines are fixed in code (`STANDING_FIXED`) and enforced by validation; the activation card names the whole scope.
- A standing run needs a verified issue bound to the proposer. A queue call that may have reached Azure DevOps is recorded as `uncertain` and keeps the pipeline lease: it is never retried automatically. A 4xx or 429 answer is definite and releases the lease.
- Migration 007 (still a candidate, not yet installed): adds `standing_policy_slot` and `standing_policy_lease`, and the match outcomes `approved` and `uncertain`.
- Review round 2 fixes (SecurityEng, PR !384, iteration 2). (1) Removal or replacement retires a grant: each observation of the configuration (event, worker tick, proposal, apply) compares the switch, policy and scope with a persisted configuration generation (`standing_policy_generation`). A change retires every open revision of an earlier generation, including when the block is removed, and an approved action of an earlier generation is refused (`config_generation_changed`). (2) The pipeline version is pinned: the revision is read with `GET pipelines/{id}`, and the preview and the queue both send `pipelineVersion`. The deploy target is read structurally job by job: only a deployment job's direct `environment` key counts, every job must name exactly one environment, and an unreadable form refuses (`target_*`). The environment is also checked by its Azure DevOps id (`standingApproval.environmentId`, required, in the scope hash and on the card; `environment_identity_mismatch`). (3) The daily cap belongs to the UTC day of the slot: an approval whose day has ended at apply is refused (`approval_day_ended`). (4) Evidence first: the approval match row and its audit are written before the dispatchable action; a failed write releases the pipeline and takes the approver route (`dispatch_write_failed`). Apply requires the approval row (`evidence_missing`), rechecks the bound issue (`issue_changed`), and writes a `queue_started` row before the queue call; the applied row is written before the action is closed, and a failure there leaves `effect_unrecorded` for a person to check.
- Match rows are ordered by a sequence (`seq`), not by time and a random id. Migration 007 (still unpublished) adds `config_generation` on revisions and `seq` on matches.
- Review round 4 fixes (SecurityEng, PR !384, iteration 4). (1) The dispatch statement judges the window and the UTC day on the database clock when it runs, as well as on the host clock, so a window that closed or a day that ended while the statement waited refuses. It locks the configuration generation row for share, which orders a dispatch record against a revocation. The client checks the same authority again after the credential is prepared and just before the request leaves (`beforeSend` in `AdoClient.request`); a refusal or an unreadable check means the request was not sent and is a definite refusal (`authority_changed`, `authority_unreadable`). (2) The deploy target reader refuses a bare CR and the Unicode line and next-line separators before it tokenises, so no line can be skipped with a comment; LF and CRLF, mixed, are read in full. (3) A replay of an applied action never queues again. It is reported as `Already applied` only when its `standing:applied` audit row exists; otherwise it returns `effect_audit_unrecorded` with the recorded run id. An action still `applying` with an applied match row returns `effect_unrecorded` with that run id. Tests: window and day on the database clock while the statement is pending, the send check after the record, a replay after the audit failure, a stop between the applied row and the close, and the bare CR and separator cases.
- Review round 3 fixes (SecurityEng, PR !384, iteration 3). (1) The deploy target is read structurally by a small fail-closed block-YAML reader (`src/standing/yaml.ts`; the plugin declares no YAML library, and none is added). Only a `deployment` key of a job in the root `jobs` or a stage's `jobs` counts; every deployment job must name exactly one environment. A script's text, a quoted or flow key in an unexpected place, an anchor, an alias, a tag, a second document and tab indentation refuse.
- Dispatch boundary: after the claim, the configuration is observed again, the bound issue is read again, and one statement writes the `queue_started` evidence only if the newest revision is still active and inside its window, in the approved configuration generation, on the UTC day of the slot. The queue call follows that statement directly. A revocation that lands first makes the statement write nothing.
- Apply claims: a refusal before the claim touches only a row still `approved`. A call that loses the claim changes nothing and reports `action_claimed`; the lease is released only by the call that moved the action to `failed` or `applied`. A terminal write checks its row count.
- Required audit: the approval audit (`standing:approved`) is written strictly before the action is dispatchable; if it fails, the run takes the approver route (`dispatch_write_failed`). The effect audit (`standing:applied`) is strict too; if it fails after the queue, the applied match row is the record, the call returns `effect_audit_unrecorded`, and the receipt names the gap.
- Tests: the target reader (quoted keys, script text, stray keys, flow containers, anchors, aliases, multi-document, tabs, multi-line scalars); the revocation during a pending dispatch write; overlapping apply calls with a refusal from the losing call; concurrent apply calls; approval and effect audit failures; the dispatch statement's own checks. The six pg cases fail on the previous source.
- Review round 5 fixes (SecurityEng, PR !384, iteration 5). The final authority read before the request leaves is judged again when its answer arrives: the host clock is read after the answer returns, and the send is refused as `authority_changed` if the window or the UTC day ends within a 5-second margin of that reading, or as `authority_stale` if the answer took more than 2 seconds to return. A late successful answer therefore cannot start a request after the cutoff. Runbook: `docs/standing-policy.md`. Tests: a successful read delivered after the window has closed, and a successful read delivered after the bound with the window still open; both start no request and fail against the previous engine.

## 0.17.6

- The stuck reviewer policy heal (ALRAA-3019, KippiOwl !362) also covers a queued "Minimum number of reviewers" evaluation whose context is exactly `{"evaluatedSourceCommit": <current head>}`. Azure DevOps left such a policy queued although the reviewer identity had its own 10 (or 5) vote on that head. Before, `isStuckReviewerEvaluation` matched only an empty context, so neither the automatic heal nor `ado_pr_policy_queue_apply` (policy `reviewers`) treated it as stuck. The empty-context shape is unchanged.
- Head shape safeguard: it applies only to the head shape and is checked with one read-only `GET git/repositories/{repo}/pushes?searchCriteria.refName=<source branch>&searchCriteria.includeRefUpdates=true&$top=1`. The pusher counts only when that newest push set the exact source branch to the pull request's current head (its ref update names the branch and the head commit, case-insensitive). The refresh runs only when that pusher is known and is not the reviewer identity. A fork pull request (its source branch is not in the target repository) is refused without that read. A failed read, a missing or mismatched ref update, or an empty list writes nothing (fail closed). The check runs before the once-per-hour key, so a refusal does not consume the hour. Other reviewers' votes, the 8-minute clock, the once-per-hour key, the writeOwnVote guards and the approval flow are unchanged.
- The refresh re-checks the head shape at its final read, for each pending evaluation before its own turn: the evaluation's context must still have the shape that was approved (empty stays empty, the head shape stays the head shape), otherwise the action stops with `state_changed`; a head-shape evaluation also needs the same last-pusher evidence at that read, otherwise it stops with `not_ready`. Nothing is written for the evaluation in either case.
- `ado_pr_policy_queue_apply` (policy `reviewers`) refuses the head shape with `not_ready` when the reviewer identity is the last pusher, or when the last pusher cannot be shown. The "nothing is stuck" text now names the head shape. The approval hash adds the head-shape evaluation ids only when there are some, so the empty-context hash is unchanged.
- No new capability, permission, secret, service or config field. The pushes read uses the reviewer identity's existing read access (the same GET the worker already makes).

## 0.17.5

- `ado_pr_policy_queue_apply` with `policy: "reviewers"` now clears a stuck "Minimum number of reviewers" policy itself (ALRAA-2987, follow-up to ALRAA-2968). Before, it only requeued the evaluation, which does not clear a policy queued with empty context. Now it zeroes and restores the reviewer identity's own 5 or 10 vote on the current head (never another reviewer's), then requeues the evaluation. It is refused up front (`not_ready`) without that own vote, and the approval is bound to the policy kind and that vote. A refresh that is refused or fails after approval is recorded as failed, nothing is requeued, and the tool returns `refresh_skipped` or `refresh_failed`. The `build` kind is unchanged. The automatic 0.17.4 path and its once-per-hour key are unchanged.
- Review fixes for ALRAA-2987 (SecurityEng, PR !360): the reviewers refresh writes only the approved tuple. Before any write the pull request, its pending evaluations and the reviewer's own vote are read again and must equal what was approved; otherwise the action stops with `state_changed` and writes nothing. The service guard writes only while the reviewer's vote still reads the approved 5 or 10 on the approved head, and restores that same vote. A change there is `refresh_skipped` (`head_changed`, `vote_changed`, `removed`, `not_positive`) with no reviewer PUT and no policy PATCH. Only a queued Minimum number of reviewers evaluation with empty context is acted on, the same state the automatic path uses; rejected, running or evaluations with context are refused as `not_ready`. The approver read, the approval card and the escalation card name the refresh, the head and the vote. A Build queue card now says it queues the Build policy instead of confirming a merge; the Build behaviour is unchanged. Error responses from every tool now also carry the tool's bounded, sanitized `data` (for example the evaluations already requeued and `refresh`), so a failed or skipped refresh reports its prior effects.
- Review round 2 for ALRAA-2987 (SecurityEng, PR !360, iteration 2). (a) The 8 minutes of the automatic heal (Build requeue and reviewer refresh, 0.17.4) are measured from the first look that saw the policy stuck on that head, not from the previous look. Before, every read reset the clock, so a pull request read more often than every 8 minutes was never healed. The first-seen keys are `buildstuck-first:` and `reviewerstuck-first:`; they are forgotten when the state clears, the head changes, the evaluation is missing from a look, or the pull request is not active or is a draft. The once-per-hour heal keys and every other safeguard are unchanged. (b) Proposing, refusing and re-checking `ado_pr_policy_queue_apply` read the pull request only: no vote, no policy and no ledger effect is written by the manual check, and the automatic heal is not run from it. (c) Before each pending evaluation's turn the pull request is read again: a changed head stops the action (`state_changed`); an evaluation that is no longer stuck is left alone (`refresh: skipped:no_longer_stuck`). (d) A requeue that fails after the vote was confirmed restored returns `requeue_failed` with the earlier refreshes and requeues in `data`, and the action is recorded as failed.
- Docs: the repository copy of the skill now has the 0.17.4 auto-refresh paragraph and "Do not ask the Boss to vote".

## 0.17.4

- A stuck "Minimum number of reviewers" policy is refreshed by the plugin (ALRAA-2970). After a push the policy can stay queued with empty context although the reviewer identity's own vote is on the pull request. On the second look (same head, at least 8 minutes later, queued with empty context on both looks, the reviewer identity's own vote 5 or 10) the plugin does what the board's refresh-reviewer-vote does: it re-reads the pull request, zeroes the reviewer identity's own vote, waits 2 seconds, re-reads again and restores the vote only if the identity's entry is present with an explicit 0 and the head is unchanged. Every write re-reads the pull request first and is sent with transport retries off; a failed write is read back, and sent again only after a fresh read if it did not land (at most twice). A removed reviewer is not added back. A zeroing whose answer failed and that reads 0 is not restored over: a reviewer's own withdrawal also reads 0, so the vote is left at 0 and a warning asks for a check by hand. It never writes another reviewer's vote and sends no policy re-evaluation. At most once per policy, head and hour. Metrics: `ado.policy.reviewer_refresh_sent` (the zeroing was accepted) and `ado.policy.reviewer_recovered` (a later read shows the policy approved on the same head). A refresh that is not followed by a recovery is not counted as one. No new capability, permission, scope, secret or config field.

## 0.17.3

- Fix: ctx.db array parameters broke ANY($n::text[]) (release bundle tick, env approval moves)

## 0.17.2

- Merge release: 0.17.1 plus the 0.16.2-0.16.5 line (no confirmation card on closed issues, `ado_pipeline_run_cancel_apply`, shorter tool descriptions, `ado_pr_policy_queue_apply` policy=reviewers, Git CreateRepository check before `ado_repo_create`, skill changes). Keeps every 0.17.x feature (configured-companies skip after 3 refusals, release bundle, npm/GitHub publish). Tool count is now 52.

## 0.17.1

- The worker stops asking the host for configuration of companies that have none. Configured companies are now tracked from `onConfigChanged` (the host replays stored configs at startup and sends each save, with the company id), so `inbox-drain`, `reconcile` and health no longer call `config.get` for every company. This removes the `"config.get": company context is required` host errors (about 128 an hour). A refusal counts as "no config" when it is `company context is required` or `Missing or unknown invocation scope` (the scheduled-job scope); a company is skipped only after 3 refusals in a row. Any successful read resets the count, and a config change for the company re-includes it. Other read errors are a transient skip for that run and do not count. No new capability, permission or external service; Alroze Technologies keeps its reconcile and inbox drain.

## 0.17.0

- Staging release bundle approval (ALRAA-1780 design v2, ALRAA-1785). New tools `ado_release_bundle_create` (gated, author-role proposers), `ado_release_bundle_get` (read) and `ado_release_bundle_revoke_apply` (write, narrowing only). One human-only card replaces the two pipeline-run cards for pipeline 140 (build) and 138 (deploy); the environment approval and the three attestations are unchanged.
- New job `release-bundle` (every minute) runs the steps with the author identity only and reads with the admin identity. Every step is one compare-and-set on the bundle row (status, window, argument hash, config hash, lease). Crash recovery adopts a run only on an exact match of commit, branch, reason, requester, parameters, variables and resources; a deploy run is never queued twice.
- The digest comes only from the `image-provenance` build artifact of the pinned build (repository, commit and build id are checked). Tags and logs are never read. No registry credential.
- `ado_pipeline_run_create` is unchanged: 140 and 138 on `main` stay gated for every caller. Deploy approval control 6 accepts a bundle ledger row only while an approved bundle row backs that exact run.
- Migration `006_release_bundle.sql` (additive). Config block `platformAdmin.deployApproval.releaseBundle`, default off; every violation refuses the config. Settings card "Staging release bundle". Tool count is now 51 (the README said 47, the manifest had 48).
- Deviation from the design: the host refuses `CREATE TRIGGER` in plugin migrations, so the freeze trigger is replaced by CHECK constraints plus a store that never names a frozen column (tested). No transactions either: bundle row and ledger row are two ordered idempotent writes and every tick repairs a missing ledger row.
## 0.16.5

- `ado_repo_create` now checks the author identity's Git "Create repository" right before it creates a confirmation card. Without it the call fails at once with `missing_permission` and says what to grant, instead of failing after a person approved (TF401027, ALRAA-1850). `ado_permissions_get` reports `createRepository` for both identities. No new tool, capability or config.

## 0.16.4

- `ado_pr_policy_queue_apply` takes an optional `policy` parameter: `build` (default, unchanged) or `reviewers`. With `reviewers` it asks Azure DevOps to re-evaluate a pending (not approved) "Minimum number of reviewers" evaluation with the same PATCH on policy/evaluations/{id}, for the case where the evaluation stays queued after the votes. Same two-phase approval, same operator role, same issue rules. No new capability, no new tool, no config change.

## 0.16.3

- Tool descriptions and shared parameter text shortened (about 10% fewer tokens for the 49 tools: roughly 10.0k to 9.1k). Behaviour unchanged.

## 0.16.2

- Fix: `ado_pr_abandon_apply` (and every other gated tool) crashed with "The Azure DevOps tool failed unexpectedly" when the first issue linked to the pull request was closed: the confirmation card was put on that closed issue and the host refused ("Cannot create an interaction on a closed issue"). The card now goes on the caller's own open linked issue, then any open linked issue, then the caller's checked-out issue. If every candidate is closed the tool answers `no_open_issue_for_confirmation` instead of crashing.
- New tool `ado_pipeline_run_cancel_apply` (operator): cancel a hung or superseded run by run id so it stops holding the agent pool. Needs a reason, is audited, starts nothing, so it needs no approval. A finished run is reported and left alone. 49 tools.
- No new capabilities, so the upgrade is an ordinary `scripts/upgrade-live.sh` (no uninstall).

## 0.16.1

- Settings page: new "Library variable groups" card (Pipelines panel). It holds the platform administration switch, the allowlist of group names and, per group, the secret variables with the Paperclip secret behind each one.

## 0.16.0

- New gated tool `ado_variable_group_update`: create or change one allowlisted Library variable group. Two phases, confirmed by a person (approver agents cannot decide it).
- Plain variables carry their value, which is shown on the approval card. Secret variables are named only: the value comes from the Paperclip secret bound to that variable in `platformAdmin.variableGroups[].secrets`, is read at apply time, written as a secret variable and never stored, logged, audited or returned. Agents cannot choose which secret is used.
- Guards: group allowlist (exact names), credential-looking names refused as plain variables, a secret variable can never be turned into a plain one, nothing is deleted, variables not listed are left alone, a secret may not reuse one of the plugin's own credentials, readback verifies names, plain values and the secret flag.
- Off unless `platformAdmin.enabled` and a group is listed. No new host capability: upgrades in place.

## 0.15.1

- Approver lookup: ask the identities API for the Account and Mail properties explicitly, and also accept a single-candidate match on the display name when ADO stores a Microsoft account as `name domain` without an Account property (seen for a personal Microsoft account). The not_an_ado_identity error now reports how many candidates came back and how many matched. Still requires exactly one active, non-group, non-plugin identity.

## 0.15.0

- Governed staging deploy approval (ALRAA-1280, slices 1–5). New tools `ado_environment_approval_get` (read) and `ado_environment_approval_post` (write) for the `deploy_approver` role (the single agent listed in `platformAdmin.deployApproval.approverAgentIds`) and `ado_release_verdict_post` (write) for reviewers with a configured release function (TechLead, QA, SecurityEng). The CEO decides the `kippiowl-staging` environment Approval check through the plugin; the worker applies the decision with the admin PAT, which agents never see. Every control is re-evaluated live before and immediately before the decision: allowlisted environment (resolved through the check configuration, fail closed), pending approval assigned to the admin identity, allowlisted deploy pipeline run on the exact source branch with a manual requester, strict `imageReference`/`sourceCommit`/`buildId` parameter binding, a succeeded build from an allowlisted build pipeline on the same commit, tuple-exact release attestations from all three reviewer functions, a release issue that is open and unblocked, a ledger trace of the run to a non-CEO proposer, and one decision per approval id (a repeat returns the first outcome; a different decision is refused). Approve is the only path that lets a pipeline continue; reject is narrow and never touches anything out of scope. Everything is audited without secrets; `release_verdict` is a new migration. Everything is off until `platformAdmin.deployApproval.enabled` is set; see `docs/architecture.md` for controls, config, threat table and rollback. No installation, enablement or pipeline change is part of this release; pipeline 141 stays disabled.

## 0.14.0

- Merges the organisation's platform administration work (branch feat/platform-admin, its own "0.13.0") with 0.13.x. It adds scoped environment and secure-file read tools, a human-gated secure-file pipeline grant and a human-gated Approval check on allowlisted environments. Off unless `platformAdmin` is enabled and `identities.admin` is bound.
- Keeps `ado_pr_policy_queue_apply` and the `inspect-*` board actions, which the branch predated. Installing the branch alone would have dropped them.

## 0.13.3

- New board action `inspect-build` (read only): the steps of a build with their results and the log tail of failed steps. Needs projectId and buildId.

## 0.13.2

- `inspect-pr-policy` with `commit` and `yamlFull: true` also returns the pipeline YAML text (first 20 KB). Board only, read only.

## 0.13.1

- Board action `inspect-pr-policy` accepts an optional `commit` (40 hex) and then also returns the pool lines of the pipeline YAML at that commit (`yamlPool`), so the board can see where a policy run would really go. Read only.

## 0.13.0

- New tool `ado_pr_policy_queue_apply` (operator role, gated): queues the Build policy of a pull request on its head, like the Queue button for manual-queue-only policies. Until now only a board action could do this, so agents had no supported way and fell back to generic pipeline runs, which are not linked to the policy. Two phases like `ado_pipeline_run_create`: the approval (a person on the issue, or an approver agent when approvers decide) is bound to the head commit and the Build policy evaluations, a used request is spent so a new attempt needs a new approval, and replaying an action queues nothing. It changes no policy, vote or merge.

## 0.12.1

- Fix: the opencode tool server refused every call with "no project" in runs woken by the heartbeat timer, because such runs carry no task. It now finds a project step by step: project id, the run's task, the agent's own in-progress, todo or blocked issue, then any project of the company. The host only needs a project of the company for the run context. The command-line helper got the same fallback.

## 0.12.0

- New setting **Agent tools: install the Azure DevOps tools for opencode agents** (Settings, Pipelines tab). Paperclip gives plugin tools only to some adapters, so agents on `opencode_local` had none. When on, the plugin installs a small stdio MCP server (`azdo`) next to the opencode config of every agent that holds a role, adds it to that config with an `azdo_*` allow, and keeps it current every minute. Turning the setting off removes it. The tools appear as `azdo_ado_pr_get` and so on and call the same tools through the host with the run's own credentials, so roles, approvals and audit are unchanged. Other config entries are never touched; a backup `opencode.json.bak-azdo` is kept.

## 0.11.14

- Fix: a new `ado_pipeline_run_create` proposal (no `actionId`) after an identical run was already applied now creates a fresh action with its own approval. Before, it returned the old "Already applied" action. A pending identical attempt is still reused, replaying an applied `actionId` still queues nothing, and the rejection cooldown, expiry, commit and input binding and apply locking are unchanged. Other tools keep "Already applied". On equal timestamps an applied row no longer masks a pending one.
- Documented the difference between proposing a new attempt and checking or replaying an action (tool description and skill).

## 0.11.13

- The plugin closes the "Approve: ..." task it creates once the action has left the approvers' hands (done; cancelled if it expired with no decision). Before, nothing closed it and it stayed in progress. The same job closes older stuck ones.

## 0.11.12

- Fix: a tool that needs an issue (protected pipeline run, definition and repository changes, links, commits) now uses the issue the heartbeat run has checked out. Before, it used the agent's only in-progress issue, so an agent with two in-progress issues got `no_issue_for_confirmation`.
- `ado_pipeline_run_create` takes an optional `issueId` (must be in progress and assigned to the caller).

## 0.11.11

- The refusal for `ado_pr_gate_post` now says that QA and Security verdicts use `ado_pr_review_post`, so agents do not ask for a gate role they do not need.

## 0.11.10

- Fix: the saved list of allowed pipeline queues was cut to its first 20 entries, so queues added later (for example Default, id 1) were refused with queue_not_allowed. The limit is now 200.

## 0.11.9

- Board action `refresh-reviewer-vote`: sets the reviewer bot vote to 0 and back, so Azure DevOps evaluates a stale Minimum-reviewers policy again.

## 0.11.8

- `inspect-pr-policy` can list the latest pushes to a branch (`repositoryId`, `refName`) to check last-pusher rules.

## 0.11.7

- `inspect-pr-policy` also shows the reviewer-policy settings (minimum approvers, creator vote, last-pusher vote, reset on push).

## 0.11.6

- Board action `requeue-pr-policy` accepts an optional `evaluationId` to re-queue any one policy (for example a stuck Minimum number of reviewers), not only Build policies.

## 0.11.5
- A Build policy that stays "queued" with no build on the head (for example because its pipeline was disabled when the pull request opened) is now evaluated again by the reconciler: when the same head shows it on two looks at least 8 minutes apart, once per policy, head and hour. Azure DevOps then queues the policy's own validation build on the unchanged head, so reviews stay valid. Nobody has to ask for it or merge by hand in the portal.

## 0.11.4
- Protected pipeline runs are decided by approver agents when the approval mode uses them (setting `approval.pipelineRunsByApprovers`, default on; Merge approval tab, Rules). Before, they always went to a person, whatever the mode. The proposer must give a reason; the proposer cannot decide; with no other approver the board gets the card. `ado_pr_approval_get` takes an `actionId` of a run and shows project, pipeline, branch, reason and proposer. Abandoning a pull request still needs a person.

## 0.11.3
- An approver may also be a reviewer or a staging gate agent. The blanket settings errors are gone. Separation of duties stays per pull request: an approver is refused on a pull request they opened or proposed, on a commit they gave a verdict on, and now also on a commit whose staging gate result they posted. Such an approver is left out of the eligible approvers, so the board decides when nobody else is eligible.

## 0.11.2
- An agent may now be both an approver and an author (for example the CEO). The blanket settings error is gone; the per pull request rule stays: an approver is refused on any pull request they opened or proposed, and cannot give a verdict. When that leaves no approver, the board gets the card (0.11.1).

## 0.11.1
- Merge approval: when no configured approver may decide a pull request (the approver authored it, proposed it or gave a verdict), the plugin no longer waits for an approver that cannot act. It puts the board's confirmation card on the issue at once, and approving that card merges the pull request. Verdicts, build policy and staging gate are checked first. Setting `approval.boardWhenNoApprover` (default on; Merge approval tab, Rules).

## 0.11.0
- Settings page redesigned. Seven tabs (Overview, Connection, Agents and access, Merge approval, Pipelines, Webhooks and limits, Tools) replace one long page with an "Advanced" fold. One agents table (a row per agent, a column per duty) replaces the separate author, reviewer, operator, approver, QA, Security and staging-gate checklists; author and reviewer exclude each other and a verdict makes the agent a reviewer. Merge approval is a three-way choice with a plain explanation, then rules in plain cards. A sticky bar shows unsaved changes with Save and Discard, and the browser warns before leaving with unsaved changes. Status tiles replace the one-line status. No setting changed meaning and no migration.

## 0.10.2
- Fix: a person's approval of a confirmation card failed with a generic tool error when their Paperclip user id was not a UUID (the approver column was typed uuid). Migration 003 stores it as text. Settings queue labels show the project; board actions `inspect-pr-policy` (read-only policy and pipeline diagnosis) and organization pool listing in `discover-queues`.

## 0.10.1
- Settings: agent queues, repositories with a staging gate and repositories that need no pipeline are picked from lists (loaded from Azure DevOps) instead of typed as ids or names. New action `discover-queues`.

## 0.10.0
- Agents no longer need a PAT or az: 12 read tools (repository files and trees, branches, pipelines, runs by commit, branch policies, pipeline preview, resource access, service connections, variable group names, agent queues, identity permissions), log tail by task, and runs pinned to an exact commit.
- Gated tools `ado_pipeline_create`, `ado_pipeline_update` and `ado_repo_create` (off by default; a person confirms; pipelines are created disabled). 36 tools.

## 0.9.7
- Operators (for example a Tech Lead who pushes fixes) can publish or un-draft a pull request with `ado_pr_update`; for them only the draft state may change. Authors keep full update rights on pull requests the plugin opened.

## 0.9.6
- `approval.pipelineOptionalRepositories`: repositories with no pipeline (a handbook) do not need an approved Build policy for the approval check. `scripts/upgrade-live.sh` upgrades and re-enables the plugin.

## 0.9.5
- Hand-opened pull requests are manageable in the organisation: an author agent whose issue it is linked to can publish or un-draft it (only the draft state), the new setting "Allow pull requests opened by hand with no recorded author agent" lets them be reviewed and approved, and adoption (`author: true`) stays available.

## 0.9.4
- Pull requests opened by hand can be adopted: `ado_link_create` with `author: true` records the calling author agent (once, on its own issue); then `ado_pr_update` and the approval flow work.

## 0.9.3
- `ado_pr_get` and the other pull request results now include `headCommit`, so reviewers can confirm the exact commit they reviewed.
- Agent guide: open pull requests with `ado_pr_create`; hand-opened and draft pull requests cannot be reviewed or approved through the plugin.

## 0.9.2
- An approver who tries to propose a completion is told to ask an operator or the author, not the board.

## 0.9.1
- Review status: the newest status on the iteration decides. Azure DevOps lists every status that was posted, so the old pending one could win over the later succeeded one and keep merges blocked as not_ready.

## 0.9.0
- Review round on the approval feature: the merge is of the approved commit only; a Build policy (not just a status policy) must be approved; approvers are woken; approvers cannot be authors, reviewers or gate agents; one agent cannot hold two verdict functions; approvers mode applies to completing pull requests, while abandon and protected pipeline runs stay with a person; one apply per action; settle retries transient failures.
- Merge approval inside the organisation: `approval.mode` board, approvers or both. Approver agents decide with `ado_pr_approval_post` after the plugin has verified verdicts per function on the exact head commit, a blocking pipeline policy, no active review threads, a staging gate (per repository) and separation of duties; `ado_pr_approval_get` shows the facts. Silent approvers escalate to the board after a deadline.
- New tools `ado_pr_approval_get`, `ado_pr_approval_post`, `ado_pr_gate_post` (21 in total); `ado_pr_complete_apply` may also be proposed by the pull request's author in approver mode.
- New capability `issues.create` (approval tasks). Migration 002.

## 0.8.0
- Security: confirmation cards for gated actions are now human-only, and a card an agent accepted is refused (the host lets any agent with a run resolve a card unless told otherwise).
- With several projects configured, the project is inferred from a repository name that exists in only one; otherwise the error names the candidates.
- The same run repeating the same comment or review is acknowledged once instead of posting twice.

## 0.7.0
- Host: `--root` installer option, legacy `<org>.visualstudio.com` hosts get the brokered credential too, installer test switch.
- Tests run on plain CI: own embedded Postgres devDependencies, installer and wrapper tests, wizard logic moved into testable functions, neutral fixtures.

## 0.6.1
- Review fixes: webhook values shown whichever is newly created, reused-PAT notice, PAT scope list completed, tool calls per run field in Advanced settings, failed config loads count against the run quota, safer `--uninstall`, test that other hosts keep their credential helpers.

## 0.6.0
- Setup panel supports personal access tokens as well as Entra service principals; the tenant can be typed when it cannot be detected.
- Webhook password and header value are shown once when created, so the service hook can actually be configured.
- New setting `limits.maxToolCallsPerRun` (default 60). Issue keys may have 2 to 10 letters or digits.
- A reused secret is reported as such.

## 0.5.0
- Public documentation: setup guide, architecture, honest note on what the git token can do.
- Host install is portable: pins the real git and node it finds, `#!/usr/bin/env node` helper, `PAPERCLIP_ADO_ROOT` override.
- Removed config fields nothing used (`webhook.manageSubscriptions`, `allowlists`) and misleading UI text.
- Internal QA tooling and design notes moved out of the repository.

## 0.4.3
- Git wrapper no longer clears credential helpers for other hosts: GitHub (and anything else) keeps its own login; only dev.azure.com is brokered.

## 0.4.2
- Removed the dev-only spike-git-auth action; git-access-test remains.

## 0.4.1
- Writing the git PATH into the default environment passes the company context Paperclip requires for environment variables.

## 0.4.0
- Works for every agent, like GitHub: tool access is one company-wide profile by default (the plugin still enforces author, reviewer and operator roles), and the git wrapper goes into the default execution environment, so every run of every agent and every project, including ones created later, gets it. Per-role profiles stay available.
- New setting `roles.everyoneIsAuthor`: every agent that is not a reviewer is an author (author token, can push and open pull requests), including agents added later.

## 0.3.0
- Git without SSH keys: a credential broker route (`POST /api/plugins/<key>/api/git/credentials`, agent auth) hands the run's own bot token to a host credential helper, so stock `git clone/fetch/push` works in agent runs. Authors get the author bot, everyone else the reviewer bot. Scope, run liveness, rate limit and audit are enforced by the plugin.
- `host/` holds the root-owned git wrapper, the credential helper and `install-git-access.sh` (one command, sudo, reversible).
- Setup wizard: a Git access step (install command, coverage of selected projects, one click to put the wrapper first on the PATH of Paperclip projects, test, usage counters).
- New capability `api.routes.register`; core table `heartbeat_runs` is read to check that the requesting run is alive.

## 0.2.0
- Guided setup on the settings page: paste the organization URL (tenant detected from Azure DevOps itself), use the azure-devops/* secrets you already created or paste the two service principals once, find projects, suggest agent roles, give agents exactly their tools (tool profiles created and bound for you), turn on chips, check permissions with fix links, prepare webhook secrets. One button runs everything that needs no decision.
- Advanced settings stay available below the wizard.

## 0.1.5
- Connection test checks each bot's Git permissions (contribute to pull requests, bypass, edit policies, push) and warns about missing or excessive rights.

## 0.1.4
- The review status is only published on pull requests linked to a Paperclip issue, so unrelated pull requests in the same repositories get no status.

## 0.1.3
- The Entra client id can be a Paperclip secret (`clientIdRef`).
- A company can save its identities before choosing projects (needed for project discovery).

## 0.1.2 (after independent review)
- Gated completion re-validates every approved attribute on the live pull request (target branch, votes, review status, policies, draft) before applying; phase 2 ignores any argument sent again.
- Protected pipeline runs bind the project into the approval.
- Approved gated actions are applied by the plugin itself; rejected proposals have a 30 minute cool-down and no longer create a card per retry.
- PATs are read from the host once per five minutes; host secret rate limits back off instead of failing calls.
- Repository and project scope are enforced on webhooks, reconcile, links, chips and work items.
- A review no longer loses its status to a pending reset; a first-seen pull request keeps an existing review status.
- Only the assignee or an operator can bind an issue by id; no comments on done issues; webhook routing is cached; short or empty hook secrets authenticate nothing; reconcile budget is exact.
- Tests run every SQL statement through the real host guard.

## 0.1.1
- Issue panel also registers as a `taskDetailView` so it shows in the current Paperclip issue layout.
- Unreadable or private issues no longer fail a sync.

## 0.1.0
- First version: chips for pull requests and work items, webhook inbox and reconciler, link store, 18 agent tools, gated actions with a confirmation ledger, review status, settings page, issue panel and dashboard widget.
