// Bounded, pinned, deadline-bound download of signed artifact URLs over Node's own HTTP stack.
//
// Why not `fetch` for the default transport (ALRAA-3167 review 5): plain `fetch` resolves DNS itself, keeps no pin
// between the validated name and the socket, and has no end-to-end deadline — a hostname that is allowed by the URL
// guard but resolves to a private address could reach an internal HTTPS service, and a slow response under the byte
// cap could stall the sequential inbox drain indefinitely. This transport:
//   1. resolves the hostname explicitly and keeps only public addresses (loopback/private/link-local ranges refused),
//   2. pins the connection: the socket's `lookup` is replaced so it can only return the validated addresses — the
//      connection cannot land anywhere the validation did not approve,
//   3. enforces an end-to-end deadline (whole request incl. body; default 60s, aborting the socket),
//   4. streams the real bytes (no UTF-8 round-trip, review 4) under the caller's byte cap, and destroys the response
//      on an early status or size refusal so the socket is never left draining.
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import net from 'node:net';

export interface ResolvedAddress { address: string; family: number }

/** A transport-level refusal: nothing was sent, or the response was destroyed before it completed. */
export class DownloadRefused extends Error {
  readonly code: string;
  readonly status?: number;
  constructor(code: string, status?: number) { super(code); this.code = code; this.status = status; }
}

export interface DownloadOptions {
  maxBytes: number;
  /** End-to-end deadline for the whole download, milliseconds. Default 60_000. */
  deadlineMs?: number;
  /** Hostname resolution. Default: DNS lookup of all addresses (IPv4 + IPv6). Tests may inject. */
  resolveHost?: (host: string) => Promise<ResolvedAddress[]>;
  /** Address validation; returns the addresses the connection may use. Default: public addresses only. Tests may inject. */
  validateAddresses?: (host: string, addresses: ResolvedAddress[]) => ResolvedAddress[];
}

const DEFAULT_DEADLINE_MS = 60_000;

const defaultResolveHost = (host: string): Promise<ResolvedAddress[]> =>
  new Promise((resolve, reject) => dns.lookup(host, { all: true, verbatim: true }, (err, addrs) => {
    if (err) reject(new DownloadRefused('signed_host_unresolvable'));
    else resolve((addrs as Array<{ address: string; family: number }>).map((a) => ({ address: a.address, family: a.family })));
  }));

