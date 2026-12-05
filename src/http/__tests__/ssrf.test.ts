/**
 * #1133 — the outbound boundary. Every address decision the guard makes, as
 * pure functions, so the rules can be reasoned about without a socket.
 *
 * Adapted from `src/http/ssrf.ts` in jwilleke/yourphr, authored solely by the
 * copyright holder and contributed here under this repository's Apache-2.0
 * licence. Its numeric-encoding and bracket handling are carried over intact;
 * the tiering, CIDR policy lists and IPv6 transition ranges are new.
 *
 * Three traps are pinned here because each one produces a guard that passes
 * review and does nothing, and each was MEASURED failing during design:
 *
 *   1. `new URL().hostname` returns IPv6 literals in brackets, and
 *      `net.isIP('[::1]')` is 0 — so a pre-flight literal check skips them and
 *      a DNS hook never fires for a literal either. `http://[::1]:3000/`
 *      reached a live local service with neither check running.
 *   2. Numeric host forms (`2130706433`, `0x7f.0.0.1`, `127.1`) are understood
 *      by the resolver and not by a dotted-quad parser, so an unrecognised
 *      form must FAIL CLOSED rather than fall through as "not an IP".
 *   3. IPv6 transition ranges carry an IPv4 destination inside them. NAT64
 *      `64:ff9b::a9fe:a9fe` reaches `169.254.169.254`.
 *
 * The suite also pins the opposite failure: a guard that blocks all of IPv6
 * is not a working guard, it is an outage.
 */
import {
  REFUSAL,
  normalizeHost,
  isBlockedHostname,
  isMechanismDenied,
  isAddressAllowed,
  validateUrl,
  reconcilePolicy,
  type EgressPolicy
} from '../ssrf';
import { guardedLookup, ESSRF_BLOCKED, type Resolver } from '../guardedLookup';

/** Nothing allowed beyond the defaults — the `hardened` shape. */
const CLOSED: EgressPolicy = { deniedRanges: [], allowedRanges: [] };

/** A home instance permitting one LAN segment — the `baseline` shape. */
const LAN: EgressPolicy = { deniedRanges: [], allowedRanges: ['192.168.68.0/24'] };

describe('normalizeHost — bracket and zone stripping', () => {
  // Trap 1. `new URL('http://[::1]/').hostname` is the string "[::1]".
  it('strips the brackets URL puts around IPv6 literals', () => {
    expect(normalizeHost('[::1]')).toBe('::1');
    expect(normalizeHost('[::ffff:7f00:1]')).toBe('::ffff:7f00:1');
  });

  it('strips a zone index', () => {
    expect(normalizeHost('fe80::1%eth0')).toBe('fe80::1');
    expect(normalizeHost('[fe80::1%eth0]')).toBe('fe80::1');
  });

  it('leaves an IPv4 literal and a hostname untouched', () => {
    expect(normalizeHost('127.0.0.1')).toBe('127.0.0.1');
    expect(normalizeHost('example.com')).toBe('example.com');
  });
});

describe('isBlockedHostname — names that never leave the machine', () => {
  it('refuses localhost and internal suffixes by name', () => {
    for (const h of ['localhost', 'localhost.', 'LOCALHOST', 'foo.localhost', 'nas.local', 'svc.internal']) {
      expect(isBlockedHostname(h)).toBe(true);
    }
  });

  it('does not refuse an ordinary public name', () => {
    for (const h of ['example.com', 'cdn.example.org', 'localhost.example.com']) {
      expect(isBlockedHostname(h)).toBe(false);
    }
  });
});

