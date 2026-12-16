/**
 * The trusted-network list (#2780): which address a request came from, and
 * whether it is inside a range the operator listed.
 *
 * `ngdpbase.auth.passkey-enrolment.trusted-networks` is a list of CIDRs, the
 * same shape as `ngdpbase.security.egress.*`. Empty by default, so a site that
 * does not set it is unchanged.
 *
 * The address is Express's `req.ip`, so `ngdpbase.server.trust-proxy` decides
 * whether a forwarded header is believed. Where `trust proxy` is off and the
 * request still carries a forwarded header, the connection came from a proxy
 * and its address says nothing about the client, so the list is NOT trusted
 * (fail closed). So does `trust proxy` = true with a forwarded header: the
 * address Express reports is then the one the caller wrote. A hop count or a
 * list of proxy subnets is believed. An IPv4-mapped IPv6 address (`::ffff:192.168.11.2`) is
 * matched as the IPv4 address it carries.
 */
import ipaddr from 'ipaddr.js';

export const TRUSTED_NETWORKS_KEY = 'ngdpbase.auth.passkey-enrolment.trusted-networks';

type Cidr = [ipaddr.IPv4 | ipaddr.IPv6, number];

export interface TrustedNetworks {
  ranges: Array<{ cidr: string; parsed: Cidr }>;
  /** Entries that are not a CIDR; they never match. */
  malformed: string[];
}

/** What the match needs of a request: Express's `req.ip`, its headers and its `trust proxy` setting. */
export interface AddressedRequest {
  ip?: string;
  headers?: Record<string, unknown>;
  app?: { get?: (key: string) => unknown };
}

export type TrustedNetworkAnswer =
  | { trusted: true; network: string; address: string }
  | { trusted: false; reason: string };

const FORWARDED_HEADERS = ['x-forwarded-for', 'forwarded', 'x-real-ip'] as const;

/** Read the list; anything but a list of CIDR strings is dropped, and a bad CIDR is reported. */
export function readTrustedNetworks(read: (key: string, fallback?: unknown) => unknown): TrustedNetworks {
  const raw = read(TRUSTED_NETWORKS_KEY, []);
  const ranges: TrustedNetworks['ranges'] = [];
  const malformed: string[] = [];
  if (!Array.isArray(raw)) return { ranges, malformed };
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    try {
      ranges.push({ cidr: entry, parsed: ipaddr.parseCIDR(entry.trim()) });
    } catch {
      malformed.push(entry);
    }
  }
  return { ranges, malformed };
}

function normalised(address: string): ipaddr.IPv4 | ipaddr.IPv6 | null {
  try {
    const parsed = ipaddr.parse(address);
    return parsed.kind() === 'ipv6' && (parsed as ipaddr.IPv6).isIPv4MappedAddress() ? (parsed as ipaddr.IPv6).toIPv4Address() : parsed;
  } catch {
    return null;
  }
}

/** Is `req` from inside a listed range, and may the answer be believed? */
export function trustedNetworkOf(req: AddressedRequest, networks: TrustedNetworks): TrustedNetworkAnswer {
  if (networks.ranges.length === 0) return { trusted: false, reason: 'no trusted networks are set' };
  const trustProxy = req.app?.get?.('trust proxy');
  const forwarded = FORWARDED_HEADERS.some((h) => req.headers?.[h] !== undefined);
  if (forwarded && !trustProxy) {
    return { trusted: false, reason: 'the request carries a forwarded address but ngdpbase.server.trust-proxy is off, so the connecting address is a proxy\'s, not the client\'s' };
  }
  // With `trust proxy` = true Express takes the LEFTMOST X-Forwarded-For entry, which the caller writes (and may write in octal), so a
  // forwarded request can claim any address. Only a hop count or a subnet list reads the entry the nearest trusted proxy appended.
  if (forwarded && trustProxy === true) {
    return { trusted: false, reason: 'the request carries a forwarded address and ngdpbase.server.trust-proxy is true, which believes the address the caller wrote; set it to a hop count or a list of proxy subnets' };
  }
  const address = typeof req.ip === 'string' ? normalised(req.ip) : null;
  if (!address) return { trusted: false, reason: 'the request has no usable address' };
  for (const { cidr, parsed } of networks.ranges) {
    if (address.kind() === parsed[0].kind() && address.match(parsed)) return { trusted: true, network: cidr, address: address.toString() };
  }
  return { trusted: false, reason: 'the address is outside every trusted network' };
}