const v4Private = (a: string): boolean => {
  const o = a.split('.').map(Number);
  if (o.length !== 4 || o.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [p, q, r, s] = o as [number, number, number, number];
  return p === 0 || p === 10 || p === 127 || (p === 100 && q >= 64 && q <= 127)
    || (p === 169 && q === 254) || (p === 172 && q >= 16 && q <= 31)
    || (p === 192 && ((q === 168) || (q === 0 && (r === 0 || r === 2))))
    || (p === 198 && (q === 18 || q === 19 || (q === 51 && r === 100)))
    || (p === 203 && q === 0 && r === 113)
    || p >= 224;
};
const v6Private = (a: string): boolean => {
  const s = a.toLowerCase();
  // Any non-dotted `::ffff:0:0/96` or NAT64 `64:ff9b::/96` remainder is IPv4-mapped too: refuse it rather than parse it.
  return s === '::' || s === '::1' || s.startsWith('fc') || s.startsWith('fd')
    || s.startsWith('fe8') || s.startsWith('fe9') || s.startsWith('fea') || s.startsWith('feb')
    || s.startsWith('ff') || s.startsWith('100:') || s.startsWith('2001:db8')
    || s.startsWith('::ffff:') || s.startsWith('64:ff9b:');
};
/** Normalizes a resolved address so the public-address policy always sees the effective destination (review 6):
 * every IPv4-mapped IPv6 form (`::ffff:a.b.c.d`, and NAT64 `64:ff9b::a.b.c.d`) becomes the plain IPv4 address,
 * so shared/`0`/documentation IPv4 space hidden inside those forms is still refused. */
export function normalizeAddress(a: ResolvedAddress): ResolvedAddress {
  if (a.family !== 6) return a;
  const m = /^(?:::ffff:|64:ff9b::|::ffff:0:0:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(a.address.toLowerCase());
  return m ? { address: m[1]!, family: 4 } : a;
}
const isPrivate = (a: ResolvedAddress): boolean => {
  const n = normalizeAddress(a);
  return n.family === 6 ? v6Private(n.address) : net.isIPv4(n.address) ? v4Private(n.address) : true;
};

/** The default address validation: only public addresses may be contacted; a name resolving entirely privately is refused. */
export function defaultValidateAddresses(host: string, addresses: ResolvedAddress[]): ResolvedAddress[] {
  const pub = addresses.map(normalizeAddress).filter((a) => !isPrivate(a));
  if (pub.length === 0) throw new DownloadRefused('signed_host_resolves_privately');
  return pub;
}

/** Download `url` with the guarantees listed at the top of this file. Throws `DownloadRefused`; never sends credentials. */
export async function downloadBounded(url: string, opts: DownloadOptions): Promise<Buffer> {
  let parsed: URL;
  try { parsed = new URL(url); } catch { throw new DownloadRefused('signed_url_malformed'); }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new DownloadRefused('signed_url_unexpected_destination');
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  const deadlineMs = opts.deadlineMs ?? DEFAULT_DEADLINE_MS;
  const mod = parsed.protocol === 'https:' ? https : http;
  return await new Promise<Buffer>((resolve, reject) => {
    let settled = false;
    let req: http.ClientRequest | undefined;
    const done = (err: unknown, buf?: Buffer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      err ? reject(err) : resolve(buf!);
    };
    // End-to-end deadline (review 6): started BEFORE DNS resolution, so an unresponsive resolver cannot hold the
    // drain past the configured limit either. Destroying the socket also cancels any pending body.
    const timer = setTimeout(() => { req?.destroy(); done(new DownloadRefused('signed_download_deadline')); }, deadlineMs);
    timer.unref?.();
    // Connection pinning: the socket's lookup may only ever answer with a validated address for this exact host.
    // Node may ask with `{ all: true }` (autoSelectFamily): answer with the validated list either way.
    const lookup = (hostname: string, o: { all?: boolean }, cb: (err: NodeJS.ErrnoException | null, address: string | Array<{ address: string; family: number }>, family?: number) => void) => {
      if (hostname !== host || pinned.length === 0) return cb(new Error(`pinned lookup refused ${hostname}`) as NodeJS.ErrnoException, '');
      const list = pinned.map((a) => ({ address: a.address, family: a.family }));
      if (o?.all) return process.nextTick(() => cb(null, list));
      const first = list[0]!;
      process.nextTick(() => cb(null, first.address, first.family));
    };
    let pinned: ResolvedAddress[] = [];
    void (async () => {
      try {
        const literal = net.isIP(host) ? [{ address: host, family: host.includes(':') ? 6 : 4 }] : await (opts.resolveHost ?? defaultResolveHost)(host);
        // A resolver result that arrives after the deadline must never open a connection.
        if (settled) return;
        pinned = (opts.validateAddresses ?? defaultValidateAddresses)(host, literal);
        req = mod.get(parsed, { headers: { accept: 'application/zip' }, lookup, agent: false } as http.RequestOptions, (res) => {
          const status = res.statusCode ?? 0;
          const bail = (err: DownloadRefused) => { res.destroy(); req?.destroy(); done(err); };
          if (status >= 300 && status < 400) return bail(new DownloadRefused('signed_url_redirect', status));
          if (status !== 200) return bail(new DownloadRefused('signed_download_status', status));
          const declared = Number(res.headers['content-length']);
          if (Number.isFinite(declared) && declared > opts.maxBytes) return bail(new DownloadRefused('signed_download_too_large'));
          const chunks: Buffer[] = [];
          let total = 0;
          res.on('data', (c: Buffer) => {
            total += c.byteLength;
            if (total > opts.maxBytes) { bail(new DownloadRefused('signed_download_too_large')); return; }
            chunks.push(Buffer.from(c));
          });
          res.on('end', () => done(null, Buffer.concat(chunks)));
          res.on('error', () => done(new DownloadRefused('signed_download_failed')));
        });
        req.on('error', () => done(new DownloadRefused('signed_download_failed')));
      } catch (e) { done(e); }
    })();
  });
}
