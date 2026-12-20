import { lookup } from 'node:dns/promises';
import axios from 'axios';
import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { currentTrace } from '../trace/traceContext.js';

const MAX_BYTES = 25 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const TIMEOUT_MS = 30_000;
const TOO_LARGE = `Attachment exceeds size limit (${MAX_BYTES / 1024 / 1024} MB)`;
export type Address = { address: string; family: 4 | 6 };
type Response = { status: number; location?: string; encoding?: string; contentType?: string; body: Buffer };
type Dependencies = {
  resolve: (hostname: string) => Promise<Address[]>;
  request: (url: URL, authorization: string | undefined, address: Address | undefined, remainingMs: number) => Promise<Response>;
};

const blocked = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4]
] as Array<[string, number]>) blocked.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [['2001:db8::', 32], ['2001::', 23], ['2002::', 16], ['3fff::', 20]] as Array<[string, number]>) blocked.addSubnet(address, prefix, 'ipv6');

/** Returns true when `address` is a globally routable unicast IP of the expected family. */
export function publicAddress(address: Address): boolean {
  if (isIP(address.address) !== address.family) return false;
  if (address.family === 4) return !blocked.check(address.address, 'ipv4');
  // Only globally allocated unicast; this also rejects mapped IPv4, ULA and link-local.
  const first = parseInt(address.address.split(':')[0] || '0', 16);
  return first >= 0x2000 && first <= 0x3fff && !blocked.check(address.address, 'ipv6');
}

function approvedHost(url: URL, provider: 'jira' | 'fresh', base: URL): boolean {
  const host = url.hostname;
  if (provider === 'jira') return host === 'api.media.atlassian.com' || host === 'media.atlassian.com';
  // Freshservice's documented legacy S3 URLs use these specific provider buckets.
  // Modern Freshworks links include a tenant plus a regional `*-attachments` host;
  // retain the one-label legacy `*attachment` hostname as well.
  const legacyAttachmentHost = /^[a-z0-9-]*attachment\.(?:freshservice|freshdesk)\.com$/;
  const regionalAttachmentHost = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?-attachments\.(?:freshservice|freshdesk)\.com$/;
  // Freshdesk also uses <tenant>.attachments-<region>.freshdesk.com for signed attachment URLs.
  const freshdeskCdn = host.match(/^([a-z0-9-]+)\.attachments-[a-z0-9]+\.freshdesk\.com$/);
  const sameTenantFreshdeskCdn = freshdeskCdn && base.hostname === `${freshdeskCdn[1]}.freshdesk.com`;
  // Path-style S3 only (global or regional endpoint, no virtual-hosted/dualstack). Freshdesk ticket-level
  // attachments use s3.<region>.amazonaws.com/euc-cdn.freshdesk.com/... S3 bucket names are first-come and
  // unverified, so only known Freshworks data-center prefixes are accepted, never an arbitrary `*-cdn.` bucket.
  const s3Host = /^s3(?:\.[a-z]{2}(?:-[a-z]+)+-\d)?\.amazonaws\.com$/;
  const s3BucketPath = /^\/(?:cdn\.(?:freshservice|freshgenie|freshdesk)\.com|(?:euc|ind|aus|mec)-cdn\.(?:freshservice|freshdesk)\.com)\/data\/helpdesk\/attachments\//;
  return host === 'cdn.freshdesk.com' || legacyAttachmentHost.test(host) || regionalAttachmentHost.test(host) ||
    Boolean(sameTenantFreshdeskCdn) ||
    (s3Host.test(host) && !/%(?:2f|5c|2e|25)/i.test(url.pathname) && s3BucketPath.test(url.pathname));
}

/**
 * Image and attachment URLs can come from ticket content written by a requester, so a credentialed
 * same-origin request may reach only documented provider attachment download endpoints.
 * https://api.freshservice.com/#download_attachment — Freshdesk documents DELETE only at this path.
 */
