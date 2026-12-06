import { createHash } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import https from 'node:https';
import { isIP, isIPv4, isIPv6 } from 'node:net';
import { InputError } from './path-guard';

const MAX_URL_LENGTH = 4096;
const MAX_REDIRECTS = 3;
const TOTAL_TIMEOUT_MS = 10_000;
const MAX_REMOTE_IMAGE_BYTES = 5 * 1024 * 1024;

// Multiples of 3 bytes ensure non-final Base64 chunks contain complete triples with no padding.
const MIN_CHUNK_BYTES = 16 * 1024 - ((16 * 1024) % 3);
const DEFAULT_CHUNK_BYTES = 360 * 1024;
const MAX_CHUNK_BYTES = 512 * 1024 - ((512 * 1024) % 3);

const MAX_CACHE_ENTRIES = 64;
const MAX_CACHE_TOTAL_BYTES = 32 * 1024 * 1024;
const CACHE_TTL_MS = 10 * 60 * 1000;

const ALLOWED_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/svg+xml',
  'image/avif',
  'image/bmp',
  'image/x-icon',
  'image/vnd.microsoft.icon',
]);

const INTERNAL_HOST_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.localdomain',
  '.home.arpa',
];

const BLOCKED_IPV4_CIDRS: ReadonlyArray<readonly [number, number]> = [
  [ipv4ToInt(0, 0, 0, 0), 8],         // 0.0.0.0/8 ("this network")
  [ipv4ToInt(10, 0, 0, 0), 8],        // 10.0.0.0/8 (RFC 1918)
  [ipv4ToInt(100, 64, 0, 0), 10],     // 100.64.0.0/10 (CGNAT)
  [ipv4ToInt(127, 0, 0, 0), 8],       // 127.0.0.0/8 (loopback)
  [ipv4ToInt(169, 254, 0, 0), 16],    // 169.254.0.0/16 (link-local / cloud metadata)
  [ipv4ToInt(172, 16, 0, 0), 12],     // 172.16.0.0/12 (RFC 1918)
  [ipv4ToInt(192, 0, 0, 0), 24],      // 192.0.0.0/24 (IETF protocol assignments)
  [ipv4ToInt(192, 0, 2, 0), 24],      // 192.0.2.0/24 (TEST-NET-1)
  [ipv4ToInt(192, 88, 99, 0), 24],    // 192.88.99.0/24 (6to4 relay anycast)
  [ipv4ToInt(192, 168, 0, 0), 16],    // 192.168.0.0/16 (RFC 1918)
  [ipv4ToInt(198, 18, 0, 0), 15],     // 198.18.0.0/15 (benchmarking)
  [ipv4ToInt(198, 51, 100, 0), 24],   // 198.51.100.0/24 (TEST-NET-2)
  [ipv4ToInt(203, 0, 113, 0), 24],    // 203.0.113.0/24 (TEST-NET-3)
  [ipv4ToInt(224, 0, 0, 0), 4],       // 224.0.0.0/4 (multicast)
  [ipv4ToInt(240, 0, 0, 0), 4],       // 240.0.0.0/4 (reserved / broadcast)
];

function ipv4ToInt(a: number, b: number, c: number, d: number): number {
  return (((a & 0xff) << 24) | ((b & 0xff) << 16) | ((c & 0xff) << 8) | (d & 0xff)) >>> 0;
}

function inIpv4Cidr(addr: number, base: number, prefix: number): boolean {
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (addr & mask) === (base & mask);
}

function isPublicIpv4(ip: string): boolean {
  if (!isIPv4(ip)) return false;
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const addr = ipv4ToInt(parts[0], parts[1], parts[2], parts[3]);
  return !BLOCKED_IPV4_CIDRS.some(([base, prefix]) => inIpv4Cidr(addr, base, prefix));
}

