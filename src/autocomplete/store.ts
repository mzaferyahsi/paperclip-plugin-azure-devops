// Ledger for scoped auto-complete (ALRAA-3157). Every transition is one conditional statement, so exactly one caller wins a race: the claim (armed ->
// applying, taking its daily slot in the same statement), the dispatch mark (applying, not yet sent), the hold (armed -> cancelled) and the releases.
import type { Host } from '../host.ts';
import { NS } from '../namespace.ts';
import { pgTextArray } from '../pg-array.ts';
import type { AutoCompleteState } from './model.ts';

export interface RequestRow {
  id: string; company_id: string; org: string; project_id: string; repo_id: string; repo_name: string; pr_id: number; head_commit: string; target_ref: string;
  armed_by_agent_id: string; issue_id: string | null; state: AutoCompleteState; reason_code: string | null; evaluation: Record<string, unknown> | null;
  merge_commit: string | null; armed_at: Date | string; expires_at: Date | string; claimed_at: Date | string | null; claim_day: string | null;
  dispatched_at: Date | string | null; accepted_at: Date | string | null; accepted_kind: 'immediate' | 'queued' | null; settled_at: Date | string | null; updated_at: Date | string;
}
const COLS = 'id,company_id,org,project_id,repo_id,repo_name,pr_id,head_commit,target_ref,armed_by_agent_id,issue_id,state,reason_code,evaluation,merge_commit,armed_at,expires_at,claimed_at,claim_day,dispatched_at,accepted_at,accepted_kind,settled_at,updated_at';
const isUniqueViolation = (e: unknown): boolean => (e as { code?: string })?.code === '23505' || /duplicate key/i.test(String((e as Error)?.message ?? ''));
const OPEN = `('armed','applying','uncertain')`;

export class AutoCompleteStore {
  private readonly db: Host['db'];
  constructor(db: Host['db']) { this.db = db; }

  /** One open request per pull request, enforced by the partial unique index. 'already_armed' when one is open. */
  async insertArmed(r: { id: string; companyId: string; org: string; projectId: string; repoId: string; repoName: string; prId: number; head: string; targetRef: string; armedBy: string; issueId: string | null; armedAt: string; expiresAt: string }): Promise<'inserted' | 'already_armed'> {
    try {
      await this.db.execute(
        `INSERT INTO ${NS}.autocomplete_request (id,company_id,org,project_id,repo_id,repo_name,pr_id,head_commit,target_ref,armed_by_agent_id,issue_id,state,armed_at,expires_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'armed',$12,$13,$12)`,
        [r.id, r.companyId, r.org, r.projectId, r.repoId, r.repoName, r.prId, r.head, r.targetRef, r.armedBy, r.issueId, r.armedAt, r.expiresAt]);
      return 'inserted';
    } catch (e) {
      if (isUniqueViolation(e)) return 'already_armed';
      throw e;
    }
  }

  async byId(companyId: string, id: string): Promise<RequestRow | null> {
    return (await this.db.query<RequestRow>(`SELECT ${COLS} FROM ${NS}.autocomplete_request WHERE company_id=$1 AND id=$2`, [companyId, id]))[0] ?? null;
  }

  /** The open request of one pull request in this repository, if any. */
  async openFor(companyId: string, repoName: string, prId: number): Promise<RequestRow | null> {
    return (await this.db.query<RequestRow>(`SELECT ${COLS} FROM ${NS}.autocomplete_request WHERE company_id=$1 AND repo_name=$2 AND pr_id=$3 AND state IN ${OPEN}`, [companyId, repoName, prId]))[0] ?? null;
  }

  /** The newest request of one pull request, in any state: what get reports. */
  async latestFor(companyId: string, repoName: string, prId: number): Promise<RequestRow | null> {
    return (await this.db.query<RequestRow>(`SELECT ${COLS} FROM ${NS}.autocomplete_request WHERE company_id=$1 AND repo_name=$2 AND pr_id=$3 ORDER BY armed_at DESC, id LIMIT 1`, [companyId, repoName, prId]))[0] ?? null;
  }

  /** Open requests of a company, oldest first. Optionally one pull request (the webhook path). */
  async listOpen(companyId: string, prId?: number): Promise<RequestRow[]> {
    return prId === undefined
      ? this.db.query<RequestRow>(`SELECT ${COLS} FROM ${NS}.autocomplete_request WHERE company_id=$1 AND state IN ${OPEN} ORDER BY armed_at, id LIMIT 200`, [companyId])
      : this.db.query<RequestRow>(`SELECT ${COLS} FROM ${NS}.autocomplete_request WHERE company_id=$1 AND pr_id=$2 AND state IN ${OPEN} ORDER BY armed_at, id LIMIT 50`, [companyId, prId]);
  }

  /** Slots taken on one UTC day (a 'YYYY-MM-DD' string). */
  async claimedOn(companyId: string, day: string): Promise<number> {
    const r = await this.db.query<{ claimed: number | string }>(`SELECT claimed FROM ${NS}.autocomplete_day_cap WHERE company_id=$1 AND day=$2`, [companyId, day]);
    return Number(r[0]?.claimed ?? 0);
  }

