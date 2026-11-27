// The target basis of scoped auto-complete (ALRAA-3157, ALRAA-3176). A leaf module with no imports, so the service can hold it without an import cycle.

/**
 * The basis on which the route may send a completion. The completion write carries no target precondition, and no Azure DevOps setting in this plugin makes the
 * target of a pull request immutable. The Board accepted the interval between the final read and the completion request (ALRAA-3150). The route therefore relies
 * on the live re-read immediately before the call (the send guard), and on the readback: a completion that lands in another target is recorded as failed and
 * reported to a person. A saved setting is never the basis.
 *
 * `active` false withdraws the basis. The route then refuses or retires before anything is sent. It is read at every decision point, including the send guard.
 */
export interface TargetControl { active: boolean; basis: string | null }

/** Shipped wiring: the Board-accepted interval (ALRAA-3150, ALRAA-3176). Scope, the live gates and the send guard still apply on every call. */
export const BOARD_ACCEPTED_INTERVAL: TargetControl = {
  active: true,
  basis: 'Board acceptance of the interval between the final read and the completion request (ALRAA-3150); scope fixed in code to alroze / alroze-technologies / KippiOwl into refs/heads/main',
};

/** A withdrawn basis: no completion is sent while it is in force. Used to prove that withdrawal stops a request before the call. */
export const WITHDRAWN_TARGET_CONTROL: TargetControl = { active: false, basis: null };
