// Persistence of standing policy revisions, matches, the configuration generation and the two reservations (ALRAA-3117). Revisions and matches are
// insert-only: no method updates or deletes them. The generation, the daily slots and the pipeline leases are operational state: the generation moves when the
// configuration is observed to change, a daily slot is claimed once and kept, and a pipeline lease moves through its states and is released on a definitive outcome.
import type { Host } from '../host.ts';
import { NS } from '../namespace.ts';
import type { Revision, RevisionState, StandingScope } from './model.ts';

type Db = Host['db'];
interface RevisionDbRow { policy_id: string; revision: number; config_hash: string; state: RevisionState; scope: StandingScope; grant_ref: string; interaction_id: string | null; approved_by_user_id: string | null; approved_at: Date | string | null; not_before: Date | string; expires_at: Date | string; created_at: Date | string; config_generation: number | null }

const iso = (v: Date | string | null): string | null => (v == null ? null : new Date(v).toISOString());
export const revisionOf = (r: RevisionDbRow): Revision => ({
  policyId: r.policy_id, revision: Number(r.revision), configHash: r.config_hash, state: r.state, scope: r.scope, grantRef: r.grant_ref,
  interactionId: r.interaction_id, approvedByUserId: r.approved_by_user_id, approvedAt: iso(r.approved_at), notBefore: iso(r.not_before)!, expiresAt: iso(r.expires_at)!, createdAt: iso(r.created_at)!,
  configGeneration: r.config_generation == null ? null : Number(r.config_generation),
});

export interface NewRevision { policyId: string; configHash: string; state: RevisionState; scope: StandingScope; grantRef: string; interactionId: string | null; approvedByUserId: string | null; approvedAt: string | null; notBefore: string; expiresAt: string; configGeneration: number; revokedBy?: string | null; revokedReason?: string | null }

/** One row per refusal, approval (written before dispatch), or effect. `uncertain` with `queue_started` is written before the queue call. */
export interface MatchRow { companyId: string; policyId: string; revision: number | null; configHash: string | null; initiatorAgentId: string; issueId: string | null; actionId: string | null; pipelineId: number; adoRunId: number | null; buildId: number | null; scope: StandingScope | null; expiresAt: string | null; outcome: 'refused' | 'approved' | 'applied' | 'failed' | 'uncertain'; refusalCode: string | null; at: string }

/** The queue_started evidence and the dispatch check for one action, at the moment of dispatch. */
export interface DispatchRow { companyId: string; policyId: string; revision: number; configHash: string; configGeneration: number; day: string; initiatorAgentId: string; issueId: string | null; actionId: string; pipelineId: number; buildId: number | null; scope: StandingScope; expiresAt: string; nowIso: string }

/**
 * The authority of one approved action, as one SQL clause (ALRAA-3117 iteration 4). It holds only when all of these hold at the moment the clause is evaluated:
 * - the configuration generation row is at the generation the action was approved under. It is locked for share: a generation change (an UPDATE of this row)
 *   either waits for the statement that holds the lock to commit, or is seen by it. So a dispatch record and a revocation are ordered by this one row.
 * - the revision is this one, active, in that generation and configuration hash, and it is the newest of its policy;
 * - the window holds on the host clock (`now`) and on the database clock (clock_timestamp, read when the clause runs, not when the caller sampled `now`);
 * - the UTC day of the slot is the day on the host clock and on the database clock. A slot whose day has ended is refused even if the caller sampled earlier.
 */
function authorityOf(p: { company: string; policy: string; revision: string; hash: string; now: string; generation: string; day: string }): string {
  return `EXISTS (SELECT 1 FROM ${NS}.standing_policy_generation g WHERE g.company_id=${p.company} AND g.generation=${p.generation} FOR SHARE)
    AND EXISTS (SELECT 1 FROM ${NS}.standing_policy_revision r WHERE r.company_id=${p.company} AND r.policy_id=${p.policy} AND r.revision=${p.revision} AND r.state='active'
                  AND r.config_hash=${p.hash} AND r.config_generation=${p.generation}
                  AND r.not_before <= ${p.now} AND r.not_before <= clock_timestamp() AND r.expires_at > ${p.now} AND r.expires_at > clock_timestamp())
    AND NOT EXISTS (SELECT 1 FROM ${NS}.standing_policy_revision n WHERE n.company_id=${p.company} AND n.policy_id=${p.policy} AND n.revision > ${p.revision})
    AND to_char(${p.now} AT TIME ZONE 'UTC', 'YYYY-MM-DD') = ${p.day}
    AND to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD') = ${p.day}`;
}