function parseIpv6Groups(raw: string): number[] | null {
  if (!raw || raw.includes('%') || !isIPv6(raw)) return null;
  let ip = raw.toLowerCase();

  // Convert trailing embedded IPv4 (e.g. ::ffff:127.0.0.1) to two 16-bit hex groups.
  if (ip.includes('.')) {
    const lastColon = ip.lastIndexOf(':');
    if (lastColon < 0) return null;
    const v4Part = ip.slice(lastColon + 1);
    if (!isIPv4(v4Part)) return null;
    const octets = v4Part.split('.').map(Number);
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    ip = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  let rawGroups: string[];
  if (ip.includes('::')) {
    const halves = ip.split('::');
    if (halves.length !== 2) return null;
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves[1] ? halves[1].split(':') : [];
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    rawGroups = [...left, ...Array<string>(missing).fill('0'), ...right];
  } else {
    rawGroups = ip.split(':');
    if (rawGroups.length !== 8) return null;
  }

  if (rawGroups.length !== 8) return null;
  const groups: number[] = [];
  for (const g of rawGroups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    groups.push(parseInt(g, 16));
  }
  return groups;
}

function isPublicIpv6(ip: string): boolean {
  const g = parseIpv6Groups(ip);
  if (!g) return false;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g;

  // ::/128 (unspecified) and ::1/128 (loopback) and deprecated IPv4-compatible ::/96
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return false;

  // ::ffff:0:0/96 (IPv4-mapped IPv6) — validate embedded IPv4 strictly
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    const mappedV4 = `${(g6 >> 8) & 0xff}.${g6 & 0xff}.${(g7 >> 8) & 0xff}.${g7 & 0xff}`;
    return isPublicIpv4(mappedV4);
  }

  // ::ffff:0:0:0/96 (IPv4-translated, RFC 2765)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) return false;

  // 64:ff9b::/96 (NAT64 well-known) and 64:ff9b:1::/48 (NAT64 local-use)
  if (g0 === 0x0064 && g1 === 0xff9b && ((g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) || g2 === 0x0001)) {
    return false;
  }

  // 100::/64 (Discard-Only, RFC 6666)
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return false;

  // 2001:db8::/32 (Documentation)
  if (g0 === 0x2001 && g1 === 0x0db8) return false;

  // 2002::/16 (6to4 tunneling embeds IPv4 in g1, g2)
  if (g0 === 0x2002) return false;

  // fc00::/7 (Unique Local Addresses)
  if ((g0 & 0xfe00) === 0xfc00) return false;

  // fe80::/10 (Link-Local) and fec0::/10 (Deprecated Site-Local)
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return false;

  // ff00::/8 (Multicast)
  if ((g0 & 0xff00) === 0xff00) return false;

  return true;
}

export function isPublicIpAddress(ip: string): boolean {
  const trimmed = ip.trim();
  const unwrapped = trimmed.startsWith('[') && trimmed.endsWith(']')
    ? trimmed.slice(1, -1)
    : trimmed;
  const family = isIP(unwrapped);
  if (family === 4) return isPublicIpv4(unwrapped);
  if (family === 6) return isPublicIpv6(unwrapped);
  return false;
}

function unbracketHost(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1)
    : hostname;
}

export function validateRemoteImageUrl(rawUrl: string): URL {
  if (typeof rawUrl !== 'string') throw new InputError('Invalid remote image URL', 400);
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH) {
    throw new InputError('Invalid remote image URL', 400);
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new InputError('Invalid remote image URL', 400);
  }
  if (url.protocol !== 'https:') {
    throw new InputError('Only HTTPS remote image URLs are allowed', 400);
  }
  if (url.username || url.password) {
    throw new InputError('Credentials in remote image URLs are not allowed', 400);
  }
  if (url.port && url.port !== '443') {
    throw new InputError('Only standard HTTPS port 443 is allowed for remote images', 400);
  }

  const host = unbracketHost(url.hostname);
  const normalized = host.replace(/\.+$/, '').toLowerCase();
  if (!normalized) {
    throw new InputError('Invalid remote image hostname', 400);
  }

  const ipFamily = isIP(host);
  if (ipFamily !== 0) {
    if (!isPublicIpAddress(host)) {
      throw new InputError('Non-public IP addresses are blocked for remote images', 403);
    }
    return url;
  }

  if (
    normalized === 'localhost'
    || INTERNAL_HOST_SUFFIXES.some(suffix => normalized.endsWith(suffix))
    || !normalized.includes('.')
  ) {
    throw new InputError('Internal hostnames are blocked for remote images', 403);
  }

  return url;
}

interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

