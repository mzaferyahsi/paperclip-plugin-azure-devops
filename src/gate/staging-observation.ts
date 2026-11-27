import type { PrSnapshot } from '../ado/model.ts';
import { argsMatchFixedScope, scopeOf } from '../autocomplete/scope.ts';
import { AUTOCOMPLETE_FIXED, stagingLightGateOf, type Config, type ProjectConfig } from '../config.ts';
import { neutralize } from '../sanitize.ts';
import type { Service } from '../service.ts';
import type { LinkRow } from '../store.ts';
import { ToolError } from '../tools/common.ts';
import type { VerdictFact } from '../tools/approval.ts';
import type { ChangedFilesEvidence, StagingPolicy } from './staging-policy.ts';

export function lightGateCandidate(cfg: Config, project: string, repository: string): boolean {
  return stagingLightGateOf(cfg).enabled && argsMatchFixedScope(cfg, project,
    /^[0-9a-f-]{36}$/i.test(repository) ? AUTOCOMPLETE_FIXED.repository : repository);
}

export async function inStagingLightScope(svc: Service, companyId: string, cfg: Config, project: ProjectConfig, snap: PrSnapshot): Promise<boolean> {
  if (!stagingLightGateOf(cfg).enabled || scopeOf(cfg, snap, snap.repoId)) return false;
  const repos = await svc.read(companyId, cfg, (api) => api.listRepos(project.name));
  const named = repos.filter((r) => r.name.toLowerCase() === AUTOCOMPLETE_FIXED.repository.toLowerCase());
  if (named.length !== 1) throw new ToolError('out_of_scope', 'Could not uniquely identify the fixed staging repository.');
  return !scopeOf(cfg, snap, named[0]!.id);
}

export async function observeChangedFiles(svc: Service, companyId: string, cfg: Config, snap: PrSnapshot): Promise<ChangedFilesEvidence> {
  try {
    return await svc.read(companyId, cfg, (api) => api.prChangedFiles(snap.projectId, snap.repoId, snap.prId, snap.lastMergeSourceCommit));
  } catch {
    return { state: 'unavailable', reason: 'changes_unreadable' };
  }
}

export function independentVerdicts(verdicts: VerdictFact[], links: LinkRow[], proposer?: string): VerdictFact[] {
  const excluded = new Set([proposer, ...links.map((l) => l.authorAgentId)].map((id) => id?.toLowerCase()));
  return verdicts.filter((v) => !excluded.has(v.agentId.toLowerCase()));
}

export function stagingPolicyDetails(policy: StagingPolicy) {
  return {
    state: policy.state, reasons: policy.reasons, matchedGlobs: policy.matchedGlobs,
    pathCount: policy.pathCount, paths: policy.paths.map((path) => neutralize(path).slice(0, 200)),
  };
}