describe('isMechanismDenied — tier 1, never overridable', () => {
  it('denies loopback, link-local, unspecified and multicast', () => {
    for (const ip of ['127.0.0.1', '127.1.2.3', '0.0.0.0', '169.254.169.254', '224.0.0.1',
      '::1', '::', 'fe80::1', 'ff02::1']) {
      expect(isMechanismDenied(ip)).toBe(true);
    }
  });

  it('does not claim ordinary private space — that is tier 2 policy', () => {
    for (const ip of ['10.1.2.3', '192.168.68.10', '172.16.0.1', 'fd00::1']) {
      expect(isMechanismDenied(ip)).toBe(false);
    }
  });

  it('is not overridable by an allow-list, even a total one', () => {
    const wideOpen: EgressPolicy = { deniedRanges: [], allowedRanges: ['0.0.0.0/0', '::/0'] };
    for (const ip of ['127.0.0.1', '169.254.169.254', '::1', 'fe80::1']) {
      expect(isAddressAllowed(ip, wideOpen)).toBe(false);
    }
  });
});

describe('numeric host forms fail closed', () => {
  // Trap 2. The resolver understands these; a dotted-quad parser does not.
  // "Not an IP I can parse" must mean refuse, never "not an IP, carry on".
  it('refuses forms it cannot parse rather than passing them through', () => {
    for (const form of ['2130706433', '0x7f.0.0.1', '127.1', '2852039166', '0251.0376.0251.0376']) {
      expect(isAddressAllowed(form, CLOSED)).toBe(false);
    }
  });

  // Under ipaddr.js 1 every form above was refused because `parse` threw. Under
  // 2 they are decoded — octal and hex read as the resolver reads them — and
  // refused by the loopback and link-local ranges instead. Same verdict, and
  // now for the reason that is actually true, so both halves are pinned: the
  // internal ones stay refused, and a form that decodes to a genuinely public
  // address is allowed rather than refused for being unreadable.
  it('decodes numeric forms and judges the address they reach', () => {
    expect(isAddressAllowed('0x7f.1', CLOSED)).toBe(false); // 127.0.0.1
    expect(isAddressAllowed('0251.0376.0.1', CLOSED)).toBe(false); // 169.254.0.1
    expect(isAddressAllowed('010.0.0.1', CLOSED)).toBe(true); // octal 010 is 8 — 8.0.0.1, public
    expect(isAddressAllowed('0x1.2.3.4', CLOSED)).toBe(true); // 1.2.3.4, public
  });
});

describe('IPv6 forms carrying an IPv4 destination', () => {
  it('unwraps IPv4-mapped addresses in both textual forms', () => {
    // `new URL()` normalises ::ffff:127.0.0.1 to the hex form, so both must work.
    expect(isAddressAllowed('::ffff:127.0.0.1', CLOSED)).toBe(false);
    expect(isAddressAllowed('::ffff:7f00:1', CLOSED)).toBe(false);
  });

  // Trap 3. Absent from the yourphr implementation; on a NAT64 deployment
  // this reaches the metadata endpoint over IPv6.
  it('decodes NAT64 (64:ff9b::/96) and judges the embedded address', () => {
    expect(isAddressAllowed('64:ff9b::a9fe:a9fe', CLOSED)).toBe(false); // 169.254.169.254
    expect(isAddressAllowed('64:ff9b::7f00:1', CLOSED)).toBe(false);    // 127.0.0.1
  });

  it('decodes 6to4 (2002::/16) and judges the embedded address', () => {
    expect(isAddressAllowed('2002:7f00:1::', CLOSED)).toBe(false); // 127.0.0.1
  });

  it('denies the whole Teredo range (2001::/32) rather than decoding it', () => {
    expect(isAddressAllowed('2001:0:1234::1', CLOSED)).toBe(false);
  });
});

describe('tier 2 policy — longest-prefix resolution', () => {
  it('lets a more specific allow beat a broader deny', () => {
    const p: EgressPolicy = { deniedRanges: ['10.0.0.0/8'], allowedRanges: ['10.1.2.0/24'] };
    expect(isAddressAllowed('10.1.2.5', p)).toBe(true);
    expect(isAddressAllowed('10.5.0.1', p)).toBe(false);
  });

  it('lets a more specific deny beat a broader allow', () => {
    const p: EgressPolicy = { deniedRanges: ['10.1.2.0/24'], allowedRanges: ['10.0.0.0/8'] };
    expect(isAddressAllowed('10.1.2.5', p)).toBe(false);
    expect(isAddressAllowed('10.5.0.1', p)).toBe(true);
  });

  it('permits exactly the LAN segment a home instance opened, and no more', () => {
    expect(isAddressAllowed('192.168.68.10', LAN)).toBe(true);
    expect(isAddressAllowed('192.168.1.10', LAN)).toBe(false);
    expect(isAddressAllowed('10.0.0.5', LAN)).toBe(false);
  });

  it('denies private space by default when nothing is opened', () => {
    for (const ip of ['10.1.2.3', '192.168.68.10', '172.16.0.1', '100.64.0.1', 'fd00::1']) {
      expect(isAddressAllowed(ip, CLOSED)).toBe(false);
    }
  });
});