export class StandingStore {
  private readonly db: Db;
  constructor(db: Db) { this.db = db; }

  /** The newest revision of a policy, whatever its state. Only the newest one decides. */
  async latest(companyId: string, policyId: string): Promise<Revision | null> {
    const r = (await this.db.query<RevisionDbRow>(`SELECT policy_id,revision,config_hash,state,scope,grant_ref,interaction_id,approved_by_user_id,approved_at,not_before,expires_at,created_at,config_generation FROM ${NS}.standing_policy_revision WHERE company_id=$1 AND policy_id=$2 ORDER BY revision DESC LIMIT 1`, [companyId, policyId]))[0];
    return r ? revisionOf(r) : null;
  }

  /** The newest revision of every policy of the company whose newest revision is still open (active or pending). */
  async openRevisions(companyId: string): Promise<Revision[]> {
    const rows = await this.db.query<RevisionDbRow>(`SELECT DISTINCT ON (policy_id) policy_id,revision,config_hash,state,scope,grant_ref,interaction_id,approved_by_user_id,approved_at,not_before,expires_at,created_at,config_generation FROM ${NS}.standing_policy_revision WHERE company_id=$1 ORDER BY policy_id, revision DESC`, [companyId]);
    return rows.map(revisionOf).filter((r) => r.state === 'active' || r.state === 'pending');
  }

  /** Append the next revision. The primary key (company, policy, revision) makes a racing second writer fail instead of overwriting. */
  async append(companyId: string, prev: Revision | null, n: NewRevision, nowIso: string): Promise<Revision> {
    const revision = (prev?.revision ?? 0) + 1;
    await this.db.execute(
      `INSERT INTO ${NS}.standing_policy_revision (company_id,policy_id,revision,config_hash,state,scope,grant_ref,interaction_id,approved_by_user_id,approved_at,not_before,expires_at,revoked_by,revoked_reason,created_at,config_generation) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8::uuid,$9,$10::timestamptz,$11::timestamptz,$12::timestamptz,$13,$14,$15::timestamptz,$16)`,
      [companyId, n.policyId, revision, n.configHash, n.state, JSON.stringify(n.scope), n.grantRef, n.interactionId, n.approvedByUserId, n.approvedAt, n.notBefore, n.expiresAt, n.revokedBy ?? null, n.revokedReason ?? null, nowIso, n.configGeneration]);
    return { policyId: n.policyId, revision, configHash: n.configHash, state: n.state, scope: n.scope, grantRef: n.grantRef, interactionId: n.interactionId, approvedByUserId: n.approvedByUserId, approvedAt: n.approvedAt, notBefore: n.notBefore, expiresAt: n.expiresAt, createdAt: nowIso, configGeneration: n.configGeneration };
  }

  /**
   * The configuration generation (ALRAA-3117 round 2). `fingerprint` names the switch, the policy and the scope hash as observed now. A different fingerprint
   * than the stored one starts the next generation, in one conditional update: two observers cannot both advance it from the same value. Returns the current generation.
   */
  async observeGeneration(companyId: string, fingerprint: string, nowIso: string): Promise<number> {
    await this.db.execute(`INSERT INTO ${NS}.standing_policy_generation (company_id,generation,fingerprint,changed_at) VALUES ($1,1,$2,$3::timestamptz) ON CONFLICT (company_id) DO NOTHING`, [companyId, fingerprint, nowIso]);
    for (let attempt = 0; attempt < 3; attempt++) {
      const cur = (await this.db.query<{ generation: number; fingerprint: string }>(`SELECT generation,fingerprint FROM ${NS}.standing_policy_generation WHERE company_id=$1`, [companyId]))[0];
      if (!cur) continue;
      if (cur.fingerprint === fingerprint) return Number(cur.generation);
      const r = await this.db.execute(`UPDATE ${NS}.standing_policy_generation SET generation=generation+1, fingerprint=$3, changed_at=$4::timestamptz WHERE company_id=$1 AND generation=$2`, [companyId, cur.generation, fingerprint, nowIso]);
      if (r.rowCount === 1) return Number(cur.generation) + 1;
    }
    throw new Error('standing policy configuration generation did not settle');
  }