async function resolveAndValidateHost(url: URL): Promise<{ host: string; records: ResolvedAddress[] }> {
  const host = unbracketHost(url.hostname);
  const literalFamily = isIP(host);
  if (literalFamily === 4 || literalFamily === 6) {
    if (!isPublicIpAddress(host)) {
      throw new InputError('Non-public IP addresses are blocked for remote images', 403);
    }
    return { host, records: [{ address: host, family: literalFamily }] };
  }

  let records: Array<{ address: string; family: number }>;
  try {
    records = await dnsLookup(host, { all: true, verbatim: true });
  } catch {
    throw new InputError('Could not resolve remote image host', 502);
  }

  if (!records.length) {
    throw new InputError('Could not resolve remote image host', 502);
  }

  const validated: ResolvedAddress[] = [];
  for (const rec of records) {
    if ((rec.family !== 4 && rec.family !== 6) || !isPublicIpAddress(rec.address)) {
      throw new InputError('Remote image host resolved to a non-public IP address', 403);
    }
    validated.push({ address: rec.address, family: rec.family });
  }
  return { host, records: validated };
}

type HopResult =
  | { kind: 'redirect'; location: string }
  | { kind: 'ok'; buf: Buffer; mime: string };

function fetchSingleHop(url: URL, host: string, records: ResolvedAddress[], deadlineMs: number): Promise<HopResult> {
  return new Promise((resolve, reject) => {
    const remaining = deadlineMs - Date.now();
    if (remaining <= 0) {
      reject(new InputError('Remote image request timed out', 504));
      return;
    }

    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };

    const req = https.request(
      {
        protocol: 'https:',
        hostname: host,
        port: 443,
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        rejectUnauthorized: true,
        servername: isIP(host) ? undefined : host,
        headers: {
          'User-Agent': 'docu-md-antigravity',
          Accept: 'image/svg+xml,image/avif,image/webp,image/png,image/jpeg,image/gif,*/*;q=0.5',
          'Accept-Encoding': 'identity',
        },
        lookup: (_hostname, options, cb) => {
          if (options && typeof options === 'object' && options.all) {
            cb(null, records.map(r => ({ address: r.address, family: r.family })));
          } else {
            const first = records[0];
            cb(null, first.address, first.family);
          }
        },
      },
      res => {
        const status = res.statusCode ?? 0;
        if ([301, 302, 303, 307, 308].includes(status)) {
          const loc = res.headers.location;
          res.destroy();
          if (!loc) {
            done(() => reject(new InputError('Redirect missing Location header', 502)));
            return;
          }
          try {
            const nextUrl = new URL(loc, url).href;
            done(() => resolve({ kind: 'redirect', location: nextUrl }));
          } catch {
            done(() => reject(new InputError('Invalid redirect URL', 502)));
          }
          return;
        }

        if (status < 200 || status >= 300) {
          res.destroy();
          done(() => reject(new InputError(`Remote image request failed (HTTP ${status})`, 502)));
          return;
        }

        const rawContentType = String(res.headers['content-type'] || '');
        const baseMime = rawContentType.split(';', 1)[0].trim().toLowerCase();
        if (!ALLOWED_IMAGE_MIMES.has(baseMime)) {
          res.destroy();
          done(() => reject(new InputError(`Unsupported remote image content type: ${baseMime || 'unknown'}`, 415)));
          return;
        }

        const contentLengthHeader = res.headers['content-length'];
        if (contentLengthHeader !== undefined) {
          const declared = Number(contentLengthHeader);
          if (Number.isFinite(declared) && declared > MAX_REMOTE_IMAGE_BYTES) {
            res.destroy();
            done(() => reject(new InputError('Remote image exceeds 5 MiB size limit', 413)));
            return;
          }
        }

        const chunks: Buffer[] = [];
        let total = 0;

        res.on('data', (chunk: Buffer | string) => {
          if (settled) return;
          const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
          total += buf.length;
          if (total > MAX_REMOTE_IMAGE_BYTES) {
            res.destroy();
            req.destroy();
            done(() => reject(new InputError('Remote image exceeds 5 MiB size limit', 413)));
            return;
          }
          chunks.push(buf);
        });

        res.on('end', () => {
          if (settled) return;
          if (total <= 0) {
            done(() => reject(new InputError('Empty remote image response', 502)));
            return;
          }
          done(() => resolve({ kind: 'ok', buf: Buffer.concat(chunks, total), mime: baseMime }));
        });

        res.on('error', () => {
          done(() => reject(new InputError('Failed reading remote image response', 502)));
        });
      },
    );

    const timer = setTimeout(() => {
      req.destroy();
      done(() => reject(new InputError('Remote image request timed out', 504)));
    }, remaining);
    timer.unref();

    req.on('error', () => {
      done(() => reject(new InputError('Failed to fetch remote image', 502)));
    });

    req.end();
  });
}

