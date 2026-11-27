// Read-only CI trigger settings of KippiOwl pipeline 140 (ALRAA-3190, design ALRAA-3189). The handler reaches Azure DevOps only through
// AdoApi.getBuildDefinition and AdoApi.repoItemText, both GET, on the primary read identity only (no author fallback). It never queues,
// updates or calls a policy, and it returns no variable, YAML text, repository, queue or identity data. The approved read is one: revision 28
// is the only accepted expectedRevision, and the first terminal outcome (success or revision_mismatch) is recorded once, as one row.
import { AdoError } from '../ado/client.ts';
import { STANDING_FIXED, type Config, type ProjectConfig } from '../config.ts';
import { neutralize } from '../sanitize.ts';
import type { Service } from '../service.ts';
import { readYaml, YamlRefused, type YNode } from '../standing/yaml.ts';
import { audit, ToolError, type RunCtx, type ToolOut } from './common.ts';
import { cleanPath } from './explore.ts';

type A = Record<string, unknown>;

export const TRIGGER_PIPELINE_ID = STANDING_FIXED.buildPipelineId; // 140
/** The only revision the Board approved for this read (ALRAA-3188). Any other expectedRevision is refused before any Azure DevOps call. */
export const TRIGGER_EXPECTED_REVISION = 28;
const TRIGGER_ORG = STANDING_FIXED.org; // alroze
const TRIGGER_PROJECT = STANDING_FIXED.project; // alroze-technologies
const TRIGGER_REPOSITORY = 'KippiOwl';
/** The commit whose YAML is read when the definition does not override the YAML (the Board-approved commit). Changing it is a new decision. */
export const TRIGGER_READ_YAML_COMMIT = '39be36757067a298d7d11bba03b57b223a23ea86';
const MAX_BRANCH_ENTRIES = 50;
const MAX_BRANCH_LENGTH = 200;
const MAX_YAML_BYTES = 65536;
const ALL_BRANCHES = 'refs/heads/*';

export interface BranchFilters { include: string[]; exclude: string[] }
type Parsed<T> = { ok: true; value: T } | { ok: false; code: string };
type Reasons = Array<Record<string, string>>;
type Outcome = 'success' | 'revision_mismatch';

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const refOf = (name: string): string => (name.startsWith('refs/') ? name : `refs/heads/${name}`);
const target = (msg: string): ToolError => new ToolError('target_not_allowed', msg);

/**
 * The ledger latch of the approved read. `ADMISSION` is taken exclusively before the first GET and is kept after an outcome. The outcome is one row
 * per kind (its key carries the kind; its `at` is the UTC), so the kind and the time are committed together or not at all.
 */
const LATCH = `pipeline-trigger-get:${TRIGGER_PIPELINE_ID}:${TRIGGER_EXPECTED_REVISION}`;
const ADMISSION = `${LATCH}:admission`;
const outcomeKey = (kind: Outcome): string => `${LATCH}:outcome:${kind}`;

/**
 * A provider refusal at this tool boundary: the stable code of the refusal and a fixed message. Provider text (repository names, URLs, identities)
 * is never passed on, and a refused read returns no partial data.
 */
export class ProviderRefused extends ToolError {}
const PROVIDER_MESSAGE: Record<string, string> = {
  ado_auth: 'The read identity was refused by Azure DevOps. Nothing was read or returned.',
  ado_rate_limited: 'Azure DevOps rate-limited the read. Nothing was read or returned; try again later.',
  ado_unavailable: 'Azure DevOps was unavailable for the read. Nothing was read or returned.',
  ado_bad_request: 'Azure DevOps refused the read request. Nothing was read or returned.',
  not_found_or_forbidden: 'The pipeline definition was not found, or the read identity may lack access. Nothing was returned.',
};
function providerRefusal(e: unknown): unknown {
  if (!(e instanceof AdoError)) return e;
  return new ProviderRefused(e.code, PROVIDER_MESSAGE[e.code] ?? 'Azure DevOps refused the read. Nothing was returned.');
}

