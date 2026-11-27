-- ALRAA-3167 review 4: the notifier's effect rows carry the owner, the outcome and the confirmed issue id, so replay
-- reconciles by the persisted id (a child's mutable title or assignee can no longer defeat it) and a stale contender
-- can only release the claim it itself read (CAS on the row's timestamp).
ALTER TABLE plugin_azure_devops_4c61b1230e.effect
  ADD COLUMN IF NOT EXISTS owner text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS outcome text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS issue_id text;
