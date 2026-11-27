import type { PrSnapshot } from '../ado/model.ts';
import { AUTOCOMPLETE_FIXED, type Config } from '../config.ts';

const lc = (x: string) => x.toLowerCase();

/** The scope of one request, from the live pull request and the pinned repository id. Any mismatch refuses with a stable code. */
export interface ScopeFacts { org: string; projectName: string; repoName: string; repoId: string; pinnedRepoId: string | null; targetRef: string; sourceRef: string; forked: boolean }
export function scopeRefusal(f: ScopeFacts): string | null {
  if (lc(f.org) !== AUTOCOMPLETE_FIXED.org) return 'out_of_scope';
  if (lc(f.projectName) !== AUTOCOMPLETE_FIXED.project) return 'out_of_scope';
  if (lc(f.repoName) !== lc(AUTOCOMPLETE_FIXED.repository)) return 'out_of_scope';
  if (!f.repoId || f.pinnedRepoId === null || lc(f.repoId) !== lc(f.pinnedRepoId)) return 'out_of_scope';
  if (f.targetRef !== AUTOCOMPLETE_FIXED.targetRef) return 'out_of_scope';
  // The source must be a branch of the same repository (no fork) and must not be the target itself.
  if (f.forked || !f.sourceRef.startsWith('refs/heads/') || f.sourceRef === AUTOCOMPLETE_FIXED.targetRef) return 'out_of_scope';
  return null;
}

/** The name-level scope of an arm or cancel call: checked before any Azure DevOps call. */
export function argsScopeRefusal(o: { org: string; project?: string; repository?: string }): string | null {
  if (lc(o.org) !== AUTOCOMPLETE_FIXED.org) return 'out_of_scope';
  if (o.project !== undefined && lc(o.project) !== AUTOCOMPLETE_FIXED.project) return 'out_of_scope';
  if (!o.repository || lc(o.repository) !== lc(AUTOCOMPLETE_FIXED.repository)) return 'out_of_scope';
  return null;
}


export function argsMatchFixedScope(cfg: Config, project: string, repository: string): boolean {
  return !argsScopeRefusal({ org: cfg.organization.name, project, repository });
}

export function scopeOf(cfg: Config, snap: PrSnapshot, pinnedRepoId: string | null): string | null {
  return scopeRefusal({ org: cfg.organization.name, projectName: snap.projectName, repoName: snap.repoName, repoId: snap.repoId, pinnedRepoId, targetRef: snap.targetRef, sourceRef: snap.sourceRef, forked: !!snap.forked });
}