/** Definition-level filters: `+refs/heads/main` includes, `-refs/...` excludes. An unsigned or oversized entry is not guessed. */
export function definitionFilters(list: unknown): Parsed<BranchFilters> {
  if (!Array.isArray(list)) return { ok: false, code: 'absent' };
  if (list.length > MAX_BRANCH_ENTRIES) return { ok: false, code: 'too_many' };
  const out: BranchFilters = { include: [], exclude: [] };
  for (const raw of list) {
    if (typeof raw !== 'string') return { ok: false, code: 'malformed' };
    if (raw.length > MAX_BRANCH_LENGTH) return { ok: false, code: 'too_long' };
    const sign = raw[0];
    if (sign !== '+' && sign !== '-') return { ok: false, code: 'unsigned_entry' };
    const name = raw.slice(1).trim();
    if (!name) return { ok: false, code: 'malformed' };
    (sign === '+' ? out.include : out.exclude).push(neutralize(refOf(name)));
  }
  return { ok: true, value: out };
}

const ALL: BranchFilters = { include: [ALL_BRANCHES], exclude: [] };

/** A one-line flow list of plain names, `[main, release/*]`. Quotes, escapes and nested collections are refused. */
function flowNames(text: string): string[] {
  const inner = text.trim().slice(1, -1);
  if (/[[\]{}"'\\]/.test(inner)) throw new YamlRefused('yaml_flow_list');
  if (inner.trim() === '') return [];
  return inner.split(',').map((s) => s.trim());
}

/** A list of branch names from a flow list or a block sequence of scalars. Anything else is refused. */
function namesOf(node: YNode): string[] {
  let items: string[];
  if (node.kind === 'flow') items = flowNames(node.text);
  else if (node.kind === 'seq') {
    items = node.items.map((i) => { if (i.kind !== 'scalar') throw new YamlRefused('yaml_branch_list'); return i.text; });
  } else throw new YamlRefused('yaml_branch_list');
  if (items.some((x) => !x)) throw new YamlRefused('yaml_branch_list');
  if (items.length > MAX_BRANCH_ENTRIES) throw new YamlRefused('yaml_too_many');
  return items.map((x) => {
    if (x.length > MAX_BRANCH_LENGTH) throw new YamlRefused('yaml_too_long');
    return neutralize(refOf(x));
  });
}

/**
 * The trigger block of a pipeline YAML file. No `trigger:` key means CI on every branch. `trigger: none` means no CI. A list is the include list.
 * A mapping may hold batch, branches (include, exclude) and paths; paths are only reported as present or absent. Any other shape is refused.
 */
export function yamlTriggers(text: string): Parsed<{ filters: BranchFilters; batch: boolean; paths: boolean }> {
  try {
    const root = readYaml(text);
    if (root.kind !== 'map') throw new YamlRefused('yaml_not_a_mapping');
    const hit = root.entries.find(([k]) => k === 'trigger');
    if (!hit) return { ok: true, value: { filters: ALL, batch: false, paths: false } };
    const node = hit[1];
    if (node.kind === 'scalar') {
      if (node.text.toLowerCase() !== 'none') throw new YamlRefused('yaml_trigger_value');
      return { ok: true, value: { filters: { include: [], exclude: [] }, batch: false, paths: false } };
    }
    if (node.kind === 'flow' || node.kind === 'seq') return { ok: true, value: { filters: { include: namesOf(node), exclude: [] }, batch: false, paths: false } };
    if (node.kind !== 'map' && node.kind !== 'flowmap') throw new YamlRefused('yaml_trigger_value');
    const field = (entries: Array<[string, YNode]>, k: string): YNode | undefined => entries.find(([x]) => x === k)?.[1];
    let batch = false;
    const b = field(node.entries, 'batch');
    if (b !== undefined) {
      if (b.kind !== 'scalar' || !/^(true|false)$/i.test(b.text)) throw new YamlRefused('yaml_batch_value');
      batch = b.text.toLowerCase() === 'true';
    }
    let filters: BranchFilters = ALL;
    const br = field(node.entries, 'branches');
    if (br !== undefined) {
      if (br.kind !== 'map' && br.kind !== 'flowmap') throw new YamlRefused('yaml_branches_value');
      const inc = field(br.entries, 'include'); const exc = field(br.entries, 'exclude');
      filters = { include: inc ? namesOf(inc) : [ALL_BRANCHES], exclude: exc ? namesOf(exc) : [] };
    }
    return { ok: true, value: { filters, batch, paths: field(node.entries, 'paths') !== undefined } };
  } catch (e) {
    return { ok: false, code: e instanceof YamlRefused ? `yaml_${e.code}` : 'yaml_unparsed' };
  }
}

/** The YAML file of the definition at the approved commit, read on the primary read identity. Only a missing or forbidden file is an unknown; other failures propagate. */
async function yamlAt(svc: Service, companyId: string, cfg: Config, project: ProjectConfig, def: { process?: { yamlFilename?: string }; repository?: { name?: string } }): Promise<Parsed<string>> {
  const filename = str(def.process?.yamlFilename);
  if (!filename) return { ok: false, code: 'yaml_path_absent' };
  // The YAML is read from KippiOwl only when the definition says it is a KippiOwl pipeline; an absent repository is not assumed.
  const repoName = str(def.repository?.name);
  if (!repoName) return { ok: false, code: 'definition_repository_absent' };
  if (repoName.toLowerCase() !== TRIGGER_REPOSITORY.toLowerCase()) return { ok: false, code: 'definition_repository_mismatch' };
  let path: string;
  try { path = cleanPath(filename, ''); } catch { return { ok: false, code: 'yaml_path_invalid' }; }
  try {
    const f = await svc.readPrimary(companyId, cfg, (api) => api.repoItemText(project.projectId, TRIGGER_REPOSITORY, path, TRIGGER_READ_YAML_COMMIT, 'commit', MAX_YAML_BYTES));
    if (f.truncated) return { ok: false, code: 'yaml_too_large' };
    return { ok: true, value: f.text };
  } catch (e) {
    if (e instanceof AdoError && e.code === 'not_found_or_forbidden') return { ok: false, code: 'yaml_not_found_or_forbidden' };
    throw e;
  }
}

/** The recorded outcome of the approved read, or null when none was recorded yet. No Azure DevOps call. */
async function recordedOutcome(svc: Service, companyId: string): Promise<ToolOut | null> {
  for (const kind of ['success', 'revision_mismatch'] as const) {
    const utc = await svc.store.storedAt(companyId, outcomeKey(kind));
    if (utc) return { error: 'already_read', content: `expectedRevision ${TRIGGER_EXPECTED_REVISION} was already read (outcome: ${kind}) at ${utc}. Nothing was read from Azure DevOps this time.`, data: { outcome: kind, utc } };
  }
  return null;
}

/**
 * The terminal outcome: its kind and UTC are one row. A second row for the same revision cannot be written while the admission is held.
 * A failed write is not a definite refusal: the host database call can time out while its write still commits or is in flight. So after any
 * failure the outcome is read back once. A durable row answers as a recorded outcome. Otherwise the outcome is unconfirmed, and the caller
 * keeps the admission held (it is never released after a write was attempted), so no second definition GET can follow.
 */
async function recordOutcome(svc: Service, companyId: string, kind: Outcome, nowIso: string): Promise<void> {
  try {
    if (await svc.store.once(companyId, outcomeKey(kind), nowIso)) return;
  } catch { /* the outcome of the write is unknown: read it back below */ }
  const durable = await svc.store.storedAt(companyId, outcomeKey(kind)).catch(() => null);
  if (!durable) throw new ToolError('outcome_unconfirmed', `The outcome of the approved read of expectedRevision ${TRIGGER_EXPECTED_REVISION} could not be confirmed. No data is returned and no further read is allowed; ask an operator to check the ledger.`);
}

export function makeTriggerTools(svc: Service) {
  async function readTrigger(a: A, run: RunCtx, seeRevision: (r: number | null) => void): Promise<ToolOut> {
    const cfg = await svc.cfg(run.companyId);
    // 1. The fixed target and the inputs. Every refusal here happens before any Azure DevOps call.
    if (!Number.isSafeInteger(a.pipelineId)) throw new ToolError('bad_request', 'pipelineId is required');
    if (!Number.isSafeInteger(a.expectedRevision) || (a.expectedRevision as number) < 1) throw new ToolError('bad_request', `expectedRevision is required: the integer revision the Board approved (${TRIGGER_EXPECTED_REVISION})`);
    const yamlCommit = str(a.yamlCommit);
    if (!yamlCommit || !/^[0-9a-f]{40}$/i.test(yamlCommit)) throw new ToolError('bad_request', 'yamlCommit must be the full 40 character hash');
    if (a.pipelineId !== TRIGGER_PIPELINE_ID) throw target(`pipelineId must be ${TRIGGER_PIPELINE_ID}`);
    if (a.expectedRevision !== TRIGGER_EXPECTED_REVISION) throw target(`expectedRevision must be ${TRIGGER_EXPECTED_REVISION}, the revision the Board approved`);
    if (yamlCommit.toLowerCase() !== TRIGGER_READ_YAML_COMMIT) throw target('yamlCommit is not the approved commit');
    const projectName = str(a.project);
    if (projectName && projectName.toLowerCase() !== TRIGGER_PROJECT) throw target(`project must be ${TRIGGER_PROJECT}`);
    if (cfg.organization.name.toLowerCase() !== TRIGGER_ORG) throw target(`organization must be ${TRIGGER_ORG}`);
    const project = cfg.projects.find((p) => p.name.toLowerCase() === TRIGGER_PROJECT);
    if (!project) throw target(`project ${TRIGGER_PROJECT} is not configured`);
    if (!svc.repoAllowed(project, TRIGGER_REPOSITORY)) throw target(`repository ${TRIGGER_REPOSITORY} is not in scope`);

    // 2. A recorded outcome answers without any Azure DevOps call.
    const prior = await recordedOutcome(svc, run.companyId);
    if (prior) return prior;

    // 3. Exclusive admission before the first GET. A concurrent call that loses makes no Azure DevOps call.
    if (!(await svc.store.once(run.companyId, ADMISSION, new Date(svc.host.now()).toISOString()))) {
      return (await recordedOutcome(svc, run.companyId)) ?? { error: 'read_in_progress', content: `Another call holds the approved read of expectedRevision ${TRIGGER_EXPECTED_REVISION}. Nothing was read from Azure DevOps this time.` };
    }
    // `held` is true once a terminal write is about to be attempted: from then on the admission is never released, because the write may commit late.
    let held = false;
    try {
      // 4. The definition: one GET on the primary read identity. A refused or failed read throws before any outcome.
      const def = await svc.readPrimary(run.companyId, cfg, (api) => api.getBuildDefinition(project.projectId, TRIGGER_PIPELINE_ID));
      const observed = typeof def.revision === 'number' ? def.revision : null;
      seeRevision(observed);
      const nowIso = new Date(svc.host.now()).toISOString();
      if (observed !== TRIGGER_EXPECTED_REVISION) {
        held = true;
        await recordOutcome(svc, run.companyId, 'revision_mismatch', nowIso);
        return {
          error: 'revision_mismatch',
          content: `Pipeline ${TRIGGER_PIPELINE_ID} is at revision ${observed ?? 'unknown'}, not ${TRIGGER_EXPECTED_REVISION}. Nothing else was read; the approved read is now used up.`,
          data: { utc: nowIso, observedRevision: observed, expectedRevision: TRIGGER_EXPECTED_REVISION },
        };
      }

      // 5. The trigger settings. Every field that cannot be read is unknown, with a reason, never a guess.
      const unknown: Reasons = [];
      const mark = (field: string, code: string): void => { unknown.push({ [field]: code }); };
      const queueStatus = str(def.queueStatus) ?? (mark('queueStatus', 'absent'), 'unknown');
      const cis = (def.triggers ?? []).filter((t) => t?.triggerType === 'continuousIntegration');
      let ciOverride: 'on' | 'off' | 'unknown' = 'unknown';
      let source = 'unknown';
      let branchFilters: BranchFilters | 'unknown' = 'unknown';
      let batchChanges: boolean | 'unknown' = 'unknown';
      let pathFiltersPresent: boolean | undefined;
      if (cis.length !== 1) {
        mark('ciOverride', cis.length ? 'ambiguous_ci_trigger' : 'no_ci_trigger');
        mark('branchFilters', 'ci_override_unknown'); mark('batchChanges', 'ci_override_unknown');
      } else {
        const ci = cis[0]!;
        ciOverride = ci.settingsSourceType === 1 ? 'on' : ci.settingsSourceType === 2 ? 'off' : 'unknown';
        if (ciOverride === 'unknown') {
          mark('ciOverride', 'settings_source_unknown');
          mark('branchFilters', 'ci_override_unknown'); mark('batchChanges', 'ci_override_unknown');
        } else if (ciOverride === 'on') {
          // The definition overrides the YAML: its own filters and batch setting are the effective ones. The YAML is not read.
          source = 'definition';
          const f = definitionFilters(ci.branchFilters);
          if (f.ok) branchFilters = f.value; else mark('branchFilters', f.code);
          if (typeof ci.batchChanges === 'boolean') batchChanges = ci.batchChanges; else mark('batchChanges', 'absent');
        } else {
          // The YAML applies: one read of the file at the approved commit, then the fail-closed trigger reader.
          const fetched = await yamlAt(svc, run.companyId, cfg, project, def);
          const parsed: Parsed<{ filters: BranchFilters; batch: boolean; paths: boolean }> = fetched.ok ? yamlTriggers(fetched.value) : fetched;
          if (parsed.ok) {
            branchFilters = parsed.value.filters; batchChanges = parsed.value.batch; pathFiltersPresent = parsed.value.paths;
            source = `yaml@${TRIGGER_READ_YAML_COMMIT.slice(0, 7)}`;
          } else { mark('branchFilters', parsed.code); mark('batchChanges', parsed.code); }
        }
      }

      // 6. Record the outcome, then answer. The outcome row carries the UTC of this answer.
      held = true;
      await recordOutcome(svc, run.companyId, 'success', nowIso);
      const branchText = branchFilters === 'unknown' ? 'unknown (see unknownReasons)' : `include ${branchFilters.include.length}, exclude ${branchFilters.exclude.length}`;
      return {
        content: `Pipeline ${TRIGGER_PIPELINE_ID} is at revision ${observed}. CI override ${ciOverride}; branch filters ${branchText}; batch ${batchChanges === 'unknown' ? 'unknown' : batchChanges}. Read only: nothing was changed or queued.`,
        data: {
          utc: nowIso, pipelineId: TRIGGER_PIPELINE_ID, definitionRevision: observed, queueStatus, ciOverride, source, branchFilters, batchChanges,
          ...(pathFiltersPresent !== undefined ? { pathFiltersPresent } : {}), unknownReasons: unknown,
        },
      };
    } catch (e) {
      // A failure known to precede the terminal write (a refused or failed GET, a parse step) releases the admission, so a later call may read again.
      // Nothing is released once the terminal write was attempted: its outcome may be unknown.
      if (!held) await svc.store.forget(run.companyId, ADMISSION).catch(() => {});
      throw providerRefusal(e);
    }
  }

  /** Every call is audited with its code and the revision observed. Filter and YAML content is never audited. */
  async function pipelineTriggerGet(a: A, run: RunCtx): Promise<ToolOut> {
    const subject = { pipelineId: a.pipelineId ?? null, expectedRevision: a.expectedRevision ?? null };
    let outcome = 'failed'; let observed: number | null = null;
    try {
      const out = await readTrigger(a, run, (r) => { observed = r; });
      outcome = out.error ?? 'ok';
      return out;
    } catch (e) {
      outcome = e instanceof ProviderRefused ? `failed:${e.code}` : e instanceof ToolError ? `refused:${e.code}` : 'failed';
      throw e;
    } finally {
      await audit(svc, svc.host, run, 'ado_pipeline_trigger_get', subject, outcome, null, { revisionObserved: observed });
    }
  }

  return { ado_pipeline_trigger_get: pipelineTriggerGet };
}
