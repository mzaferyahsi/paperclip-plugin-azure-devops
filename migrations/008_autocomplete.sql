-- Scoped, head-bound auto-complete for KippiOwl pull requests into main (ALRAA-3157, design ALRAA-3153). Additive and idempotent: no drops, no change to
-- existing tables. One row per armed completion. The row is the record: it changes only through conditional statements. armed -> applying claims the
-- call and its daily slot in one statement; applying gets dispatched_at before the call and accepted_at on a definite success; armed -> cancelled is the
-- hold. A completion that is applying or uncertain blocks a second arm on the same pull request.

CREATE TABLE IF NOT EXISTS plugin_azure_devops_4c61b1230e.autocomplete_request (
  id uuid PRIMARY KEY,
  company_id uuid NOT NULL,
  org text NOT NULL CHECK (length(org) BETWEEN 1 AND 100),
  project_id text NOT NULL CHECK (length(project_id) BETWEEN 1 AND 100),
  repo_id text NOT NULL CHECK (length(repo_id) BETWEEN 1 AND 100),
  repo_name text NOT NULL CHECK (length(repo_name) BETWEEN 1 AND 200),
  pr_id integer NOT NULL CHECK (pr_id > 0),
  head_commit text NOT NULL CHECK (head_commit ~ '^[0-9a-f]{40}$'),
  target_ref text NOT NULL CHECK (length(target_ref) BETWEEN 1 AND 200),
  armed_by_agent_id uuid NOT NULL,
  issue_id uuid,
  state text NOT NULL CHECK (state IN ('armed', 'applying', 'applied', 'failed', 'uncertain', 'retired', 'cancelled', 'completed_unattributed')),
  reason_code text CHECK (reason_code IS NULL OR length(reason_code) <= 120),
  evaluation jsonb,
  merge_commit text CHECK (merge_commit IS NULL OR merge_commit ~ '^[0-9a-f]{40}$'),
  armed_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  claimed_at timestamptz,
  claim_day text CHECK (claim_day IS NULL OR claim_day ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  dispatched_at timestamptz,
  accepted_at timestamptz,
  accepted_kind text CHECK (accepted_kind IS NULL OR accepted_kind IN ('immediate', 'queued')),
  settled_at timestamptz,
  updated_at timestamptz NOT NULL,
  CHECK (expires_at > armed_at),
  CHECK (state <> 'applied' OR (merge_commit IS NOT NULL AND claimed_at IS NOT NULL)),
  CHECK (state <> 'completed_unattributed' OR merge_commit IS NOT NULL),
  CHECK (accepted_at IS NULL OR dispatched_at IS NOT NULL),
  CHECK ((accepted_at IS NULL) = (accepted_kind IS NULL)),
  CHECK (state NOT IN ('applying', 'applied', 'uncertain', 'failed', 'completed_unattributed') OR claimed_at IS NOT NULL)
);

-- One open request per company, repository and pull request. Open means: armed, being applied, or uncertain (never retried; a readback or an operator
-- reconciles it).
CREATE UNIQUE INDEX IF NOT EXISTS autocomplete_request_one_open
  ON plugin_azure_devops_4c61b1230e.autocomplete_request (company_id, repo_name, pr_id)
  WHERE state IN ('armed', 'applying', 'uncertain');

-- The daily cap: one counter per company and UTC day. The claim increments it in the same statement that moves the request to applying, and only when
-- the counter is below the cap; concurrent claims serialize on this row, so the cap cannot be exceeded.
CREATE TABLE IF NOT EXISTS plugin_azure_devops_4c61b1230e.autocomplete_day_cap (
  company_id uuid NOT NULL,
  day text NOT NULL CHECK (day ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  claimed integer NOT NULL CHECK (claimed >= 0),
  PRIMARY KEY (company_id, day)
);
