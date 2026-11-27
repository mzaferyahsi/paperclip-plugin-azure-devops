# Staging light gate

Version 0.18.0 ships with the light gate off. The Board authorized this gate in ALRAA-3208 for pull requests from a branch of the same KippiOwl repository into `refs/heads/main` in `alroze/alroze-technologies`. The plugin checks the repository name and pins its Azure DevOps repository ID. Other repositories, targets, projects and forks use their existing approval rules. QA checks the deployed staging build.

## Verdicts and completion

- TechLead must post a qualifying verdict on the current head with `ado_pr_review_post`. The reviewer must be configured for `techlead`. The author and arming agent are excluded, the configured minimum vote applies, and a current negative verdict for a required function blocks completion.
- Security must also post an exact-head verdict if a sensitive glob matches or the plugin cannot establish the complete changed-file list. A rename is checked under both paths. An absent path, incomplete or invalid page, cap hit, failed read or unresolved iteration/head binding requires Security.
- The existing checks for blocking policies, active threads, holds, authorization, issue binding, expiry and the daily cap still apply. The light gate also requires an approved blocking Build policy.
- `ado_pr_approval_get` reports the required functions and the classification. The classification contains stable reasons, matching glob names, the path count and up to ten path samples. Once armed, use `ado_pr_autocomplete_get` to read the request and its last evaluation.
- The author (listed as a proposer) or an operator arms one request on a bound issue they own. Both `ado_pr_autocomplete_arm_apply` and the scoped `ado_pr_complete_apply` use this admission and return `armed`. The scoped route uses the configured auto-complete merge options and creates no approval card. It returns `not_enabled` when auto-complete is disabled. Pending legacy completion actions for this scope cannot send a completion while the light gate applies.
- The worker reads the classification again at settle and in the send guard. `evidence_unavailable` means that the unverified file list required a Security verdict that was missing. The request stays armed and sends nothing. A moved head retires the request. Arm the new head after checking it.

## Automatic review requests

Version 0.18.1 adds `approval.stagingLightGate.autoRequestReviews`. It defaults to `false` and applies only while the light gate is enabled. Enable it for the light review route after configuring the TechLead and Security reviewers. The first eligible observation of a ready pull request, including a draft marked ready or a new head on an open PR, uses the same changed-file policy as the gate to select reviewers.

Automatic requests require one verified producer issue. The issue assignee or an operator can establish this binding when creating the PR through `ado_pr_create`. The issue assignee can also adopt a hand-opened PR through `ado_link_create` with `author: true`. Branch and title matches, ordinary links, and older create links without ownership evidence do not establish a binding.

Each required reviewer receives one request per full head. A new head gets a fresh task and earlier tasks keep their original head and status. The host cannot safely retarget or cancel an earlier task while a verdict may be publishing. A request names both heads and asks for a delta review only when the assigned reviewer last voted approve or approve with suggestions on the latest prior requested head. Otherwise it asks for a full PR diff review and a recheck of every prior finding, including findings on code unchanged by the push. A rejection always calls for the full review because the verdict ledger does not establish prior coverage or capture the findings. Reviewers check the current head before starting and publish with `ado_pr_review_post` before closing their tasks.

A missing verified producer or failed task creation is recorded in the audit log. A verified producer also receives a fallback comment when its request fails. Disable `autoRequestReviews` to stop automatic requests. The staging light gate continues to enforce its verdict and completion checks.

## Configuration

Set `approval.verdictFunctions.techlead` and `approval.verdictFunctions.security` to their reviewer agent IDs. A TechLead reviewer may not also be a merge approver or a Security reviewer. Keep `approval.requiredVerdictFunctions` for existing approval routes, and retain `security` in `platformAdmin.autoComplete.requiredVerdictFunctions` so a rollback can restore the legacy auto-complete rule in one edit.

Under `approval`, the new block is `"stagingLightGate": { "enabled": false, "sensitiveGlobs": [] }`. Enabling requires the fixed project and repository in scope, at least one glob, and a reviewer for each required function. The block rejects unknown keys, accepts up to 50 patterns of 1–200 characters, and uses repository-relative, case-insensitive patterns. `*` and `?` stay inside a path segment. `**` spans segments and `**/` can also match zero directories. The changes reader requests the full diff against the common commit and requires fewer than 1500 entries, with at most 30 pages.

