// Pipeline completion notifier (ALRAA-3167, design ALRAA-3156 §5). A finished build is classified (ignore / TechLead alert / QA issue)
// and a verified staging deploy is turned into one native QA issue. Read-only toward Azure DevOps; every ADO-derived string that reaches
// a payload is neutralised, escaped and length-capped here, and every URL is built from validated ids, so callers never render raw free text.
import type { AdoApi } from './ado/api.ts';
import type { Config, PipelineEventsConfig } from './config.ts';
import { PIPELINE_EVENTS_FIXED } from './config.ts';
import { containerArtifactFiles, PROVENANCE_FILES } from './bundle/adapter.ts';
import { parseProvenance } from './bundle/model.ts';
import { neutralize } from './sanitize.ts';

const o = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});
const s = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number => (typeof v === 'number' && Number.isSafeInteger(v) ? v : 0);

/** The deploy-receipt schema version this verifier accepts (ALRAA-3156 §3, numeric `schema: 1`). Anything else is malformed, never an assumption. */
export const RECEIPT_SCHEMA = 1;
/** Build reasons the notifier accepts as in-scope completions (provider `BuildReason` values; pull-request validation runs are out of scope). */
const IN_SCOPE_REASONS = new Set(['individualCI', 'batchedCI', 'manual', 'schedule', 'resourceTrigger']);

/** What one finished run means. `build140Id` is set only in resource-trigger mode, and only with provider evidence. */
export type EventDecision =
  | { kind: 'ignore'; reason: string }
  | { kind: 'alert'; reason: string }
  | { kind: 'qa'; mode: 'resourceTrigger' | 'manual'; build140Id: number; reason: string };

/** Classify a raw `GET build/builds/{id}` body (ALRAA-3156 §5). Unknown pipelines, out-of-scope repos, refs and reasons are ignored, never alerted. */
export function decideEvent(b: unknown, cfg: PipelineEventsConfig): EventDecision {
  const raw = o(b);
  const status = s(raw.status);
  const result = raw.result == null ? null : s(raw.result);
  const defId = num(o(raw.definition).id);
  const repo = s(o(raw.repository).id);
  const branch = s(raw.sourceBranch);
  const reason = s(raw.reason);
  if (status !== 'completed') return { kind: 'ignore', reason: 'not_completed' };
  if (result !== 'succeeded' && result !== 'partiallySucceeded' && result !== 'failed') return { kind: 'ignore', reason: 'no_relevant_result' };
  if (!IN_SCOPE_REASONS.has(reason)) return { kind: 'ignore', reason: 'out_of_scope_reason' };
  if (branch !== 'refs/heads/main') return { kind: 'ignore', reason: 'not_main' };
  if (defId === cfg.producerPipelineId) {
    if (repo.toLowerCase() !== cfg.repositoryId.toLowerCase()) return { kind: 'ignore', reason: 'out_of_scope_repository' };
    return result === 'succeeded' ? { kind: 'ignore', reason: 'producer_succeeded' } : { kind: 'alert', reason: `producer_${result}` };
  }
  if (defId === cfg.deployPipelineId) {
    if (repo.toLowerCase() !== cfg.deployRepositoryId.toLowerCase()) return { kind: 'ignore', reason: 'out_of_scope_repository' };
    if (result !== 'succeeded') return { kind: 'alert', reason: `deploy_${result}` };
    // Trigger evidence is required either way (fail closed): resource mode needs a complete, positive trigger naming the producer;
    // manual mode needs the provider build reason `manual` and no trigger object at all. Everything else is an alert.
    const trig = raw.triggeredByBuild == null ? null : o(raw.triggeredByBuild);
    const trigId = trig ? num(trig.id) : 0;
    const trigDef = trig ? num(o(trig.definition).id) : 0;
    if (!trig) return reason === 'manual' ? { kind: 'qa', mode: 'manual', build140Id: 0, reason: 'manual' } : { kind: 'alert', reason: 'trigger_evidence_missing' };
    if (reason === 'manual') return { kind: 'alert', reason: 'contradictory_trigger_evidence' };
    if (trigDef !== cfg.producerPipelineId || trigId <= 0) return { kind: 'alert', reason: 'unexpected_trigger' };
    return { kind: 'qa', mode: 'resourceTrigger', build140Id: trigId, reason: 'resource_trigger' };
  }
  return { kind: 'ignore', reason: 'other_pipeline' };
}

