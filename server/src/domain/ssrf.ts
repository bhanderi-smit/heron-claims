import dns from 'node:dns/promises';
import net from 'node:net';

export class SsrfValidationError extends Error {
  public readonly code: 'INVALID_WEBHOOK_URL' | 'SSRF_BLOCKED';

  constructor(code: 'INVALID_WEBHOOK_URL' | 'SSRF_BLOCKED', message: string) {
    super(message);
    this.name = 'SsrfValidationError';
    this.code = code;
  }
}

export interface ValidateWebhookUrlOptions {
  allowPrivateNetworks: boolean;
  /**
   * When true (worker pre-dispatch), DNS resolution must succeed and every
   * returned IP must be allowed. When false (API registration), if DNS resolves
   * any blocked IP it is rejected immediately, while external FQDNs that cannot
   * be resolved offline are deferred to pre-dispatch verification.
   */
  requireDnsResolution?: boolean;
  /** Optional DNS lookup override for unit testing. */
  lookupFn?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
}

function parseIpv4ToUint32(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let result = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const num = Number(part);
    if (!Number.isInteger(num) || num < 0 || num > 255) return null;
    result = ((result << 8) | num) >>> 0;
  }
  return result >>> 0;
}

function isBlockedIpv4Uint32(ipInt: number): boolean {
  const firstOctet = (ipInt >>> 24) & 0xff;
  const secondOctet = (ipInt >>> 16) & 0xff;
  const thirdOctet = (ipInt >>> 8) & 0xff;

  // 0.0.0.0/8 (unspecified / current network)
  if (firstOctet === 0) return true;
  // 10.0.0.0/8 (RFC1918 private)
  if (firstOctet === 10) return true;
  // 100.64.0.0/10 (RFC6598 CGNAT shared address space)
  if (firstOctet === 100 && secondOctet >= 64 && secondOctet <= 127) return true;
  // 127.0.0.0/8 (loopback)
  if (firstOctet === 127) return true;
  // 169.254.0.0/16 (link-local & cloud metadata 169.254.169.254)
  if (firstOctet === 169 && secondOctet === 254) return true;
  // 172.16.0.0/12 (RFC1918 private & Docker bridge networks)
  if (firstOctet === 172 && secondOctet >= 16 && secondOctet <= 31) return true;
  // 192.0.0.0/24 (IETF protocol assignments) & 192.0.2.0/24 (TEST-NET-1)
  if (firstOctet === 192 && secondOctet === 0 && (thirdOctet === 0 || thirdOctet === 2)) return true;
  // 192.168.0.0/16 (RFC1918 private)
  if (firstOctet === 192 && secondOctet === 168) return true;
  // 198.18.0.0/15 (benchmarking)
  if (firstOctet === 198 && (secondOctet === 18 || secondOctet === 19)) return true;
  // 224.0.0.0/4 (multicast) & 240.0.0.0/4 (reserved / broadcast 255.255.255.255)
  if (firstOctet >= 224) return true;

  return false;
}

