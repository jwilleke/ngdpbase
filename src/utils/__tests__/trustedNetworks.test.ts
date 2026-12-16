/**
 * #2780 — the trusted-network list: which address a request really came from,
 * and whether it is inside a listed range. Off when the list is empty; never
 * trusts a forwarded address the server was not told to believe.
 */
import { readTrustedNetworks, trustedNetworkOf, TRUSTED_NETWORKS_KEY } from '../trustedNetworks';

const read = (list: unknown) => (k: string, d?: unknown) => (k === TRUSTED_NETWORKS_KEY ? list : d);
const request = (ip: string | undefined, headers: Record<string, string> = {}, trustProxy: unknown = false) => ({
  ip,
  headers,
  app: { get: (k: string) => (k === 'trust proxy' ? trustProxy : undefined) }
});

describe('the trusted-network list (#2780)', () => {
  test('is off by default: an empty or missing list matches nothing', () => {
    expect(trustedNetworkOf(request('192.168.11.2'), readTrustedNetworks(read(undefined)))).toEqual({ trusted: false, reason: 'no trusted networks are set' });
    expect(trustedNetworkOf(request('192.168.11.2'), readTrustedNetworks(read([])))).toEqual({ trusted: false, reason: 'no trusted networks are set' });
    expect(trustedNetworkOf(request('192.168.11.2'), readTrustedNetworks(read('192.168.11.0/24')))).toMatchObject({ trusted: false });
  });

  test('matches an address inside a listed range and names the range', () => {
    const nets = readTrustedNetworks(read(['192.168.11.0/24']));
    expect(trustedNetworkOf(request('192.168.11.2'), nets)).toEqual({ trusted: true, network: '192.168.11.0/24', address: '192.168.11.2' });
    expect(trustedNetworkOf(request('192.168.12.2'), nets)).toMatchObject({ trusted: false });
  });

  test('an IPv4-mapped IPv6 address (::ffff:192.168.11.2) matches the IPv4 range', () => {
    const nets = readTrustedNetworks(read(['192.168.11.0/24']));
    expect(trustedNetworkOf(request('::ffff:192.168.11.2'), nets)).toMatchObject({ trusted: true, address: '192.168.11.2' });
    expect(trustedNetworkOf(request('::ffff:10.0.0.9'), nets)).toMatchObject({ trusted: false });
  });

  test('an IPv6 range matches IPv6 addresses only', () => {
    const nets = readTrustedNetworks(read(['fd00:11::/64']));
    expect(trustedNetworkOf(request('fd00:11::5'), nets)).toMatchObject({ trusted: true, network: 'fd00:11::/64' });
    expect(trustedNetworkOf(request('192.168.11.2'), nets)).toMatchObject({ trusted: false });
  });

  test('a malformed entry is reported and never matches; the good ones still work', () => {
    const nets = readTrustedNetworks(read(['not-a-range', 42, '192.168.11.0/24', '192.168.11.0/99']));
    expect(nets.malformed).toEqual(['not-a-range', '192.168.11.0/99']);
    expect(trustedNetworkOf(request('192.168.11.2'), nets)).toMatchObject({ trusted: true });
    expect(trustedNetworkOf(request('1.2.3.4'), readTrustedNetworks(read(['not-a-range'])))).toMatchObject({ trusted: false });
  });

  test('a request with no address matches nothing', () => {
    expect(trustedNetworkOf(request(undefined), readTrustedNetworks(read(['0.0.0.0/0'])))).toMatchObject({ trusted: false });
  });

  describe('forwarded headers', () => {
    const nets = readTrustedNetworks(read(['192.168.11.0/24']));

    test('trust proxy off and X-Forwarded-For present: the address is a proxy\'s, so the list is not trusted', () => {
      for (const header of ['x-forwarded-for', 'forwarded', 'x-real-ip']) {
        const out = trustedNetworkOf(request('192.168.11.2', { [header]: '192.168.11.2' }), nets);
        expect(out).toMatchObject({ trusted: false });
        expect((out as { reason: string }).reason).toMatch(/trust-proxy/);
      }
    });

    test('trust proxy off and a spoofed X-Forwarded-For from outside: still not trusted, and the header is never read', () => {
      expect(trustedNetworkOf(request('203.0.113.9', { 'x-forwarded-for': '192.168.11.2' }), nets)).toMatchObject({ trusted: false });
    });

    test('trust proxy off and no forwarded header: the socket address is the client, so it is trusted', () => {
      expect(trustedNetworkOf(request('192.168.11.2'), nets)).toMatchObject({ trusted: true });
    });

    test('trust proxy on: req.ip (already resolved by Express) is used', () => {
      expect(trustedNetworkOf(request('192.168.11.2', { 'x-forwarded-for': '192.168.11.2' }, 1), nets)).toMatchObject({ trusted: true });
      expect(trustedNetworkOf(request('203.0.113.9', { 'x-forwarded-for': '203.0.113.9' }, 1), nets)).toMatchObject({ trusted: false });
    });

    test('trust proxy `true` and a forwarded header: the leftmost, client-written address is what Express reports, so the list is not trusted', () => {
      // Express reads the leftmost X-Forwarded-For entry when `trust proxy` is `true`; a caller can write it (and in octal: 0300.0250.013.02).
      for (const header of ['x-forwarded-for', 'forwarded', 'x-real-ip']) {
        const out = trustedNetworkOf(request('192.168.11.2', { [header]: '192.168.11.2' }, true), nets);
        expect(out).toMatchObject({ trusted: false });
        expect((out as { reason: string }).reason).toMatch(/hop count|subnet/);
      }
    });

    test('trust proxy `true` and no forwarded header: the socket address is the client, so it is trusted', () => {
      expect(trustedNetworkOf(request('192.168.11.2', {}, true), nets)).toMatchObject({ trusted: true });
    });

    test('trust proxy as a hop count, a subnet name or a subnet list: req.ip is believed', () => {
      for (const trustProxy of [1, 'loopback', '10.0.0.0/8', ['loopback', '10.0.0.0/8']]) {
        expect(trustedNetworkOf(request('192.168.11.2', { 'x-forwarded-for': '192.168.11.2' }, trustProxy), nets)).toMatchObject({ trusted: true });
      }
    });
  });
});