  /**
   * The claim, as two statements that are each atomic (the plugin runtime allows one statement per call and no transaction). First a daily slot is
   * reserved on the day's counter, and only while the counter is below the cap: concurrent reservations serialize on that counter row, so the number of
   * slots taken never exceeds the cap. Then the request moves to applying, only while it is armed. A request that loses that step gives its slot back. A
   * crash between the two steps leaks one slot, which fails closed. Returns false (the request unchanged) when the day is full or the request is no longer armed.
   */
  async claim(companyId: string, id: string, nowIso: string, cap: { day: string; max: number }): Promise<boolean> {
    const reserved = await this.db.execute(
      `INSERT INTO ${NS}.autocomplete_day_cap (company_id, day, claimed) SELECT $1::uuid, $2::text, 1 WHERE $3::int > 0
       ON CONFLICT (company_id, day) DO UPDATE SET claimed = ${NS}.autocomplete_day_cap.claimed + 1 WHERE ${NS}.autocomplete_day_cap.claimed < $3::int`,
      [companyId, cap.day, cap.max]);
    if (reserved.rowCount !== 1) return false;
    const moved = await this.db.execute(
      `UPDATE ${NS}.autocomplete_request SET state='applying', claimed_at=$3::timestamptz, claim_day=$4::text, updated_at=$3::timestamptz WHERE company_id=$1 AND id=$2 AND state='armed'`,
      [companyId, id, nowIso, cap.day]);
    if (moved.rowCount === 1) return true;
    await this.giveBackSlot(companyId, cap.day);
    return false;
  }

  /** One slot back on a day's counter (never below zero). */
  private async giveBackSlot(companyId: string, day: string): Promise<void> {
    await this.db.execute(`UPDATE ${NS}.autocomplete_day_cap SET claimed = claimed - 1 WHERE company_id=$1 AND day=$2 AND claimed > 0`, [companyId, day]);
  }

  /** The hold: armed -> cancelled. Returns false when the request is no longer armed (too late: it is being applied, or already settled). */
  async cancelArmed(companyId: string, id: string, nowIso: string, reason: string): Promise<boolean> {
    const r = await this.db.execute(`UPDATE ${NS}.autocomplete_request SET state='cancelled', reason_code=$3, settled_at=$4::timestamptz, updated_at=$4::timestamptz WHERE company_id=$1 AND id=$2 AND state='armed'`, [companyId, id, reason.slice(0, 120), nowIso]);
    return r.rowCount === 1;
  }

  /** Record the last evaluation of a request in one of `from` (no state change). */
  async setEvaluation(companyId: string, id: string, nowIso: string, code: string | null, evaluation: Record<string, unknown>, from: AutoCompleteState[]): Promise<void> {
    await this.db.execute(`UPDATE ${NS}.autocomplete_request SET reason_code=$3, evaluation=$4::jsonb, updated_at=$5::timestamptz WHERE company_id=$1 AND id=$2 AND state = ANY($6::text[])`,
      [companyId, id, code, JSON.stringify(evaluation), nowIso, pgTextArray(from)]);
  }

  /**
   * The dispatch mark: written immediately before the Azure DevOps call. Conditioned, in the same statement, on the claim that the guard decided on (`claimedAt`),
   * on its expiry at this instant, and on the UTC day of this instant being the day the slot was reserved for. Only one caller can mark a request, once.
   */
  async markDispatched(companyId: string, id: string, nowIso: string, claim: { claimedAt: string; day: string }): Promise<boolean> {
    const r = await this.db.execute(
      `UPDATE ${NS}.autocomplete_request SET dispatched_at=$3::timestamptz, updated_at=$3::timestamptz
       WHERE company_id=$1 AND id=$2 AND state='applying' AND dispatched_at IS NULL
         AND claimed_at=$4::timestamptz AND claim_day=$5::text AND expires_at > $3::timestamptz
         AND to_char($3::timestamptz AT TIME ZONE 'UTC', 'YYYY-MM-DD') = $5::text`,
      [companyId, id, nowIso, claim.claimedAt, claim.day]);
    return r.rowCount === 1;
  }

  /**
   * Clears a dispatch mark that was written but not followed by a request: the guard found, after the mark's database wait, that the request is expired or on
   * another UTC day. Conditioned on the same claim and on this mark's own timestamp, so only the mark it wrote is cleared. Returns false when it no longer matches.
   */
  async undispatch(companyId: string, id: string, claim: { claimedAt: string; dispatchedAt: string }): Promise<boolean> {
    const r = await this.db.execute(
      `UPDATE ${NS}.autocomplete_request SET dispatched_at=NULL
       WHERE company_id=$1 AND id=$2 AND state='applying' AND dispatched_at=$4::timestamptz AND accepted_at IS NULL AND claimed_at=$3::timestamptz`,
      [companyId, id, claim.claimedAt, claim.dispatchedAt]);
    return r.rowCount === 1;
  }

