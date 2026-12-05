import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

/** Private S3 origins that the operator explicitly permits the server to reach. */
export const S3_PRIVATE_ORIGINS_ENV = 'GALIOT_S3_PRIVATE_ORIGINS';

export interface ProxyTargetPolicy {
  readonly privateOrigins: ReadonlySet<string>;
}

export const DEFAULT_PROXY_TARGET_POLICY: ProxyTargetPolicy = { privateOrigins: new Set() };

/* These ranges are never valid S3 destinations, even for a private-origin exception. */
const forbidden = new BlockList();
forbidden.addSubnet('0.0.0.0', 8, 'ipv4');
forbidden.addSubnet('169.254.0.0', 16, 'ipv4');
forbidden.addSubnet('192.0.0.0', 24, 'ipv4');
forbidden.addSubnet('192.0.2.0', 24, 'ipv4');
forbidden.addSubnet('192.88.99.0', 24, 'ipv4');
forbidden.addSubnet('198.18.0.0', 15, 'ipv4');
forbidden.addSubnet('198.51.100.0', 24, 'ipv4');
forbidden.addSubnet('203.0.113.0', 24, 'ipv4');
forbidden.addSubnet('224.0.0.0', 4, 'ipv4');
forbidden.addSubnet('240.0.0.0', 4, 'ipv4');
// Alibaba's metadata endpoint sits inside the otherwise exception-capable CGN range.
forbidden.addAddress('100.100.100.200', 'ipv4');
forbidden.addAddress('::', 'ipv6');
forbidden.addSubnet('::ffff:0:0:0', 96, 'ipv6');
forbidden.addSubnet('64:ff9b:1::', 48, 'ipv6');
forbidden.addSubnet('100::', 64, 'ipv6');
forbidden.addSubnet('2001::', 23, 'ipv6');
forbidden.addSubnet('2001:db8::', 32, 'ipv6');
forbidden.addSubnet('2002::', 16, 'ipv6');
forbidden.addSubnet('3fff::', 20, 'ipv6');
forbidden.addSubnet('5f00::', 16, 'ipv6');
forbidden.addSubnet('fe80::', 10, 'ipv6');
forbidden.addSubnet('fec0::', 10, 'ipv6');
forbidden.addSubnet('ff00::', 8, 'ipv6');
// The AWS IPv6 metadata endpoint is inside otherwise exception-capable ULA space.
forbidden.addAddress('fd00:ec2::254', 'ipv6');

/* Exact operator origins may opt in to these local network classes. */
const privateNetworks = new BlockList();
privateNetworks.addSubnet('10.0.0.0', 8, 'ipv4');
privateNetworks.addSubnet('100.64.0.0', 10, 'ipv4');
privateNetworks.addSubnet('127.0.0.0', 8, 'ipv4');
privateNetworks.addSubnet('172.16.0.0', 12, 'ipv4');
privateNetworks.addSubnet('192.168.0.0', 16, 'ipv4');
privateNetworks.addAddress('::1', 'ipv6');
privateNetworks.addSubnet('fc00::', 7, 'ipv6');

export function unbracketHost(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, '').toLowerCase();
}