function parseIpv6ToBigInt(rawIp: string): bigint | null {
  // Strip optional zone index (e.g. fe80::1%eth0)
  const ip = rawIp.split('%')[0]?.toLowerCase() ?? '';
  if (!ip || net.isIP(ip) !== 6) return null;

  let working = ip;
  // Convert trailing embedded IPv4 (e.g. ::ffff:127.0.0.1) into two hex hextets
  const lastColon = working.lastIndexOf(':');
  const tail = working.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseIpv4ToUint32(tail);
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    working = `${working.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = working.split('::');
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];

  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0) return null;
  if (halves.length === 1 && left.length !== 8) return null;

  const groups = [...left, ...Array<string>(missing).fill('0'), ...right];
  if (groups.length !== 8) return null;

  let val = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    val = (val << 16n) | BigInt(Number.parseInt(g, 16));
  }
  return val;
}

export function isBlockedIpAddress(rawIp: string): boolean {
  const ip = rawIp.replace(/^\[|\]$/g, '').trim();
  const zoneStripped = ip.split('%')[0] ?? '';
  const family = net.isIP(zoneStripped);

  if (family === 4) {
    const v4 = parseIpv4ToUint32(zoneStripped);
    return v4 === null ? true : isBlockedIpv4Uint32(v4);
  }

  if (family === 6) {
    const v6 = parseIpv6ToBigInt(zoneStripped);
    if (v6 === null) return true;

    // :: (unspecified) and ::1 (loopback)
    if (v6 === 0n || v6 === 1n) return true;

    // IPv4-mapped IPv6 ::ffff:0:0/96 -> enforce full IPv4 blocklist
    if ((v6 >> 32n) === 0xffffn) {
      const mappedV4 = Number(v6 & 0xffffffffn);
      return isBlockedIpv4Uint32(mappedV4);
    }

    // NAT64 well-known prefix 64:ff9b::/96 -> enforce IPv4 blocklist
    if ((v6 >> 32n) === 0x0064ff9b0000000000000000n) {
      const mappedV4 = Number(v6 & 0xffffffffn);
      return isBlockedIpv4Uint32(mappedV4);
    }

    // fc00::/7 (Unique Local Address / private IPv6)
    if ((v6 >> 121n) === 0x7en) return true;

    // fe80::/10 (Link-local IPv6)
    if ((v6 >> 118n) === 0x3fan) return true;

    // ff00::/8 (Multicast IPv6)
    if ((v6 >> 120n) === 0xffn) return true;

    // 2001:db8::/32 (Documentation prefix)
    if ((v6 >> 96n) === 0x20010db8n) return true;

    return false;
  }

  // Unrecognized IP format -> fail closed
  return true;
}

function isBlockedHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/\.+$/, '');
  if (!normalized) return true;
  if (
    normalized === 'localhost' ||
    normalized.endsWith('.localhost') ||
    normalized.endsWith('.local') ||
    normalized.endsWith('.internal') ||
    normalized.endsWith('.home.arpa')
  ) {
    return true;
  }
  // Single-label hostnames (e.g., Docker service names like api-1, mysql, redis, metadata)
  if (!normalized.includes('.')) {
    return true;
  }
  return false;
}

/**
 * Validates a webhook URL against SSRF rules (E12):
 * - Permits only http: and https: URLs without embedded credentials.
 * - Unless `allowPrivateNetworks` is true, rejects localhost/private/loopback/
 *   link-local/RFC1918/ULA/Docker-internal hosts and IPs, including DNS-resolved IPs.
 */
export async function validateWebhookUrl(
  rawUrl: string,
  options: ValidateWebhookUrlOptions,
): Promise<{ parsedUrl: URL; resolvedAddresses: string[] }> {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) {
    throw new SsrfValidationError(
      'INVALID_WEBHOOK_URL',
      'Webhook URL must be a valid http or https URL up to 2048 characters',
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SsrfValidationError(
      'INVALID_WEBHOOK_URL',
      'Webhook URL is not a valid URL',
    );
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SsrfValidationError(
      'INVALID_WEBHOOK_URL',
      'Webhook URL must use the http:// or https:// protocol',
    );
  }

  if (parsed.username || parsed.password) {
    throw new SsrfValidationError(
      'INVALID_WEBHOOK_URL',
      'Webhook URL must not contain embedded credentials',
    );
  }

  const unbracketedHost = parsed.hostname.replace(/^\[|\]$/g, '').trim();
  if (!unbracketedHost) {
    throw new SsrfValidationError('INVALID_WEBHOOK_URL', 'Webhook URL must include a hostname');
  }

  if (options.allowPrivateNetworks) {
    return { parsedUrl: parsed, resolvedAddresses: [] };
  }

  // Direct IP literal check (IPv4 or IPv6)
  if (net.isIP(unbracketedHost) !== 0) {
    if (isBlockedIpAddress(unbracketedHost)) {
      throw new SsrfValidationError(
        'SSRF_BLOCKED',
        `Webhook target IP (${unbracketedHost}) is in a blocked private, loopback, or link-local range`,
      );
    }
    return { parsedUrl: parsed, resolvedAddresses: [unbracketedHost] };
  }

  // Hostname syntax blocklist (localhost, *.local, *.internal, single-label Docker service names)
  if (isBlockedHostname(unbracketedHost)) {
    throw new SsrfValidationError(
      'SSRF_BLOCKED',
      `Webhook target host (${unbracketedHost}) is blocked because private/internal networks are disallowed`,
    );
  }

  // DNS resolution check (stops private DNS aliases & DNS rebinding)
  const lookup =
    options.lookupFn ??
    ((host: string) => dns.lookup(host, { all: true, verbatim: true }));

  try {
    const records = await lookup(unbracketedHost);
    if (records.length === 0) {
      if (options.requireDnsResolution) {
        throw new SsrfValidationError(
          'SSRF_BLOCKED',
          `Webhook host (${unbracketedHost}) did not resolve to any IP address`,
        );
      }
      return { parsedUrl: parsed, resolvedAddresses: [] };
    }

    const addresses: string[] = [];
    for (const rec of records) {
      if (isBlockedIpAddress(rec.address)) {
        throw new SsrfValidationError(
          'SSRF_BLOCKED',
          `Webhook host (${unbracketedHost}) resolved to blocked IP ${rec.address}`,
        );
      }
      addresses.push(rec.address);
    }

    return { parsedUrl: parsed, resolvedAddresses: addresses };
  } catch (err) {
    if (err instanceof SsrfValidationError) {
      throw err;
    }
    if (options.requireDnsResolution) {
      const msg = err instanceof Error ? err.message : 'DNS lookup failed';
      throw new SsrfValidationError(
        'SSRF_BLOCKED',
        `Unable to resolve webhook host (${unbracketedHost}): ${msg}`,
      );
    }
    return { parsedUrl: parsed, resolvedAddresses: [] };
  }
}
