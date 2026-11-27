export interface StagingLightGateConfig { enabled: boolean; autoRequestReviews?: boolean; sensitiveGlobs: string[] }

export type ChangedFilesEvidence =
  | { state: 'complete'; paths: string[] }
  | { state: 'incomplete'; reason: 'page_invalid' | 'entry_cap' | 'path_invalid' }
  | { state: 'unavailable'; reason: 'changes_unreadable' | 'iteration_mismatch' | 'head_changed' };

interface Classification {
  state: 'legacy' | 'ordinary' | 'sensitive' | 'incomplete' | 'unavailable';
  reasons: string[];
  matchedGlobs: string[];
  pathCount: number;
  paths: string[];
}

export interface StagingPolicy extends Classification { required: string[] }

export function normalizePath(value: unknown): string | null {
  if (typeof value !== 'string' || /[\\\x00-\x1f\x7f-\x9f]/.test(value)) return null;
  const path = value.startsWith('/') ? value.slice(1) : value;
  return path.split('/').some((part) => !part || part === '.' || part === '..') ? null : path;
}

export function validSensitiveGlobs(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 50 && value.every((glob) =>
    typeof glob === 'string' && /^[A-Za-z0-9_./*? -]{1,200}$/.test(glob)
    && glob === glob.trim() && normalizePath(glob) === glob);
}

function compile(glob: string): string[] {
  return glob.toLowerCase().match(/\*\*\/|\*\*|[^]/g) ?? [];
}

/** Dynamic programming avoids backtracking on repeated wildcards in a configured pattern. */
function matches(tokens: string[], path: string): boolean {
  let row = new Uint8Array(path.length + 1);
  row[0] = 1;
  for (const token of tokens) {
    const next = new Uint8Array(row.length);
    if (token === '**/') {
      let reachable = false;
      for (let i = 0; i < row.length; i++) {
        next[i] = row[i] || (reachable && path[i - 1] === '/' ? 1 : 0);
        reachable ||= row[i] === 1;
      }
    } else if (token === '*' || token === '**') {
      next[0] = row[0]!;
      for (let i = 1; i < row.length; i++) {
        next[i] = row[i] || ((token === '**' || path[i - 1] !== '/') ? next[i - 1]! : 0);
      }
    } else {
      for (let i = 0; i < path.length; i++) {
        if (token === path[i] || (token === '?' && path[i] !== '/')) next[i + 1] = row[i]!;
      }
    }
    row = next;
  }
  return row[path.length] === 1;
}

const result = (state: Classification['state'], reason: string): Classification =>
  ({ state, reasons: [reason], matchedGlobs: [], pathCount: 0, paths: [] });

export function classify(evidence: ChangedFilesEvidence, globs: string[]): Classification {
  if (evidence.state !== 'complete') return result(evidence.state, evidence.reason);
  const paths: string[] = [];
  for (const raw of evidence.paths) {
    const path = normalizePath(raw);
    if (path === null) return result('incomplete', 'path_invalid');
    paths.push(path);
  }
  const lower = paths.map((path) => path.toLowerCase());
  const matchedGlobs = globs.filter((glob) => {
    const tokens = compile(glob);
    return lower.some((path) => matches(tokens, path));
  });
  return {
    state: matchedGlobs.length ? 'sensitive' : 'ordinary',
    reasons: [matchedGlobs.length ? 'sensitive_glob_matched' : 'no_sensitive_glob_match'],
    matchedGlobs, pathCount: paths.length, paths: paths.slice(0, 10),
  };
}

export function requiredFunctions(inScope: boolean, evidence: ChangedFilesEvidence | undefined, cfg: StagingLightGateConfig, legacy: string[]): StagingPolicy {
  if (!cfg.enabled || !inScope) return { ...result('legacy', 'legacy_scope'), required: legacy };
  const classification = classify(evidence ?? { state: 'unavailable', reason: 'changes_unreadable' }, cfg.sensitiveGlobs);
  return { ...classification, required: classification.state === 'ordinary' ? ['techlead'] : ['techlead', 'security'] };
}