/** The facts the deploy receipt (artifact `deploy-receipt` of pipeline 138) must carry (ALRAA-3156 §3). Extra fields are ignored. */
export interface ReceiptFacts { schema: number; image: string; source: string; build140: number; deployBuildId: number; mode: 'resourceTrigger' | 'manual'; previousImage: string | null; noop: boolean | null }
export function parseReceipt(text: string): ReceiptFacts | null {
  if (!text || text.length > 4096) return null;
  let j: unknown;
  try { j = JSON.parse(text); } catch { return null; }
  const r = o(j);
  const image = s(r.image), source = s(r.source).toLowerCase();
  const schema = num(r.schema);
  const build = num(r.build140), deployBuildId = num(r.deployBuildId);
  const modeRaw = s(r.mode).toLowerCase();
  const mode = modeRaw === 'resourcetrigger' ? 'resourceTrigger' : modeRaw === 'manual' ? 'manual' : null;
  if (schema !== RECEIPT_SCHEMA) return null;
  if (!image || !source || image.length > 300 || /[\r\n]/.test(image)) return null;
  if (build <= 0 || deployBuildId <= 0 || !mode) return null;
  const prev = r.previousImage == null ? null : s(r.previousImage);
  return { schema, image, source, build140: build, deployBuildId, mode, previousImage: prev && prev.length <= 300 && !/[\r\n]/.test(prev) ? prev : null, noop: typeof r.noop === 'boolean' ? r.noop : null };
}

export type VerifyResult =
  | { ok: true; digest: string; imageReference: string; sourceCommit: string; buildId: number; buildFinishTime: string; previousImage: string | null; noop: boolean | null }
  | { ok: false; reason: string };

export interface DeployFacts { id: number; sourceVersion: string; repositoryId: string; sourceBranch: string }

/**
 * The QA verification (ALRAA-3156 §5, fail closed): the deploy receipt of the 138 run, the producer run it names, and the `image-provenance`
 * artifact must all agree on the exact image reference, source commit and 140 build id, and the 140 run must have succeeded on main in the
 * configured repository. The trigger mode decides where the 140 id comes from — the provider trigger (resource mode, the receipt must agree)
 * or the receipt alone (manual mode). The 138 run's repository and ref are validated here too: a cross-repository deploy run carries the
 * producer repository's commit in the receipt, never in its own `sourceVersion`. Any unreadable or disagreeing fact is a refusal reason.
 */
