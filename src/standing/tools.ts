// Read-only view of the standing approval policy (ALRAA-3117). It changes nothing and returns no secret: ids, states, scope and the recent decisions.
import type { Service } from '../service.ts';
import type { RunCtx, ToolOut } from '../tools/common.ts';
import { StandingStore } from './store.ts';
import { scopeHashOf, scopeOf } from './model.ts';

export function makeStandingTools(svc: Service) {
  const { host } = svc;

  async function get(_a: Record<string, unknown>, run: RunCtx): Promise<ToolOut> {
    const cfg = await svc.cfg(run.companyId);
    const sa = cfg.platformAdmin.deployApproval.standingApproval;
    if (!sa.policyId) return { content: 'No standing approval policy is configured.', data: { enabled: sa.enabled, configured: false } };
    const store = new StandingStore(host.db);
    const latest = await store.latest(run.companyId, sa.policyId);
    const nowMs = host.now();
    const current = scopeHashOf(scopeOf(cfg));
    const inForce = sa.enabled && !!latest && latest.state === 'active' && latest.configHash === current && nowMs >= Date.parse(latest.notBefore) && nowMs < Date.parse(latest.expiresAt);
    // Approver user ids stay out of the view: it shows how many people may activate, not who.
    const scope = latest ? { ...latest.scope, approverUserIds: latest.scope.approverUserIds.length } : null;
    const recent = await store.recentMatches(run.companyId, sa.policyId, 10);
    const summary = !latest ? 'No revision exists yet. Enabling the policy posts one activation card to a person.'
      : inForce ? `Revision ${latest.revision} is in force until ${latest.expiresAt}.`
        : `Latest revision ${latest.revision} is ${latest.state}, not in force.`;
    return {
      content: `${summary} Standing approval is ${sa.enabled ? 'switched on' : 'switched off'}.`,
      data: {
        enabled: sa.enabled, policyId: sa.policyId, inForce, currentConfigMatches: latest?.configHash === current,
        latestRevision: latest ? { revision: latest.revision, state: latest.state, notBefore: latest.notBefore, expiresAt: latest.expiresAt, approvedAt: latest.approvedAt, approvedByUserId: latest.approvedByUserId, configHash: latest.configHash } : null,
        scope, recentMatches: recent,
      },
    };
  }

  return { ado_standing_policy_get: get };
}