function credentialedPathAllowed(
  url: URL,
  raw: string,
  provider: 'jira' | 'fresh',
  platform?: 'freshservice' | 'freshdesk',
  base?: URL
): boolean {
  // Inspect the original reference: URL parsing normalizes dot segments and can hide traversal.
  const absolute = raw.match(/^https?:\/\/[^/?#]+(\/.*)$/i);
  const rawPath = absolute ? absolute[1] : raw;
  if (rawPath !== url.pathname) return false;
  if (provider === 'fresh') {
    if (platform !== 'freshservice') return false;
    return /^\/api\/v2\/attachments\/[1-9][0-9]*$/.test(rawPath);
  }
  if (/%(?:2e|2f|5c|25)/i.test(rawPath) || rawPath.includes('//')) return false;
  if (rawPath.split('/').some(segment => segment === '.' || segment === '..')) return false;
  const basePath = base ? base.pathname.replace(/\/+$/, '') : '';
  // The Atlassian API gateway serves every tenant on one origin: the credential may only reach this tenant's prefix.
  if (base?.hostname === 'api.atlassian.com' && !(basePath && rawPath.startsWith(`${basePath}/`))) return false;
  const candidate = basePath && rawPath.startsWith(`${basePath}/`) ? rawPath.slice(basePath.length) : rawPath;
  return /^\/rest\/api\/(?:2|3|latest)\/attachment\/content\/[1-9][0-9]*$/.test(candidate) ||
    /^\/secure\/attachment\/[1-9][0-9]*\/[^/?#]+$/.test(candidate) ||
    /^\/wiki\/download\/(?:attachments|thumbnails)\/[1-9][0-9]*\/[^/?#]+$/.test(candidate);
}

/**
 * Freshdesk inline (native editor) image URLs are `<cdn>/inline/attachment?token=<JWT>`, which bounce through
 * the tenant origin at exactly this path before reaching the signed attachment host. The token is the
 * capability, so this hop is treated as an uncredentialed public request (DNS-pinned, no Authorization).
 * Only Freshworks SaaS hosts over default-port HTTPS qualify; the raw reference must equal the path so
 * dot segments, encodings and `//` cannot normalize into it.
 */
function freshInlineTokenHop(url: URL, raw: string, provider: 'jira' | 'fresh', base: URL): boolean {
  if (provider !== 'fresh' || url.origin !== base.origin) return false;
  if (url.protocol !== 'https:' || url.port || url.username || url.password) return false;
  if (!/\.(?:freshdesk|freshservice)\.com$/.test(url.hostname)) return false;
  const absolute = raw.match(/^https?:\/\/[^/?#]+(\/.*)$/i);
  const rawPath = (absolute ? absolute[1] : raw).split(/[?#]/)[0];
  return rawPath === '/inline/attachment' && url.pathname === '/inline/attachment';
}

/** Node can request either one address or an array, depending on auto-family selection. */
export function pinnedLookup(address: Address) {
  return (_hostname: string, options: { all?: boolean }, callback: (...args: any[]) => void) => {
    if (options.all) callback(null, [address]);
    else callback(null, address.address, address.family);
  };
}

const defaultDependencies: Dependencies = {
  resolve: async hostname => (await lookup(hostname, { all: true, verbatim: true })).map(a => ({ address: a.address, family: a.family as 4 | 6 })),
  request: async (url, authorization, address, remainingMs) => {
    const agentOptions = address ? { family: address.family, lookup: pinnedLookup(address) } : {};
    const httpAgent = new HttpAgent(agentOptions);
    const httpsAgent = new HttpsAgent(agentOptions);
    try {
      const result = await axios.get(url.toString(), {
        headers: { ...(authorization ? { Authorization: authorization } : {}), 'Accept-Encoding': 'identity' },
        httpAgent, httpsAgent, proxy: false, maxRedirects: 0, decompress: false,
        responseType: 'arraybuffer', maxContentLength: MAX_BYTES, maxBodyLength: MAX_BYTES,
        validateStatus: () => true, timeout: remainingMs, signal: AbortSignal.timeout(remainingMs)
      });
      const location = result.headers.location;
      const encoding = result.headers['content-encoding'];
      const contentType = result.headers['content-type'];
      return { status: result.status, location: typeof location === 'string' ? location : undefined,
        encoding: typeof encoding === 'string' ? encoding : undefined,
        contentType: typeof contentType === 'string' ? contentType : undefined, body: Buffer.from(result.data) };
    } catch (err) {
      // axios stops reading at the cap with a plain error; only its message tells it from a transport failure.
      if (err instanceof Error && err.message.startsWith('maxContentLength size of')) throw new Error(TOO_LARGE);
      throw err;
    } finally {
      httpAgent.destroy();
      httpsAgent.destroy();
    }
  }
};

/** Resolve `hostname` and fail unless every returned address is globally routable. */
export async function resolvePublicAddress(
  hostname: string,
  options: { resolve?: (hostname: string) => Promise<Address[]>; timeoutMs?: number } = {}
): Promise<Address> {
  const resolve = options.resolve ?? defaultDependencies.resolve;
  let addresses: Address[];
  let timer: NodeJS.Timeout | undefined;
  try {
    if (options.timeoutMs !== undefined) {
      if (options.timeoutMs <= 0) throw new Error('DNS resolution timed out');
      addresses = await Promise.race([
        resolve(hostname),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('DNS resolution timed out')), options.timeoutMs); })
      ]);
    } else {
      addresses = await resolve(hostname);
    }
  } catch (err) {
    if (err instanceof Error && err.message === 'DNS resolution timed out') throw err;
    throw new Error('DNS resolution failed');
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (!addresses.length || addresses.some(a => !publicAddress(a))) throw new Error('DNS address rejected');
  return addresses[0];
}

const POLICY_REJECTIONS = new Set(['Attachment URL rejected', 'Attachment host rejected', 'Attachment redirect rejected', 'Invalid attachment URL']);

/** True for errors thrown by the URL policy checks, which never fetch content (as opposed to transient download failures). */
export function isAttachmentPolicyRejection(err: unknown): boolean {
  return err instanceof Error && POLICY_REJECTIONS.has(err.message);
}

/** Throws the size-limit error for a file whose provider metadata already says it is over the cap, before any request. */
export function assertAttachmentSize(size: unknown): void {
  if (Number(size) > MAX_BYTES) throw new Error(TOO_LARGE);
}

/**
 * True when a file is over a size limit, so repeating the transfer cannot succeed: the download cap, or a provider that
 * refused the upload (HTTP 413, or HTTP 400 with the Freshworks error code `invalid_size`; Project Pitfalls §44).
 */
export function isAttachmentTooLarge(err: unknown): boolean {
  if (err instanceof Error && err.message === TOO_LARGE) return true;
  const response = (err as any)?.response;
  return response?.status === 413 || (response?.status === 400 && Array.isArray(response.data?.errors) &&
    response.data.errors.some((item: any) => item?.code === 'invalid_size'));
}

type DownloadOptions = {
  url: string; baseUrl: string; authorization: string; provider: 'jira' | 'fresh';
  freshPlatform?: 'freshservice' | 'freshdesk'; allowCredentialed?: boolean; dependencies?: Dependencies;
};
/** What a traced download reports besides its outcome; never a URL beyond its host, a header or the body. */
type DownloadProgress = { redirects: number; host: string; contentType?: string };

/**
 * Download an attachment without disclosing credentials or allowing external DNS rebinding. Inside a debug trace it
 * records the host, size, content type, redirect hops and the reason of a failure, never the URL, a header or the file.
 */
export async function downloadAttachment(options: DownloadOptions): Promise<Buffer> {
  const trace = currentTrace();
  if (!trace) return fetchAttachment(options);
  const progress: DownloadProgress = { redirects: 0, host: '' };
  try { progress.host = new URL(options.url, options.baseUrl).hostname; } catch { /* an invalid URL is reported below */ }
  trace.debug(`Attachment download (${options.provider}) from ${progress.host || 'an invalid URL'}`);
  try {
    const body = await fetchAttachment(options, progress);
    trace.info(`Attachment downloaded (${options.provider}): ${body.length} bytes`, {
      bytes: body.length, contentType: progress.contentType ?? null, redirects: progress.redirects, finalHost: progress.host
    });
    return body;
  } catch (err) {
    const reason = isAttachmentTooLarge(err) ? 'TOO_LARGE' : isAttachmentPolicyRejection(err) ? 'POLICY_REJECTED' : 'FAILED';
    // The messages are this module's fixed texts (a provider error is replaced before it gets here).
    trace.warn(`Attachment download failed (${options.provider}): ${reason}`, {
      reason, message: err instanceof Error ? err.message : 'error', redirects: progress.redirects, host: progress.host
    });
    throw err;
  }
}

async function fetchAttachment(options: DownloadOptions, progress?: DownloadProgress): Promise<Buffer> {
  const deps = options.dependencies ?? defaultDependencies;
  const deadline = Date.now() + TIMEOUT_MS;
  let base: URL; let url: URL;
  try { if (options.url.includes('\\')) throw new Error(); base = new URL(options.baseUrl); url = new URL(options.url, base); }
  catch { throw new Error('Invalid attachment URL'); }
  let raw = options.url;
  let leftProviderOrigin = false;
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    if (url.username || url.password || !['http:', 'https:'].includes(url.protocol)) throw new Error('Attachment URL rejected');
    const sameOrigin = url.origin === base.origin;
    const inlineHop = freshInlineTokenHop(url, raw, options.provider, base);
    if (sameOrigin && !inlineHop && options.allowCredentialed === false) throw new Error('Attachment URL rejected');
    if (sameOrigin && !inlineHop && leftProviderOrigin) throw new Error('Attachment redirect rejected');
    if (sameOrigin && !inlineHop && !credentialedPathAllowed(url, raw, options.provider, options.freshPlatform, base)) throw new Error('Attachment URL rejected');
    if (!sameOrigin && (url.protocol !== 'https:' || url.port || !approvedHost(url, options.provider, base))) throw new Error('Attachment host rejected');
    if (!sameOrigin) leftProviderOrigin = true;
    if (progress) { progress.redirects = redirects; progress.host = url.hostname; }
    let address: Address | undefined;
    if (!sameOrigin || inlineHop) {
      const dnsTime = deadline - Date.now();
      if (dnsTime <= 0) throw new Error('Attachment download timed out');
      try {
        address = await resolvePublicAddress(url.hostname, { resolve: deps.resolve, timeoutMs: dnsTime });
      } catch (err) {
        const message = err instanceof Error ? err.message : '';
        if (message === 'DNS resolution timed out') throw new Error('Attachment download timed out');
        if (message === 'DNS address rejected') throw new Error('Attachment DNS address rejected');
        throw new Error('Attachment DNS resolution failed');
      }
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('Attachment download timed out');
    let response: Response;
    try { response = await deps.request(url, sameOrigin && !inlineHop ? options.authorization : undefined, address, remaining); }
    catch (err) { throw isAttachmentTooLarge(err) ? err : new Error('Attachment download failed'); }
    if (response.encoding && response.encoding.toLowerCase() !== 'identity') throw new Error('Encoded attachment response rejected');
    if (response.body.length > MAX_BYTES) throw new Error(TOO_LARGE);
    if (response.status >= 300 && response.status < 400) {
      if (!response.location || redirects === MAX_REDIRECTS) throw new Error('Attachment redirect rejected');
      try { if (response.location.includes('\\')) throw new Error(); raw = response.location; url = new URL(raw, url); } catch { throw new Error('Invalid attachment redirect'); }
      continue;
    }
    if (response.status !== 200) throw new Error(`Attachment download failed (HTTP ${response.status})`);
    if (progress) progress.contentType = response.contentType;
    return response.body;
  }
  throw new Error('Attachment redirect rejected');
}