  /** The current generation, without observing anything. Null before the first observation. */
  async generation(companyId: string): Promise<number | null> {
    const r = (await this.db.query<{ generation: number }>(`SELECT generation FROM ${NS}.standing_policy_generation WHERE company_id=$1`, [companyId]))[0];
    return r ? Number(r.generation) : null;
  }

  async recordMatch(m: MatchRow): Promise<void> {
    await this.db.execute(
      `INSERT INTO ${NS}.standing_policy_match (id,company_id,policy_id,revision,config_hash,initiating_agent_id,issue_id,action_id,pipeline_id,ado_run_id,build_id,scope_snapshot,expires_at,outcome,refusal_code,at) VALUES (gen_random_uuid(),$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12::timestamptz,$13,$14,$15::timestamptz)`,
      [m.companyId, m.policyId, m.revision, m.configHash, m.initiatorAgentId, m.issueId, m.actionId, m.pipelineId, m.adoRunId, m.buildId, m.scope ? JSON.stringify(m.scope) : null, m.expiresAt, m.outcome, m.refusalCode, m.at]);
  }

  /**
   * The dispatch boundary (ALRAA-3117 iterations 3 and 4). One statement writes the queue_started evidence only while the authority holds when it runs (see
   * `authorityOf`). A change that lands first makes the insert write nothing, and the caller queues nothing. The queue call follows this statement, and it
   * checks the authority again just before the request leaves (`authorityHolds`).
   */
  async recordDispatch(d: DispatchRow): Promise<boolean> {
    const auth = authorityOf({ company: '$1::uuid', policy: '$2::text', revision: '$3::integer', hash: '$4::text', now: '$12::timestamptz', generation: '$13::integer', day: '$14::text' });
    const r = await this.db.execute(
      `INSERT INTO ${NS}.standing_policy_match (id,company_id,policy_id,revision,config_hash,initiating_agent_id,issue_id,action_id,pipeline_id,ado_run_id,build_id,scope_snapshot,expires_at,outcome,refusal_code,at)
       SELECT gen_random_uuid(),$1::uuid,$2::text,$3::integer,$4::text,$5::uuid,$6::uuid,$7::uuid,$8::integer,NULL,$9::bigint,$10::jsonb,$11::timestamptz,'uncertain','queue_started',$12::timestamptz
       WHERE ${auth}`,
      [d.companyId, d.policyId, d.revision, d.configHash, d.initiatorAgentId, d.issueId, d.actionId, d.pipelineId, d.buildId, JSON.stringify(d.scope), d.expiresAt, d.nowIso, d.configGeneration, d.day]);
    return r.rowCount === 1;
  }

  /**
   * The same authority, read-only, just before the request leaves (ALRAA-3117 iteration 4). It writes nothing. Its answer is the last check: the request preparation
   * (credentials) can wait after the dispatch record, and the window and the UTC day are judged again at this moment.
   */
  async authorityHolds(d: DispatchRow, nowIso: string): Promise<boolean> {
    const auth = authorityOf({ company: '$1::uuid', policy: '$2::text', revision: '$3::integer', hash: '$4::text', now: '$5::timestamptz', generation: '$6::integer', day: '$7::text' });
    const rows = await this.db.query(`SELECT 1 AS ok WHERE ${auth}`, [d.companyId, d.policyId, d.revision, d.configHash, nowIso, d.configGeneration, d.day]);
    return rows.length === 1;
  }

  /** Whether an approval row exists for this action: the evidence that must be durable before the action can be dispatched. */
  async hasApproval(companyId: string, actionId: string): Promise<boolean> {
    const rows = await this.db.query(`SELECT 1 FROM ${NS}.standing_policy_match WHERE company_id=$1 AND action_id=$2 AND outcome='approved' LIMIT 1`, [companyId, actionId]);
    return rows.length === 1;
  }

  /** The Azure DevOps run recorded as applied for this action, or null. Read by a replay, which never queues again. */
  async appliedRun(companyId: string, actionId: string): Promise<{ runId: number | null } | null> {
    const rows = await this.db.query<{ ado_run_id: number | null }>(`SELECT ado_run_id FROM ${NS}.standing_policy_match WHERE company_id=$1 AND action_id=$2 AND outcome='applied' ORDER BY seq DESC LIMIT 1`, [companyId, actionId]);
    const r = rows[0];
    return r ? { runId: r.ado_run_id == null ? null : Number(r.ado_run_id) } : null;
  }

