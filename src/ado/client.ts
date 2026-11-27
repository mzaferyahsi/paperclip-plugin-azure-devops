// Azure DevOps REST client. Credentials are resolved per call batch, never logged, never persisted. The HTTP function is injected so
// production uses ctx.http.fetch (SSRF-pinned by the host) and tests use the in-process fake server.
import type { Config, IdentityConfig, Role, SecretRef } from '../config.ts';
import { RateGate } from './rate.ts';
import { neutralize } from '../sanitize.ts';
import { downloadBounded, DownloadRefused, type ResolvedAddress } from './download.ts';

/** Identity a client is bound to. `admin` is the optional platform administration identity; it is never a stored connection role. */
export type ClientRole = Role | 'admin';
export type FetchPort = (url: string, init?: RequestInit) => Promise<Response>;
export type SecretResolver = (ref: SecretRef, configPath: string) => Promise<string>;

export type AdoErrorCode = 'ado_auth' | 'not_found_or_forbidden' | 'ado_rate_limited' | 'ado_unavailable' | 'ado_conflict' | 'ado_bad_request' | 'ado_config';
export class AdoError extends Error {
  code: AdoErrorCode; status: number; retryAfterSeconds?: number;
  constructor(code: AdoErrorCode, status: number, message: string, retryAfterSeconds?: number) {
    super(message); this.code = code; this.status = status; this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** Thrown by a caller's `beforeSend` check (ALRAA-3117 iteration 4): the request was not sent, so the refusal is definite. */
export class SendRefused extends Error {
  readonly code: string;
  constructor(code: string) { super(code); this.code = code; }
}

const API = '7.1';
const ENTRA_SCOPE = '499b84ac-1321-427f-aa17-267ca6975798/.default';

interface CachedToken { value: string; expiresAt: number }

export interface ClientDeps {
  fetch: FetchPort; resolveSecret: SecretResolver; now?: () => number; sleep?: (ms: number) => Promise<void>;
  /** Override only in tests; production always talks to Microsoft hosts. */
  loginBase?: string; apiBase?: (cfg: Config) => string;
  /** Destination check for signed artifact downloads. Override only in tests; the default allows HTTPS on Azure artifact hosts only. */
  signedUrlGuard?: (url: URL) => void;
  /**
   * Binary-preserving transport for signed artifact downloads. The host RPC `fetch` decodes the whole body as UTF-8 and
   * reconstructs a Response from that string (protocol `http.fetch` returns `body: string`), which silently corrupts
   * binary archives — a deflated ZIP loses bytes and becomes unreadable. The plugin SDK documents standard Node
   * `fetch` as a supported direct transport, but it resolves DNS itself, pins nothing and has no deadline, so the
   * production default is the plugin's own Node transport (`downloadBounded`): explicit public-address validation,
   * connection pinning to the validated addresses, an end-to-end deadline, the real streamed bytes and the byte cap
   * enforced on the true stream with the body cancelled on refusal. Only the download uses it: API calls keep the
   * host-pinned transport. `binaryFetch` remains as a test seam.
   */
  binaryFetch?: FetchPort;
  /** Hostname resolution seam for the default download transport. Default: DNS lookup of all addresses. */
  resolveHost?: (host: string) => Promise<ResolvedAddress[]>;
  /** Address validation seam for the default download transport. Default: public addresses only. */
  validateAddresses?: (host: string, addresses: ResolvedAddress[]) => ResolvedAddress[];
  /** End-to-end download deadline. Default 60s. */
  downloadDeadlineMs?: number;
}

export class AdoClient {
  readonly gate: RateGate;
  private token: CachedToken | null = null;
  private pat: CachedToken | null = null;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  readonly role: ClientRole;
  /** `identities`: org-level identities host (vssps) instead of the organization host. */
  private readonly host: 'org' | 'identities';
  private readonly cfg: Config;
  private readonly deps: ClientDeps;
  constructor(role: ClientRole, cfg: Config, deps: ClientDeps, gate?: RateGate, host: 'org' | 'identities' = 'org') {
    this.role = role; this.host = host; this.cfg = cfg; this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.gate = gate ?? new RateGate(this.now);
  }
  private get identity(): IdentityConfig {
    const id = this.cfg.identities[this.role];
    if (!id) throw new AdoError('ado_config', 0, `${this.role}: no identity is configured (identities.${this.role})`);
    return id;
  }
  get orgBase(): string {
    if (this.deps.apiBase) return this.deps.apiBase(this.cfg);
    const { name, hostForm } = this.cfg.organization;
    if (this.host === 'identities') return hostForm === 'visualstudio.com' ? `https://${name}.vssps.visualstudio.com` : `https://vssps.dev.azure.com/${name}`;
    return hostForm === 'visualstudio.com' ? `https://${name}.visualstudio.com` : `https://dev.azure.com/${name}`;
  }

  private async authHeader(): Promise<string> {
    const id = this.identity;
    if (id.kind === 'pat') {
      if (!id.patRef) throw new AdoError('ado_config', 0, `${this.role}: no PAT configured`);
      // The host allows 30 secret resolutions a minute per company: keep the PAT in memory for five minutes, drop it on a rejection.
      if (!this.pat || this.pat.expiresAt <= this.now()) this.pat = { value: await this.secret(id.patRef, `identities.${this.role}.patRef`), expiresAt: this.now() + 300_000 };
      return 'Basic ' + Buffer.from(`:${this.pat.value}`).toString('base64');
    }
    if (this.token && this.token.expiresAt - this.now() > 300_000) return `Bearer ${this.token.value}`;
    if (!id.tenantId || !id.clientSecretRef || (!id.clientId && !id.clientIdRef)) throw new AdoError('ado_config', 0, `${this.role}: Entra identity is incomplete`);
    // The client id may live in a Paperclip secret; it is read together with the client secret, once per token lifetime.
    const clientId = id.clientId ?? (await this.secret(id.clientIdRef!, `identities.${this.role}.clientIdRef`)).trim();
    const secretValue = await this.secret(id.clientSecretRef, `identities.${this.role}.clientSecretRef`);
    const loginBase = this.deps.loginBase ?? 'https://login.microsoftonline.com';
    const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: secretValue, scope: id.tokenScope ?? ENTRA_SCOPE });
    const res = await this.deps.fetch(`${loginBase}/${id.tenantId}/oauth2/v2.0/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: body.toString() });
    if (!res.ok) {
      const code = res.status >= 500 ? 'ado_unavailable' : 'ado_auth';
      throw new AdoError(code, res.status, `${this.role}: Entra token request failed (HTTP ${res.status})`);
    }
    const json = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!json.access_token) throw new AdoError('ado_auth', 401, `${this.role}: Entra token response had no access token`);
    this.token = { value: json.access_token, expiresAt: this.now() + (json.expires_in ?? 3600) * 1000 };
    return `Bearer ${this.token.value}`;
  }

  /** A fresh-enough access token for git over HTTPS (Entra) or the PAT. Callers must treat it as a credential: never log or return it to an agent as tool output. */
  async accessToken(): Promise<{ token: string; expiresAt: number | null }> {
    const header = await this.authHeader();
    if (header.startsWith('Bearer ')) return { token: header.slice(7), expiresAt: this.token?.expiresAt ?? null };
    return { token: Buffer.from(header.slice(6), 'base64').toString().slice(1), expiresAt: this.pat?.expiresAt ?? null };
  }

  invalidateToken(): void { this.token = null; this.pat = null; }

  /** Secret resolution can fail for reasons that are not Azure DevOps errors (host rate limit, deleted secret): map them so callers back off or fail over. */
  private async secret(ref: SecretRef, path: string): Promise<string> {
    try {
      const v = await this.deps.resolveSecret(ref, path);
      if (!v) throw new AdoError('ado_config', 0, `${this.role}: the configured secret is empty`);
      return v;
    } catch (e) {
      if (e instanceof AdoError) throw e;
      if (/rate.?limit/i.test(String((e as Error)?.name) + String((e as Error)?.message))) { this.gate.park(60); throw new AdoError('ado_rate_limited', 429, `${this.role}: the host limited secret reads`, 60); }
      throw new AdoError('ado_config', 0, `${this.role}: the configured secret could not be read`);
    }
  }

  /**
   * One REST call. Retries only idempotent transient failures, at most twice, honouring Retry-After.
   * `noRetry` turns every transport retry off: a caller that writes state (the automatic reviewer vote) must re-read and reconcile itself.
   */
  async request<T = unknown>(method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', path: string, opts: { query?: Record<string, string | number | boolean | undefined>; body?: unknown; contentType?: string; apiVersion?: string; project?: string; etag?: string; allowNotModified?: boolean; baseUrl?: string; raw?: boolean; accept?: string; noRetry?: boolean; beforeSend?: () => Promise<void>; bytes?: boolean } = {}): Promise<{ status: number; data: T; etag: string | null; headers: Headers }> {
    const parked = this.gate.parkedSeconds();
    if (parked > 0) throw new AdoError('ado_rate_limited', 429, `identity ${this.role} is parked`, parked);
    const base = opts.baseUrl ?? this.orgBase;
    // An absolute `baseUrl` (a signed artifact URL) is used exactly as given; otherwise the org/project/_apis shape applies.
    const url = opts.baseUrl ? new URL(base) : new URL(`${base}${opts.project ? '/' + encodeURIComponent(opts.project) : ''}/_apis/${path.replace(/^\/+/, '')}`);
    for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
    if (!url.searchParams.has('api-version')) url.searchParams.set('api-version', opts.apiVersion ?? API);
    const retryable = (method === 'GET' || method === 'PUT' || method === 'DELETE') && opts.noRetry !== true;
    let attempt = 0;
    for (;;) {
      attempt++;
      const headers: Record<string, string> = { authorization: await this.authHeader(), accept: opts.accept ?? 'application/json' };
      if (opts.body !== undefined) headers['content-type'] = opts.contentType ?? 'application/json';
      if (opts.etag) headers['if-none-match'] = opts.etag;
      // The last check before the request leaves. Credential resolution above can wait, so a caller's authority is checked again here. A throw means nothing was sent.
      if (opts.beforeSend) await opts.beforeSend();
      let res: Response;
      try {
        res = await this.deps.fetch(url.toString(), { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body), redirect: 'manual' });
      } catch (e) {
        if (retryable && attempt <= 2) { await this.sleep(300 * attempt); continue; }
        throw new AdoError('ado_unavailable', 0, this.role === 'admin' ? 'admin: network request failed' : `network error: ${(e as Error).name}`);
      }
      this.gate.record(res.headers);
      if (res.status === 304 && opts.allowNotModified) return { status: 304, data: undefined as T, etag: opts.etag ?? null, headers: res.headers };
      // ADO answers a bad credential with 401, or with a 203/302 sign-in page. Never follow it.
      if (res.status === 401 || res.status === 203 || res.status === 302 || (!opts.raw && (res.headers.get('content-type') ?? '').includes('text/html'))) {
        if (this.identity.kind === 'entra') this.invalidateToken();
        throw new AdoError('ado_auth', 401, `${this.role}: Azure DevOps rejected the credential`);
      }
      if (res.status === 429) {
        const ra = Number(res.headers.get('retry-after')) || 30;
        this.gate.park(ra);
        if (retryable && attempt <= 2 && ra <= 5) { await this.sleep(ra * 1000); continue; }
        throw new AdoError('ado_rate_limited', 429, 'Azure DevOps rate limit reached', ra);
      }
      if (res.status >= 500 || res.status === 408) {
        if (retryable && attempt <= 2) { await this.sleep(400 * attempt); continue; }
        throw new AdoError('ado_unavailable', res.status, `Azure DevOps returned HTTP ${res.status}`);
      }
      let text: string | null = null;
      let data: unknown = undefined;
      if (opts.bytes) data = Buffer.from(await res.arrayBuffer());
      else { text = await res.text(); if (opts.raw) data = text; else if (text) { try { data = JSON.parse(text); } catch { data = undefined; } } }
      if (this.role === 'admin' && res.status >= 400) {
        const code = res.status === 403 || res.status === 404 ? 'not_found_or_forbidden' : res.status === 409 ? 'ado_conflict' : 'ado_bad_request';
        throw new AdoError(code, res.status, `admin: Azure DevOps returned HTTP ${res.status}`);
      }
      if (res.status === 403) throw new AdoError('not_found_or_forbidden', 403, adoMessage(data, 'forbidden'));
      if (res.status === 404) throw new AdoError('not_found_or_forbidden', 404, adoMessage(data, 'not found'));
      if (res.status === 409) throw new AdoError('ado_conflict', 409, adoMessage(data, 'conflict'));
      if (res.status >= 400) throw new AdoError('ado_bad_request', res.status, adoMessage(data, `HTTP ${res.status}`));
      return { status: res.status, data: data as T, etag: res.headers.get('etag'), headers: res.headers };
    }
  }

  async get<T = unknown>(path: string, query?: Record<string, string | number | boolean | undefined>, project?: string, extra: { apiVersion?: string; etag?: string } = {}): Promise<T> {
    return (await this.request<T>('GET', path, { query, project, ...extra })).data;
  }

  /**
   * Credential-free download of a signed artifact URL. Azure documents signed content as temporary anonymous access, so this
   * deliberately never sends the identity's PAT or bearer token, and never goes through `request` (which always authorizes).
   * The destination must be HTTPS on an expected Azure artifact host (the default guard; tests may inject their own), the URL
   * is used exactly as given (the signature lives in its query), redirects are refused, and the body is bounded while it
   * streams — an oversized response is refused before it is ever fully buffered, and the body is cancelled on every
   * refusal. With no injected `binaryFetch`, the production default is `downloadBounded` (Node's own HTTP stack):
   * it validates that the hostname resolves to public addresses only, pins the connection to the validated addresses
   * (the socket's DNS lookup cannot land anywhere else), and enforces an end-to-end deadline so a slow response under
   * the byte cap can never stall the inbox drain.
   */
  async downloadAnonymous(url: string, maxBytes: number): Promise<Buffer> {
    // The URL guard runs for every transport: the destination must be HTTPS on an expected Azure artifact host.
    let guardUrl: URL;
    try { guardUrl = new URL(url); } catch { throw new SendRefused('signed_url_malformed'); }
    (this.deps.signedUrlGuard ?? defaultSignedUrlGuard)(guardUrl);
    if (this.deps.binaryFetch) return await this.fetchAnonymous(guardUrl.toString(), maxBytes);
    try {
      return await downloadBounded(url, { maxBytes, deadlineMs: this.deps.downloadDeadlineMs, resolveHost: this.deps.resolveHost, validateAddresses: this.deps.validateAddresses });
    } catch (e) {
      if (e instanceof DownloadRefused) {
        if (e.code === 'signed_download_too_large') throw new SendRefused('signed_download_too_large');
        if (e.code === 'signed_url_malformed') throw new SendRefused('signed_url_malformed');
        if (e.code === 'signed_host_resolves_privately' || e.code === 'signed_url_unexpected_destination') throw new SendRefused(e.code);
        if (e.code === 'signed_url_redirect') throw new AdoError('not_found_or_forbidden', e.status ?? 302, 'signed artifact download was redirected to an unexpected destination');
        if (e.code === 'signed_download_status') throw new AdoError('ado_unavailable', e.status ?? 0, `signed artifact download returned HTTP ${e.status ?? 0}`);
        throw new AdoError('ado_unavailable', 0, 'signed artifact download failed');
      }
      throw e;
    }
  }

  /** Test-seam path: an injected `binaryFetch` behaves like a fetch with redirect refusal and a stream byte cap. */
  private async fetchAnonymous(url: string, maxBytes: number): Promise<Buffer> {
    let parsed: URL;
    try { parsed = new URL(url); } catch { throw new SendRefused('signed_url_malformed'); }
    let res: Response;
    try {
      // No authorization header by construction: the headers object below never receives a credential.
      res = await this.deps.binaryFetch!(parsed.toString(), { method: 'GET', headers: { accept: 'application/zip' }, redirect: 'manual' });
    } catch { throw new AdoError('ado_unavailable', 0, 'signed artifact download failed'); }
    // Cancel the body on every early refusal (review 5): the socket must never keep draining a refused response.
    if (res.status >= 300 && res.status < 400) { void res.body?.cancel().catch(() => {}); throw new AdoError('not_found_or_forbidden', res.status, 'signed artifact download was redirected to an unexpected destination'); }
    if (res.status !== 200) { void res.body?.cancel().catch(() => {}); throw new AdoError('ado_unavailable', res.status, `signed artifact download returned HTTP ${res.status}`); }
    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) { void res.body?.cancel().catch(() => {}); throw new SendRefused('signed_download_too_large'); }
    const reader = res.body?.getReader();
    if (!reader) {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > maxBytes) throw new SendRefused('signed_download_too_large');
      return buf;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) { void reader.cancel().catch(() => {}); throw new SendRefused('signed_download_too_large'); }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  }
}

/** The production destination check: HTTPS only, and only hosts Azure serves artifacts from. */
export function defaultSignedUrlGuard(url: URL): void {
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || !(host === 'dev.azure.com' || host.endsWith('.visualstudio.com') || host.endsWith('.azureedge.net'))) throw new SendRefused('signed_url_unexpected_destination');
}

/** ADO error bodies carry `message`. It is untrusted text: cap it and neutralise instruction-like spans. */
function adoMessage(data: unknown, fallback: string): string {
  const m = data && typeof data === 'object' ? (data as { message?: unknown }).message : undefined;
  return typeof m === 'string' && m ? neutralize(m.replace(/\s+/g, ' ').slice(0, 300)) : fallback;
}
