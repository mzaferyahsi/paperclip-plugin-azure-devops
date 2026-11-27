-- Standing approval policy for KippiOwl staging (ALRAA-3117 design). Additive and idempotent. No triggers and no functions:
-- revisions are immutable because the store only ever INSERTs them (a change, a revocation or an activation is a new row).
-- The reservation tables are operational state, not evidence: a daily slot is claimed once and never released; a pipeline lease is released on a durable
-- outcome (applied, refused, or definitively refused by Azure DevOps). An uncertain queue call keeps the lease, so the pipeline stays blocked until ADO is checked.

CREATE TABLE IF NOT EXISTS plugin_azure_devops_4c61b1230e.standing_policy_revision (
  company_id uuid NOT NULL,
  policy_id text NOT NULL CHECK (policy_id ~ '^[a-z0-9][a-z0-9-]{2,63}$'),
  revision integer NOT NULL CHECK (revision >= 1),
  config_hash text NOT NULL CHECK (config_hash ~ '^[0-9a-f]{64}$'),
  state text NOT NULL CHECK (state IN ('pending', 'active', 'rejected', 'revoked')),
  scope jsonb NOT NULL,
  grant_ref text NOT NULL CHECK (length(grant_ref) BETWEEN 1 AND 200),
  interaction_id uuid,
  approved_by_user_id text,
  approved_at timestamptz,
  not_before timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_by text,
  revoked_reason text CHECK (revoked_reason IS NULL OR length(revoked_reason) <= 300),
  created_at timestamptz NOT NULL,
  config_generation integer CHECK (config_generation IS NULL OR config_generation >= 1),
  PRIMARY KEY (company_id, policy_id, revision),
  CHECK (expires_at > not_before),
  CHECK (state <> 'active' OR config_generation IS NOT NULL),
  CHECK (expires_at - not_before <= interval '35 days'),
  CHECK (state <> 'pending' OR interaction_id IS NOT NULL),
  CHECK (state <> 'active' OR (interaction_id IS NOT NULL AND approved_by_user_id IS NOT NULL AND approved_at IS NOT NULL))
);

-- One row per refusal, approval (before dispatch) or effect. 'uncertain': the queue call may have reached Azure DevOps.
CREATE TABLE IF NOT EXISTS plugin_azure_devops_4c61b1230e.standing_policy_match (
  id uuid PRIMARY KEY,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  company_id uuid NOT NULL,
  policy_id text NOT NULL,
  revision integer,
  config_hash text,
  initiating_agent_id uuid NOT NULL,
  issue_id uuid,
  action_id uuid,
  pipeline_id integer NOT NULL,
  ado_run_id bigint,
  build_id bigint,
  scope_snapshot jsonb,
  expires_at timestamptz,
  outcome text NOT NULL CHECK (outcome IN ('refused', 'approved', 'applied', 'failed', 'uncertain')),
  refusal_code text,
  at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS standing_policy_match_policy_at ON plugin_azure_devops_4c61b1230e.standing_policy_match (company_id, policy_id, at);

-- The configuration generation of a company (ALRAA-3117 round 2). It moves when the observed switch, policy or scope changes; every revision written under an
-- earlier generation is retired, so a revoked configuration cannot return by being restored. One row per company, updated by one conditional statement.
CREATE TABLE IF NOT EXISTS plugin_azure_devops_4c61b1230e.standing_policy_generation (
  company_id uuid PRIMARY KEY,
  generation integer NOT NULL CHECK (generation >= 1),
  fingerprint text NOT NULL CHECK (length(fingerprint) BETWEEN 3 AND 400),
  changed_at timestamptz NOT NULL
);

-- Daily cap: slot n of a UTC day is claimed by one INSERT. The primary key makes the claim atomic; a day has at most maxRunsPerDay slots.
CREATE TABLE IF NOT EXISTS plugin_azure_devops_4c61b1230e.standing_policy_slot (
  company_id uuid NOT NULL,
  policy_id text NOT NULL,
  day date NOT NULL,
  slot integer NOT NULL CHECK (slot >= 1),
  action_id uuid NOT NULL UNIQUE,
  claimed_at timestamptz NOT NULL,
  PRIMARY KEY (company_id, policy_id, day, slot)
);

-- One open standing run per pipeline. Claimed at proposal (state 'approved'); 'applying' once the worker starts; 'uncertain' when a queue call may have
-- reached Azure DevOps. Only an 'approved' lease older than the action lifetime can be taken over: a lease that may have queued a run is never taken over.
CREATE TABLE IF NOT EXISTS plugin_azure_devops_4c61b1230e.standing_policy_lease (
  company_id uuid NOT NULL,
  pipeline_id integer NOT NULL CHECK (pipeline_id > 0),
  action_id uuid NOT NULL,
  state text NOT NULL CHECK (state IN ('approved', 'applying', 'uncertain')),
  claimed_at timestamptz NOT NULL,
  PRIMARY KEY (company_id, pipeline_id)
);

ALTER TABLE plugin_azure_devops_4c61b1230e.action
  ADD COLUMN IF NOT EXISTS approved_by_policy_id text,
  ADD COLUMN IF NOT EXISTS approved_by_policy_revision integer;
