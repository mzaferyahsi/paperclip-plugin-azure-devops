import { parseConfig } from './config.ts';

// The host answers config.get only for a company that has a saved Azure DevOps config. Any other company is refused with one of these messages: scheduled jobs get the second one, tool calls the first.
const REFUSALS = ['company context is required', 'Missing or unknown invocation scope'];

// A configured company's read can be refused now and then, so a company is skipped only after this many refusals in a row.
export const REFUSALS_BEFORE_SKIP = 3;

/**
 * The companies that have a saved Azure DevOps config. The host replays every stored config to onConfigChanged at startup and sends each save, with the company id in context, so the worker learns this set without asking the host about every company.
 * A company is probed only while it is in this set. Each refusal counts; after REFUSALS_BEFORE_SKIP refusals in a row the company is skipped until its next onConfigChanged. Any successful read resets the count.
 */
export class ConfiguredCompanies {
  private readonly known = new Set<string>();
  private readonly refusals = new Map<string, number>();

  /** Record one onConfigChanged delivery: a config with an organization adds the company (and resets its refusal count), anything else removes it. */
  note(companyId: string, rawConfig: unknown): void {
    this.refusals.delete(companyId);
    if (hasOrganization(rawConfig)) this.known.add(companyId);
    else this.known.delete(companyId);
  }

  /**
   * The configured company ids whose config reads back. A refused company is not read in that run, and is skipped once it has been refused REFUSALS_BEFORE_SKIP times in a row.
   * Any other read error is a transient skip for this run only and does not count toward the refusals.
   */
  async list(readConfig: (companyId: string) => Promise<unknown>): Promise<string[]> {
    const out: string[] = [];
    for (const companyId of [...this.known]) {
      let raw: unknown;
      try {
        raw = await readConfig(companyId);
      } catch (e) {
        if (isRefusal(e)) {
          const count = (this.refusals.get(companyId) ?? 0) + 1;
          if (count >= REFUSALS_BEFORE_SKIP) {
            this.known.delete(companyId);
            this.refusals.delete(companyId);
          } else this.refusals.set(companyId, count);
        }
        continue;
      }
      this.refusals.delete(companyId);
      if (hasOrganization(raw)) out.push(companyId);
      else this.known.delete(companyId);
    }
    return out;
  }
}

function hasOrganization(raw: unknown): boolean {
  try { return !!parseConfig(raw).organization.name; } catch { return false; }
}

function isRefusal(e: unknown): boolean {
  const text = e instanceof Error ? e.message : String(e);
  return REFUSALS.some((refusal) => text.includes(refusal));
}
