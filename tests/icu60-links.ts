// The pinned @embedded-postgres/linux-x64@18.1.0-beta.16 ships libicu*.so.60.2 without the
// .so.60 soname links, so initdb fails with exit 127 (libicuuc.so.60 not found) on a clean
// npm ci. Before the embedded server starts we create, when needed, a per-process temp
// directory with the three soname symlinks pointing at the exact bundled .so.60.2 files, and
// put that directory on LD_LIBRARY_PATH for the child processes (pg-helper spawns initdb,
// pg_ctl and postgres directly with an explicit env, so it reaches them). node_modules is
// never mutated. Linux x64 only; other platforms are a no-op.
import { existsSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ICU60_SONAMES = ['libicuuc.so.60', 'libicui18n.so.60', 'libicudata.so.60'] as const;

export type Icu60Plan =
  | { action: 'skip' | 'already-linked'; links: [] }
  | { action: 'fail'; links: []; missing: string[] }
  | { action: 'symlink'; links: Array<{ link: string; target: string }> };

// Pure decision logic, testable without Postgres.
export function planIcu60Sonames(libDir: string, platform = process.platform, arch = process.arch): Icu60Plan {
  if (platform !== 'linux' || arch !== 'x64') return { action: 'skip', links: [] };
  if (ICU60_SONAMES.every((name) => existsSync(join(libDir, name)))) return { action: 'already-linked', links: [] };
  const links = ICU60_SONAMES.map((name) => ({ link: join(libDir, name), target: join(libDir, `${name}.2`) }));
  const missing = links.filter((l) => !existsSync(l.target)).map((l) => l.target);
  if (missing.length) return { action: 'fail', links: [], missing };
  return { action: 'symlink', links };
}

const cleanupDirs = new Set<string>();
let exitHooked = false;
function hookExit(): void {
  if (exitHooked) return;
  exitHooked = true;
  process.on('exit', () => { for (const d of cleanupDirs) rmSync(d, { recursive: true, force: true }); });
}

// Returns the temp directory to put on LD_LIBRARY_PATH (null when nothing is needed), or
// throws, naming the missing bundled library, when the .so.60.2 files cannot be found.
export function ensureIcu60SonameDir(libDir: string, platform = process.platform, arch = process.arch): string | null {
  const plan = planIcu60Sonames(libDir, platform, arch);
  if (plan.action === 'fail') throw new Error(`bundled ICU 60 library files not found next to ${libDir}: ${plan.missing.join(', ')}`);
  if (plan.action !== 'symlink') return null;
  const dir = mkdtempSync(join(tmpdir(), 'icu60-'));
  for (const { link, target } of plan.links) symlinkSync(target, join(dir, link.split('/').pop()!));
  cleanupDirs.add(dir);
  hookExit();
  return dir;
}

export function releaseIcu60SonameDir(dir: string | null): void {
  if (!dir || !cleanupDirs.delete(dir)) return;
  rmSync(dir, { recursive: true, force: true });
}