  /**
   * The acceptance mark: the definite answer of Azure DevOps to the dispatched call, `immediate` (completed at the armed head) or `queued` (the completion was
   * queued by this call). Written once, by the call itself, from its own answer.
   */
  async markAccepted(companyId: string, id: string, nowIso: string, kind: 'immediate' | 'queued'): Promise<boolean> {
    const r = await this.db.execute(`UPDATE ${NS}.autocomplete_request SET accepted_at=$3::timestamptz, accepted_kind=$4, updated_at=$3::timestamptz WHERE company_id=$1 AND id=$2 AND state IN ('applying','uncertain','applied') AND dispatched_at IS NOT NULL AND accepted_at IS NULL`, [companyId, id, nowIso, kind]);
    return r.rowCount === 1;
  }

  /**
   * applied, and only on the evidence of attribution: this request's own call was answered with the completion at the armed head (accepted_kind immediate).
   * A queued answer does not qualify: no provider evidence ties the queued operation to the completion that follows it.
   */
  async markApplied(companyId: string, id: string, nowIso: string, mergeCommit: string): Promise<boolean> {
    const r = await this.db.execute(
      `UPDATE ${NS}.autocomplete_request SET state='applied', merge_commit=$4, settled_at=$3::timestamptz, updated_at=$3::timestamptz
       WHERE company_id=$1 AND id=$2 AND state IN ('applying','uncertain') AND dispatched_at IS NOT NULL AND accepted_kind='immediate' AND accepted_at IS NOT NULL`,
      [companyId, id, nowIso, mergeCommit]);
    return r.rowCount === 1;
  }

  /**
   * completed_unattributed: the completion at the armed head is not attributed to this request. Conditioned on the evidence that allows it: no immediate
   * answer to this call is recorded (a queued answer is acknowledged, not attributed), and either the call ended without an answer (uncertain), was never
   * dispatched, or its answer window closed (`windowStartIso`: dispatched at or before it). A completion that the call answers meanwhile wins.
   */
  async markUnattributed(companyId: string, id: string, nowIso: string, mergeCommit: string, windowStartIso: string): Promise<boolean> {
    const r = await this.db.execute(
      `UPDATE ${NS}.autocomplete_request SET state='completed_unattributed', reason_code='completed_not_attributed', merge_commit=$4, settled_at=$3::timestamptz, updated_at=$3::timestamptz
       WHERE company_id=$1 AND id=$2 AND state IN ('applying','uncertain')
         AND (accepted_kind IS NULL OR accepted_kind <> 'immediate')
         AND (state = 'uncertain' OR dispatched_at IS NULL OR accepted_at IS NOT NULL OR dispatched_at <= $5::timestamptz)`,
      [companyId, id, nowIso, mergeCommit, windowStartIso]);
    return r.rowCount === 1;
  }

  /**
   * Gives back a claim that was never dispatched: nothing was sent, so the request moves to `to` and the slot taken on `day` is returned. Two statements, the
   * request first: only the statement that moved the request returns the slot, so a slot is returned once. `notBefore` (optional) limits it to claims made
   * at or before that instant. Returns false when the request no longer matches.
   */
  async releaseUndispatched(companyId: string, id: string, nowIso: string, to: 'armed' | 'retired' | 'failed', reason: string, day: string, notBefore: string | null = null): Promise<boolean> {
    const moved = await this.db.execute(
      `UPDATE ${NS}.autocomplete_request SET state=$4, reason_code=$5, updated_at=$3::timestamptz,
         claimed_at=CASE WHEN $4 = 'armed' THEN NULL ELSE claimed_at END, claim_day=NULL,
         settled_at=CASE WHEN $4 IN ('retired','failed') THEN $3::timestamptz ELSE settled_at END
       WHERE company_id=$1 AND id=$2 AND state='applying' AND dispatched_at IS NULL AND ($6::timestamptz IS NULL OR claimed_at <= $6::timestamptz)`,
      [companyId, id, nowIso, to, reason.slice(0, 120), notBefore]);
    if (moved.rowCount !== 1) return false;
    await this.giveBackSlot(companyId, day);
    return true;
  }

  /** A transition from one of `from` to `to`. Returns false when the row was in none of them (a lost race changes nothing). Never moves to armed. */
  async move(companyId: string, id: string, from: AutoCompleteState[], to: Exclude<AutoCompleteState, 'armed'>, nowIso: string, o: { reason?: string | null; evaluation?: Record<string, unknown>; mergeCommit?: string | null; settled?: boolean } = {}): Promise<boolean> {
    const settled = o.settled ? nowIso : null;
    const r = await this.db.execute(
      `UPDATE ${NS}.autocomplete_request SET state=$4, reason_code=COALESCE($5,reason_code), evaluation=COALESCE($6::jsonb,evaluation), merge_commit=COALESCE($7,merge_commit), settled_at=COALESCE($8::timestamptz,settled_at), updated_at=$3::timestamptz
         WHERE company_id=$1 AND id=$2 AND state = ANY($9::text[])`,
      [companyId, id, nowIso, to, o.reason ? o.reason.slice(0, 120) : null, o.evaluation ? JSON.stringify(o.evaluation) : null, o.mergeCommit ?? null, settled, pgTextArray(from)]);
    return r.rowCount === 1;
  }
}