describe('public addresses stay reachable', () => {
  // The opposite failure: a guard that blocks everything is an outage, not a guard.
  it('allows ordinary public IPv4 and IPv6', () => {
    for (const ip of ['93.184.216.34', '1.1.1.1', '2606:4700:10::ac42:93f3', '2600::1']) {
      expect(isAddressAllowed(ip, CLOSED)).toBe(true);
    }
  });
});

describe('validateUrl — the early, friendly check', () => {
  it('accepts only http: and https:, exactly', () => {
    expect(validateUrl('https://example.com/a.png', CLOSED).ok).toBe(true);
    expect(validateUrl('http://example.com/a.png', CLOSED).ok).toBe(true);
    // `startsWith('http')` accepts this; an exact allow-list does not.
    for (const u of ['httpfoo://example.com/', 'ftp://example.com/', 'file:///etc/passwd', 'gopher://example.com/']) {
      expect(validateUrl(u, CLOSED).ok).toBe(false);
    }
  });

  it('refuses a bracketed IPv6 literal — measured reaching a live service before this existed', () => {
    const r = validateUrl('http://[::1]:3000/', CLOSED);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain(REFUSAL);
  });

  it('refuses internal names and IPv4 literals', () => {
    expect(validateUrl('http://localhost:3000/', CLOSED).ok).toBe(false);
    expect(validateUrl('http://127.0.0.1/', CLOSED).ok).toBe(false);
    expect(validateUrl('http://169.254.169.254/latest/meta-data/', CLOSED).ok).toBe(false);
  });

  it('rejects a malformed URL without throwing', () => {
    expect(validateUrl('not a url', CLOSED).ok).toBe(false);
  });

  it('honours the policy it is given', () => {
    expect(validateUrl('http://192.168.68.10/pic.png', LAN).ok).toBe(true);
    expect(validateUrl('http://192.168.68.10/pic.png', CLOSED).ok).toBe(false);
  });
});