### Proposed KippiOwl starter globs

Verified against the repository tree at `39be36757067a298d7d11bba03b57b223a23ea86`. Review the list against current `main` before activation. Directory rows with an exact path also cover folder-only entries.

| Patterns | Examples at the inspected head |
| --- | --- |
| `apps/api/src/auth`, `apps/api/src/auth/**`, `apps/web/src/sign-in*`, `apps/api/src/defect-auth*` | `session-pg.ts`, `callback.ts`, `csrf.ts`, `step-up.ts`, `sign-in.ts`, `defect-auth.ts` |
| `apps/api/src/app.ts`, `apps/api/src/households`, `apps/api/src/households/**`, `apps/api/src/privacy`, `apps/api/src/privacy/**` | HTTP route composition, `households-pg.ts`, `invitations.ts`, `export-pg.ts`, `erasure-pg.ts` |
| `apps/api/src/accounts*`, `apps/api/src/http/accounts-http.ts`, `apps/api/src/http/ledger-http.ts`, `packages/ledger/src/cross-tenant*`, `packages/ledger/src/grant-context.ts`, `packages/ledger/src/ownership.ts`, `packages/ledger/src/shares.ts` | Account and ledger entry points, tenant checks, grant context, ownership and sharing |
| `apps/api/src/v1`, `apps/api/src/v1/**`, `apps/api/src/statements/keys*`, `apps/api/src/http/service-keys-pages*`, `apps/web/src/service-keys*` | `gate.ts`, `keys.ts`, `mcp.ts`, statement keys, service key pages and browser actions |
| `apps/api/src/crypto`, `apps/api/src/crypto/**`, `apps/api/src/config*`, `apps/api/src/ai/omniroute.ts`, `.gitleaks.toml`, `.azure/deploy-steps.yml` | `dek-pg.ts`, `kek.ts`, runtime config, OmniRoute configuration, secret scanning and deploy steps |
| `packages/ledger/migrations`, `packages/ledger/migrations/**`, `packages/ledger/src/migrate*`, `apps/api/src/migrate-main.ts` | `0009_sessions.sql`, `0024_account_grants.sql`, `0060_service_keys_v1.sql`, migration runner and API entry point |

## Activation and readback

1. After the reviewed release is installed, the authorized configuration owner sets the verdict roles, includes the fixed scope, and saves the approved patterns. Read back the saved configuration and validate the two switches and the roles. Enable `approval.stagingLightGate.enabled` only with the reviewed `platformAdmin.autoComplete.enabled` configuration. Where the company uses per-role tool profiles, reapply the profiles from settings to expose the cardless completion tool to authors.
2. On an authorized ordinary PR, read `ado_pr_get` for the repository, target, full head and policies. Read `ado_pr_approval_get` for `ordinary` and the TechLead requirement. On an authorized sensitive PR, verify `sensitive`, the matching glob, both required functions and the absence of readiness without Security.
3. For the first authorized completion, record the arm receipt and its full head. Check `ado_pr_autocomplete_get` for the evaluation and outcome. Independently read the PR's target and merge commit, and confirm there was no new merge approval card. QA checks the exact deployed staging build through its existing route.

## Target binding and rollback

The Pull Requests Update completion has no `targetRefName` precondition and no readable Azure DevOps setting makes the target immutable. The shared send guard re-reads the repository, target and head immediately before sending the completion with `lastMergeSourceCommit` pinned and `bypassPolicy: false`. The residual interval is the Board-accepted one (`BOARD_ACCEPTED_INTERVAL`). A completion that lands on a different target in that interval is reported as `completed_wrong_target`. Withdrawing the target basis stops both routes.

Set `approval.stagingLightGate.enabled` to `false` to restore the legacy rule on the next observation. If the legacy auto-complete list was changed, restore its required `security` entry in the same save. Check the retained legacy settings and use `ado_pr_approval_get` to confirm the legacy list. Turn off `platformAdmin.autoComplete.enabled` as well if the intended rollback is to stop all scoped sends. Reinstalling the previous exact reviewed version through the existing release route is the second rollback.