/** Expand a validated IPv6 address so mapped and NAT64 forms cannot hide IPv4. */
function ipv6Words(hostname: string): number[] | null {
  const host = unbracketHost(hostname);
  if (isIP(host) !== 6) return null;
  const halves = host.split('::');
  if (halves.length > 2) return null;
  const words = (part: string | undefined): number[] => part ? part.split(':').flatMap(word => {
    if (!word.includes('.')) return [Number.parseInt(word, 16)];
    const octets = word.split('.').map(Number);
    return [(octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!];
  }) : [];
  const left = words(halves[0]);
  const right = words(halves[1]);
  if (halves.length === 1) return left.length === 8 ? left : null;
  const missing = 8 - left.length - right.length;
  return missing > 0 ? [...left, ...Array<number>(missing).fill(0), ...right] : null;
}

function embeddedIpv4(hostname: string): string | null {
  const words = ipv6Words(hostname);
  if (!words) return null;
  const mapped = words.slice(0, 5).every(word => word === 0) && words[5] === 0xffff;
  const nat64 = words[0] === 0x64 && words[1] === 0xff9b && words.slice(2, 6).every(word => word === 0);
  const high = words[6]!;
  const low = words[7]!;
  const compatible = words.slice(0, 6).every(word => word === 0) && (high !== 0 || low > 1);
  if (!mapped && !nat64 && !compatible) return null;
  return `${high >>> 8}.${high & 0xff}.${low >>> 8}.${low & 0xff}`;
}

/** DNS names are checked after resolution; literals are classified immediately. */
export function isBlockedProxyHost(hostname: string, allowPrivate = false): boolean {
  const host = unbracketHost(hostname);
  const family = isIP(host);
  if (family === 0) return false;
  const embedded = embeddedIpv4(host);
  if (embedded) return isBlockedProxyHost(embedded, allowPrivate);
  const kind = family === 4 ? 'ipv4' : 'ipv6';
  return forbidden.check(host, kind) || (!allowPrivate && privateNetworks.check(host, kind));
}

function exactOrigin(value: string): URL | null {
  if (!/^https?:\/\/[^/?#\s\\*@%]+\/?$/i.test(value)) return null;
  try {
    const url = new URL(value);
    return url.username || url.password || url.pathname !== '/' || url.search || url.hash ? null : url;
  } catch {
    return null;
  }
}

/** Parse the operator policy once at startup; callers cannot add exceptions. */
export function proxyTargetPolicyFromEnv(env: NodeJS.ProcessEnv = process.env): ProxyTargetPolicy {
  const raw = env[S3_PRIVATE_ORIGINS_ENV]?.trim();
  if (!raw) return DEFAULT_PROXY_TARGET_POLICY;
  const privateOrigins = new Set<string>();
  for (const item of raw.split(',')) {
    const url = exactOrigin(item.trim());
    if (!url) {
      throw new Error(`${S3_PRIVATE_ORIGINS_ENV} must contain comma-separated exact HTTP(S) origins without wildcards, paths, or credentials.`);
    }
    if (isBlockedProxyHost(url.hostname, true)) {
      throw new Error(`${S3_PRIVATE_ORIGINS_ENV} must not include metadata, link-local, multicast, reserved, or documentation addresses.`);
    }
    privateOrigins.add(url.origin);
  }
  return { privateOrigins };
}

export function privateTargetAllowed(url: URL, policy: ProxyTargetPolicy = DEFAULT_PROXY_TARGET_POLICY): boolean {
  return policy.privateOrigins.has(url.origin);
}

/**
 * Whether the host actually connected to falls under an approved private
 * origin: the origin itself, or its virtual-hosted bucket host, which is
 * `<bucket>.<host>` with one extra label, same scheme and port.
 */
export function privateHostCovered(url: URL, policyTarget: URL): boolean {
  if (url.origin === policyTarget.origin) return true;
  if (url.protocol !== policyTarget.protocol || url.port !== policyTarget.port) return false;
  const suffix = '.' + unbracketHost(policyTarget.hostname);
  const host = unbracketHost(url.hostname);
  if (!host.endsWith(suffix)) return false;
  const label = host.slice(0, host.length - suffix.length);
  return label.length > 0 && !label.includes('.');
}

export class BlockedProxyTargetError extends Error {
  constructor() {
    super('This target address is blocked by server policy.');
  }
}

export interface ProxyAddress { address: string; family: number }
export type ProxyLookup = (hostname: string) => Promise<readonly ProxyAddress[]>;

const lookupAll: ProxyLookup = (hostname) => lookup(hostname, { all: true, verbatim: true });

/** Validate every answer; the transport can fall back only within this fixed set. */
export async function resolveProxyAddresses(
  url: URL,
  resolve: ProxyLookup = lookupAll,
  policy: ProxyTargetPolicy = DEFAULT_PROXY_TARGET_POLICY,
  policyTarget: URL = url,
): Promise<ProxyAddress[]> {
  const host = unbracketHost(url.hostname);
  const family = isIP(host);
  const addresses = family ? [{ address: host, family }] : await resolve(host);
  if (addresses.length === 0) throw new Error('The S3 endpoint did not resolve to an address.');
  const allowPrivate = privateTargetAllowed(policyTarget, policy) && privateHostCovered(url, policyTarget);
  for (const candidate of addresses) {
    if (isIP(candidate.address) === 0 || isIP(candidate.address) !== candidate.family || isBlockedProxyHost(candidate.address, allowPrivate)) {
      throw new BlockedProxyTargetError();
    }
  }
  return addresses.map(({ address, family }) => ({ address, family }));
}