describe('reconcilePolicy — contradictions found at boot, not at connect time', () => {
  it('reports no conflict for an ordinary narrowing overlap', () => {
    expect(reconcilePolicy(['10.0.0.0/8'], ['10.1.2.0/24']).conflicts).toEqual([]);
  });

  it('reports an allow entry covering a tier-1 range', () => {
    const c = reconcilePolicy([], ['127.0.0.0/8']).conflicts;
    expect(c).toHaveLength(1);
    expect(c[0]).toContain('127.0.0.0/8');
  });

  it('reports a total allow-list as the tier-1 conflict it is', () => {
    expect(reconcilePolicy([], ['0.0.0.0/0']).conflicts).not.toEqual([]);
    expect(reconcilePolicy([], ['::/0']).conflicts).not.toEqual([]);
  });

  it('reports the same range appearing verbatim in both lists', () => {
    const c = reconcilePolicy(['10.0.0.0/8'], ['10.0.0.0/8']).conflicts;
    expect(c).toHaveLength(1);
    expect(c[0]).toContain('10.0.0.0/8');
  });

  it('reports a malformed CIDR rather than ignoring it', () => {
    expect(reconcilePolicy(['not-a-cidr'], []).conflicts).not.toEqual([]);
    expect(reconcilePolicy([], ['10.0.0.0/99']).conflicts).not.toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// #2661 — the special-purpose ranges the guard missed, mirroring yourphr#1084 (origin yourphr#817). One row per
// range; the public rows beside them prove the guard still lets the legitimate address through.
// ---------------------------------------------------------------------------------------------------------------

const OPEN_EVERYTHING: EgressPolicy = { deniedRanges: [], allowedRanges: ['0.0.0.0/0', '::/0'] };

/** [range, addresses inside it that must be refused, even when an operator opens everything]. */
const NEVER_OPENABLE: [string, string[]][] = [
  ['NAT64 local-use 64:ff9b:1::/48', ['64:ff9b:1::1', '64:ff9b:1::808:808', '64:ff9b:1:ffff:ffff:ffff:ffff:ffff']],
  ['IPv4-compatible IPv6 ::/96', ['::7f00:1', '::a9fe:a9fe', '::a00:1', '::808:808', '::8.8.8.8', '::127.0.0.1', '::169.254.169.254']],
  ['IPv4-translated (SIIT) ::ffff:0:0:0/96', ['::ffff:0:7f00:1', '::ffff:0:a9fe:a9fe', '::ffff:0:808:808', '::ffff:0:127.0.0.1']],
  ['IPv6 discard-only 100::/64', ['100::', '100::1', '100:0:0:0:ffff:ffff:ffff:ffff']],
  ['IPv6 site-local fec0::/10', ['fec0::1', 'feff:ffff::1']],
  ['IPv6 benchmarking 2001:2::/48', ['2001:2::1', '2001:2:0:ffff::1']],
  ['IPv4 benchmarking 198.18.0.0/15', ['198.18.0.1', '198.19.255.254']],
  ['IPv4 IETF protocol assignments 192.0.0.0/24', ['192.0.0.1', '192.0.0.255']],
  ['IPv4-mapped loopback and link-local', ['::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:169.254.169.254', '0:0:0:0:0:ffff:a9fe:a9fe']],
  ['loopback and unspecified stay refused', ['::1', '::']]
];

describe('#2661 — every special-purpose range is refused', () => {
  for (const [range, addresses] of NEVER_OPENABLE) {
    it(`${range} is refused by default, and no allow-list opens it`, () => {
      for (const ip of addresses) {
        expect(isAddressAllowed(ip, CLOSED), `${ip} by default`).toBe(false);
        expect(isMechanismDenied(ip), `${ip} is mechanism-tier`).toBe(true);
        expect(isAddressAllowed(ip, OPEN_EVERYTHING), `${ip} with everything allowed`).toBe(false);
        expect(
          isAddressAllowed(ip, { deniedRanges: [], allowedRanges: [`${ip}/${ip.includes(':') ? 128 : 32}`] }),
          `${ip} allowed by its own host range`
        ).toBe(false);
      }
    });
  }

  it('does not judge the dotted tail of ::a.b.c.d as the IPv4-mapped address (a parser differential)', () => {
    // ipaddr.js reads `::8.8.8.8` as ::ffff:808:808 (public), the system resolver as ::808:808.
    expect(isAddressAllowed('::8.8.8.8', CLOSED)).toBe(false);
    expect(isAddressAllowed('::ffff:8.8.8.8', CLOSED)).toBe(true);
    expect(isAddressAllowed('::ffff:808:808', CLOSED)).toBe(true);
    expect(isAddressAllowed('::ffff:10.0.0.1', CLOSED)).toBe(false);
  });

  it('refuses a dotted tail it cannot read cleanly', () => {
    for (const ip of ['::300.1.1.1', '::1.2.3', '::1.2.3.4.5', '64:ff9b::256.0.0.1']) {
      expect(isAddressAllowed(ip, CLOSED), ip).toBe(false);
    }
  });

  it('lets a NAT64 or 6to4 address through only when its IPv4 destination is public', () => {
    for (const ip of ['64:ff9b::808:808', '64:ff9b::8.8.8.8', '64:ff9b::1.1.1.1', '2002:808:808::1', '2002:101:101::']) {
      expect(isAddressAllowed(ip, CLOSED), ip).toBe(true);
    }
    for (const ip of ['64:ff9b::a00:1', '64:ff9b::7f00:1', '64:ff9b::169.254.169.254', '2002:a00:1::', '2002:7f00:1::1', '2002:c612:1::1']) {
      expect(isAddressAllowed(ip, CLOSED), ip).toBe(false);
    }
  });

  it('does not touch what must stay reachable', () => {
    for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', '2001:4860:4860::8888', '2a00:1450:4001::200e', '2001:200::1', '198.17.255.255', '198.20.0.1', '192.0.1.1', '192.0.2.1']) {
      expect(isAddressAllowed(ip, CLOSED), ip).toBe(true);
    }
  });

  it('reports an allow-list entry that reaches one of the new ranges, at boot', () => {
    for (const range of ['::/96', '::7f00:1/128', '::ffff:0:0:0/96', '100::/64', 'fec0::/10', '2001:2::/48', '198.18.0.0/15', '192.0.0.0/24', '64:ff9b:1::/48']) {
      expect(reconcilePolicy([], [range]).conflicts.length, range).toBeGreaterThan(0);
    }
  });
});

describe('#2661 — an operator can refuse a whole transition prefix', () => {
  it('denies NAT64 and 6to4 wholesale, even for a public IPv4 inside', () => {
    const policy: EgressPolicy = { deniedRanges: ['64:ff9b::/96', '2002::/16'], allowedRanges: [] };
    expect(isAddressAllowed('64:ff9b::808:808', policy)).toBe(false);
    expect(isAddressAllowed('2002:808:808::1', policy)).toBe(false);
    expect(isAddressAllowed('8.8.8.8', policy)).toBe(true);
    expect(isAddressAllowed('2606:4700:4700::1111', policy)).toBe(true);
  });

  it('still lets a denied IPv4 range catch the address a transition prefix carries', () => {
    const policy: EgressPolicy = { deniedRanges: ['8.8.8.0/24'], allowedRanges: [] };
    expect(isAddressAllowed('64:ff9b::808:808', policy)).toBe(false);
    expect(isAddressAllowed('2002:808:808::1', policy)).toBe(false);
    expect(isAddressAllowed('::ffff:8.8.8.8', policy)).toBe(false);
  });

  it('opens NAT64 to a LAN only by allowing the IPv4 range it reaches, not the prefix', () => {
    expect(isAddressAllowed('64:ff9b::c0a8:4414', LAN)).toBe(true); // 192.168.68.20
    expect(isAddressAllowed('64:ff9b::c0a8:101', LAN)).toBe(false); // 192.168.1.1
    const prefix: EgressPolicy = { deniedRanges: [], allowedRanges: ['64:ff9b::/96', '2002::/16'] };
    expect(isAddressAllowed('64:ff9b::a00:1', prefix)).toBe(false);
    expect(isAddressAllowed('2002:a00:1::', prefix)).toBe(false);
  });
});

describe('#2661 — the URL check and the connect-time lookup refuse the same addresses', () => {
  const resolverTo =
    (addresses: string[]): Resolver =>
      (_host, _opts, cb) =>
        cb(
          null,
          addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))
        );

  const everyRefused = NEVER_OPENABLE.flatMap(([, ips]) => ips.filter((ip) => ip.includes(':')));

  const lookupError = (addresses: string[]) =>
    new Promise<NodeJS.ErrnoException | null>((resolve) =>
      (guardedLookup(CLOSED, resolverTo(addresses)) as unknown as (
        h: string,
        o: unknown,
        c: (e: NodeJS.ErrnoException | null) => void
      ) => void)('example.test', { all: true }, (e) => resolve(e))
    );

  it('validateUrl refuses every address above as a bracketed literal', () => {
    for (const ip of everyRefused) {
      expect(validateUrl(`http://[${ip}]/fhir`, CLOSED).ok, ip).toBe(false);
    }
  });

  it('guardedLookup refuses a name that resolves to any address above', async () => {
    for (const ip of everyRefused) {
      expect((await lookupError([ip]))?.code, ip).toBe(ESSRF_BLOCKED);
    }
  });

  it('guardedLookup refuses one bad record among good ones', async () => {
    expect((await lookupError(['8.8.8.8', '::a9fe:a9fe']))?.code).toBe(ESSRF_BLOCKED);
  });
});