export async function verifyDeploy(api: AdoApi, projectName: string, cfg: PipelineEventsConfig, deploy: DeployFacts, mode: 'resourceTrigger' | 'manual', triggered140Id: number | null): Promise<VerifyResult> {
  try {
    if (deploy.repositoryId.toLowerCase() !== cfg.deployRepositoryId.toLowerCase()) return { ok: false, reason: 'deploy_repository' };
    if (deploy.sourceBranch !== 'refs/heads/main') return { ok: false, reason: 'deploy_branch' };
    if (mode === 'resourceTrigger' && (!triggered140Id || triggered140Id <= 0)) return { ok: false, reason: 'build140_unknown' };
    const receiptFiles = await containerArtifactFiles(api, projectName, deploy.id, 'deploy-receipt', ['deploy-receipt.json'], cfg.deployPipelineId);
    if (!receiptFiles) return { ok: false, reason: 'receipt_missing' };
    const receipt = parseReceipt(receiptFiles['deploy-receipt.json'] ?? '');
    if (!receipt) return { ok: false, reason: 'receipt_malformed' };
    if (receipt.deployBuildId !== deploy.id) return { ok: false, reason: 'receipt_deploy_run' };
    if (receipt.mode !== mode) return { ok: false, reason: 'receipt_mode' };
    if (mode === 'resourceTrigger' && receipt.build140 !== triggered140Id) return { ok: false, reason: 'build140_mismatch' };
    const build140Id = receipt.build140;
    // This is the only producer-run read; its facts are reused for the payload, so the run is never fetched twice.
    const b140 = o(await api.getBuildRaw(projectName, build140Id));
    if (num(o(b140.definition).id) !== cfg.producerPipelineId) return { ok: false, reason: 'producer_pipeline' };
    if (s(b140.status) !== 'completed' || s(b140.result) !== 'succeeded') return { ok: false, reason: 'producer_not_succeeded' };
    if (s(b140.sourceBranch) !== 'refs/heads/main') return { ok: false, reason: 'producer_branch' };
    if (s(o(b140.repository).id).toLowerCase() !== cfg.repositoryId.toLowerCase()) return { ok: false, reason: 'producer_repository' };
    if (s(b140.sourceVersion).toLowerCase() !== receipt.source) return { ok: false, reason: 'producer_commit' };
    const buildFinishTime = s(b140.finishTime);
    const prov = await containerArtifactFiles(api, projectName, build140Id, 'image-provenance', PROVENANCE_FILES, cfg.producerPipelineId);
    if (!prov) return { ok: false, reason: 'provenance_missing' };
    const at = receipt.image.lastIndexOf('@');
    if (at <= 0) return { ok: false, reason: 'receipt_image_format' };
    const p = parseProvenance(prov, { imageRepository: receipt.image.slice(0, at), commit: receipt.source, buildId: build140Id });
    if (!p.ok) return { ok: false, reason: `provenance_${p.reason}` };
    if (p.imageReference !== receipt.image) return { ok: false, reason: 'image_mismatch' };
    return { ok: true, digest: p.digest, imageReference: p.imageReference, sourceCommit: p.sourceCommit, buildId: build140Id, buildFinishTime, previousImage: receipt.previousImage, noop: receipt.noop };
  } catch {
    return { ok: false, reason: 'verification_unreadable' };
  }
}

const cap = (x: string, n: number): string => neutralize(x).slice(0, n);
const when = (iso: string): string => (iso && /^\d{4}-\d{2}-\d{2}T/.test(iso) ? `${cap(iso, 40)} UTC` : 'unknown time');
/** Markdown-safe inline code for provider free text: neutralised, escaped and bounded. */
const code = (x: string, n = 80): string => `\`${cap(x, n).replace(/[`\\[\]]/g, '')}\``;
/** Full-length inline code for values this plugin validated itself (image reference, digest, commit): escaped, not cut. */
const codeFull = (x: string): string => `\`${x.replace(/[`\\[\]]/g, '')}\``;
/** Run URL built only from validated numbers and the organisation/project config — never from provider-provided links. */
function runUrl(org: Config['organization'], projectName: string, buildId: number): string {
  const host = org.hostForm === 'visualstudio.com' ? `https://${org.name}.visualstudio.com` : `https://dev.azure.com/${org.name}`;
  return `${host}/${encodeURIComponent(projectName)}/_build/results?buildId=${buildId}&view=logs`;
}
/** Log deep link for one failed task, built from timeline record ids the provider returned (validated timeline-record ids only). */
const taskLogUrl = (org: Config['organization'], projectName: string, buildId: number, jobId: string, taskId: string): string =>
  `${runUrl(org, projectName, buildId)}&j=${jobId}&t=${taskId}`;
const link = (label: string, url: string): string => `- ${label}: <${url}>`;

const RECORD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface TimelineFacts { refused: boolean; tasks: Array<{ name: string; jobId: string | null; taskId: string | null }> }