interface CachedRemoteImage {
  buf: Buffer;
  mime: string;
  revision: string;
  at: number;
}

const cache = new Map<string, CachedRemoteImage>();
let cacheTotalBytes = 0;
const inFlight = new Map<string, Promise<CachedRemoteImage>>();

function getCachedImage(key: string): CachedRemoteImage | null {
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.at > CACHE_TTL_MS) {
    cache.delete(key);
    cacheTotalBytes -= entry.buf.length;
    return null;
  }
  // Refresh LRU recency.
  cache.delete(key);
  cache.set(key, entry);
  return entry;
}

function setCachedImage(key: string, entry: CachedRemoteImage) {
  const existing = cache.get(key);
  if (existing) {
    cache.delete(key);
    cacheTotalBytes -= existing.buf.length;
  }
  if (entry.buf.length > MAX_CACHE_TOTAL_BYTES) return;
  while (cache.size >= MAX_CACHE_ENTRIES || cacheTotalBytes + entry.buf.length > MAX_CACHE_TOTAL_BYTES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = cache.get(oldestKey);
    cache.delete(oldestKey);
    if (oldest) cacheTotalBytes -= oldest.buf.length;
  }
  cache.set(key, entry);
  cacheTotalBytes += entry.buf.length;
}

async function fetchValidatedImage(initialUrl: URL): Promise<CachedRemoteImage> {
  const deadlineMs = Date.now() + TOTAL_TIMEOUT_MS;
  let currentUrl = initialUrl;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const { host, records } = await resolveAndValidateHost(currentUrl);
    const result = await fetchSingleHop(currentUrl, host, records, deadlineMs);
    if (result.kind === 'ok') {
      const revision = createHash('sha256').update(result.buf).digest('hex').slice(0, 16);
      return { buf: result.buf, mime: result.mime, revision, at: Date.now() };
    }
    if (hop === MAX_REDIRECTS) {
      throw new InputError('Too many redirects while fetching remote image', 502);
    }
    // Re-validate redirect target from scratch (HTTPS, port 443, no creds, public host/IP).
    currentUrl = validateRemoteImageUrl(result.location);
  }
  throw new InputError('Too many redirects while fetching remote image', 502);
}

export interface RemoteImageChunk {
  data: string;
  mime: string;
  nextOffset: number;
  size: number;
  revision: string;
}

export async function fetchRemoteImageChunk(
  rawUrl: string,
  opts: { offset?: unknown; maxBytes?: unknown; revision?: unknown } = {},
): Promise<RemoteImageChunk> {
  const validatedUrl = validateRemoteImageUrl(rawUrl);
  const cacheKey = validatedUrl.href;

  const offsetRaw = opts.offset ?? 0;
  if (typeof offsetRaw !== 'number' || !Number.isSafeInteger(offsetRaw) || offsetRaw < 0) {
    throw new InputError('Invalid image offset', 400);
  }
  const offset = offsetRaw;

  const requestedMax = typeof opts.maxBytes === 'number' && Number.isFinite(opts.maxBytes)
    ? Math.floor(opts.maxBytes)
    : DEFAULT_CHUNK_BYTES;
  const clamped = Math.min(MAX_CHUNK_BYTES, Math.max(MIN_CHUNK_BYTES, requestedMax));
  const chunkBytes = clamped - (clamped % 3);

  let entry = getCachedImage(cacheKey);
  if (!entry) {
    let pending = inFlight.get(cacheKey);
    if (!pending) {
      pending = fetchValidatedImage(validatedUrl).then(fresh => {
        setCachedImage(cacheKey, fresh);
        return fresh;
      }).finally(() => {
        inFlight.delete(cacheKey);
      });
      inFlight.set(cacheKey, pending);
    }
    entry = await pending;
  }

  const size = entry.buf.length;
  if (offset > size || (offset > 0 && typeof opts.revision === 'string' && opts.revision && opts.revision !== entry.revision)) {
    throw new InputError('Remote image changed while loading', 409);
  }

  const end = Math.min(size, offset + chunkBytes);
  const slice = entry.buf.subarray(offset, end);
  return {
    data: slice.toString('base64'),
    mime: entry.mime,
    nextOffset: end,
    size,
    revision: entry.revision,
  };
}