  /** Whether the required effect audit (`standing:applied`) of this action is recorded. A read; a replay reports a missing one and writes nothing. */
  async effectAuditRecorded(companyId: string, actionId: string): Promise<boolean> {
    const rows = await this.db.query(`SELECT 1 FROM ${NS}.audit WHERE company_id=$1 AND outcome='standing:applied' AND detail->>'actionId'=$2 LIMIT 1`, [companyId, actionId]);
    return rows.length === 1;
  }

  /**
   * Daily cap. Claims the first free slot (1..max) of a UTC day with one INSERT: two concurrent claims cannot take the same slot, so the cap holds under
   * concurrency. Slots are kept, never released: a run that was approved and then refused still used its slot.
   */
  async claimSlot(companyId: string, policyId: string, day: string, max: number, actionId: string, nowIso: string): Promise<number | null> {
    for (let slot = 1; slot <= max; slot++) {
      const r = await this.db.execute(
        `INSERT INTO ${NS}.standing_policy_slot (company_id,policy_id,day,slot,action_id,claimed_at) VALUES ($1,$2,$3::date,$4,$5,$6::timestamptz) ON CONFLICT DO NOTHING`,
        [companyId, policyId, day, slot, actionId, nowIso]);
      if (r.rowCount === 1) return slot;
    }
    return null;
  }

  /**
   * One open standing run per pipeline, claimed at proposal. The insert (or the takeover of a stale 'approved' lease) is one statement, so two concurrent
   * proposals cannot both hold the pipeline. A lease in another state, or a fresh 'approved' one, refuses.
   */
  async claimLease(companyId: string, pipelineId: number, actionId: string, nowIso: string, staleBeforeIso: string): Promise<boolean> {
    const r = await this.db.execute(
      `INSERT INTO ${NS}.standing_policy_lease (company_id,pipeline_id,action_id,state,claimed_at) VALUES ($1,$2,$3,'approved',$4::timestamptz)
         ON CONFLICT (company_id,pipeline_id) DO UPDATE SET action_id=EXCLUDED.action_id, state='approved', claimed_at=EXCLUDED.claimed_at
         WHERE ${NS}.standing_policy_lease.state='approved' AND ${NS}.standing_policy_lease.claimed_at < $5::timestamptz`,
      [companyId, pipelineId, actionId, nowIso, staleBeforeIso]);
    return r.rowCount === 1;
  }

  /** Move the lease of this action from one state to another. False when it does not hold the lease in that state. */
  async markLease(companyId: string, pipelineId: number, actionId: string, from: 'approved' | 'applying', to: 'applying' | 'uncertain'): Promise<boolean> {
    const r = await this.db.execute(`UPDATE ${NS}.standing_policy_lease SET state=$5 WHERE company_id=$1 AND pipeline_id=$2 AND action_id=$3 AND state=$4`, [companyId, pipelineId, actionId, from, to]);
    return r.rowCount === 1;
  }

  /** Release the lease, only when this action holds it. */
  async releaseLease(companyId: string, pipelineId: number, actionId: string): Promise<void> {
    await this.db.execute(`DELETE FROM ${NS}.standing_policy_lease WHERE company_id=$1 AND pipeline_id=$2 AND action_id=$3`, [companyId, pipelineId, actionId]);
  }

  async recentMatches(companyId: string, policyId: string, limit: number): Promise<Array<{ at: string; pipelineId: number; revision: number | null; outcome: string; refusalCode: string | null; adoRunId: number | null; buildId: number | null }>> {
    const rows = await this.db.query<{ at: Date | string; pipeline_id: number; revision: number | null; outcome: string; refusal_code: string | null; ado_run_id: number | null; build_id: number | null }>(
      `SELECT at,pipeline_id,revision,outcome,refusal_code,ado_run_id,build_id FROM ${NS}.standing_policy_match WHERE company_id=$1 AND policy_id=$2 ORDER BY seq DESC LIMIT $3`, [companyId, policyId, limit]);
    return rows.map((r) => ({ at: iso(r.at)!, pipelineId: Number(r.pipeline_id), revision: r.revision == null ? null : Number(r.revision), outcome: r.outcome, refusalCode: r.refusal_code, adoRunId: r.ado_run_id == null ? null : Number(r.ado_run_id), buildId: r.build_id == null ? null : Number(r.build_id) }));
  }
}