/** The failed Task records of one run, with timeline record ids for the log deep links. A refused or empty timeline is reported, not assumed. */
export async function failedTasks(api: AdoApi, projectName: string, buildId: number): Promise<TimelineFacts> {
  try {
    const records = await api.buildTimeline(projectName, buildId);
    const tasks = records
      .filter((r) => r.type === 'Task' && (r.result === 'failed' || r.result === 'abandoned'))
      .map((r) => {
        const jobId = typeof r.parentId === 'string' && RECORD_ID.test(r.parentId) ? r.parentId : null;
        const taskId = typeof r.id === 'string' && RECORD_ID.test(r.id) ? r.id : null;
        return { name: s(r.name), jobId, taskId };
      })
      .filter((t) => t.name.length > 0);
    return { refused: false, tasks };
  } catch {
    return { refused: true, tasks: [] };
  }
}

/** The TechLead alert card (failed or partial run, or a deploy that failed verification). */
export function alertPayload(cfg: Config, projectName: string, reason: string, ev: { pipelineId: number; runId: number; result: string; sourceBranch: string; sourceCommit: string; finishTime: string }, timeline: TimelineFacts): { title: string; description: string } {
  const title = `KippiOwl ${ev.pipelineId} run ${ev.runId} ${cap(ev.result, 20)}`;
  const run = runUrl(cfg.organization, projectName, ev.runId);
  const taskLines = timeline.refused
    ? ['- Failed tasks: the run timeline could not be read; use the run link.']
    : timeline.tasks.length === 0
      ? ['- Failed tasks: the run timeline lists none; use the run link.']
      : timeline.tasks.slice(0, 5).map((t) => {
        const dest = t.jobId && t.taskId ? taskLogUrl(cfg.organization, projectName, ev.runId, t.jobId, t.taskId) : run;
        return `- Failed task: ${code(t.name, 100)} — <${dest}>`;
      });
  const description = [
    `**Azure DevOps pipeline run failed or could not be verified.**`,
    ``,
    `- Pipeline: ${ev.pipelineId}`,
    `- Result: ${code(ev.result)}`,
    `- Reason: ${code(reason)}`,
    `- Branch: ${code(ev.sourceBranch)}`,
    `- Source commit: ${/^[0-9a-f]{40}$/i.test(ev.sourceCommit) ? codeFull(ev.sourceCommit) : 'not a valid commit id'}`,
    `- Finished: ${when(ev.finishTime)}`,
    ...taskLines,
    link('Run', run),
    ``,
    `_Created automatically by the pipeline events notifier (ALRAA-3167)._`,
  ].join('\n');
  return { title, description };
}

/** The QA card for one verified staging deploy (ALRAA-3112 blockers-only line included). */
export function qaPayload(cfg: Config, pe: PipelineEventsConfig, projectName: string, v: Extract<VerifyResult, { ok: true }>, ev: { deployRunId: number; deployFinishTime: string; buildFinishTime: string; mode: 'resourceTrigger' | 'manual' }): { title: string; description: string } {
  const digest8 = v.digest.replace(/^sha256:/, '').slice(0, 8);
  const title = `Served QA: KippiOwl ${pe.producerPipelineId}#${v.buildId} ${digest8}`;
  const description = [
    `**A staging deploy passed automatic verification.** The deploy receipt, the producer run and the image provenance agree.`,
    ``,
    `- Image: ${codeFull(v.imageReference)}`,
    `- Digest: ${codeFull(v.digest)}`,
    `- Source commit: ${code(v.sourceCommit.slice(0, 12))} (${codeFull(v.sourceCommit)})`,
    `- Producer run: ${v.buildId} — <${runUrl(cfg.organization, projectName, v.buildId)}>, finished ${when(ev.buildFinishTime)}`,
    `- Deploy run: ${ev.deployRunId} — <${runUrl(cfg.organization, projectName, ev.deployRunId)}>, finished ${when(ev.deployFinishTime)}`,
    `- Trigger mode: ${code(ev.mode)}`,
    `- Previous image: ${v.previousImage ? code(v.previousImage, 300) : 'not recorded'}`,
    `- No-op deploy: ${v.noop == null ? 'not recorded' : v.noop ? 'yes' : 'no'}`,
    ``,
    `Retest on the blockers-only bar (ALRAA-3112) and close this issue with the outcome.`,
    ``,
    `_Created automatically by the pipeline events notifier (ALRAA-3167)._`,
  ].join('\n');
  return { title, description };
}
