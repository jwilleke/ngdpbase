/**
 * #2780 — any signed-in user (Jim, 2026-12-16) on a trusted network (the VPN) with two kinds of
 * proof may add a passkey without already holding one. Only that: another
 * network, a stale or one-proof sign-in, a token, or an empty
 * list keep today's step-up.
 */
vi.unmock('../../providers/FileCredentialsProvider');

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import AuthManager from '../AuthManager';
import { CREDENTIALS_KEY_ENV } from '../../providers/BaseCredentialsProvider';

const NETWORKS_KEY = 'ngdpbase.auth.passkey-enrolment.trusted-networks';
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
const pwd = (at: string) => ({ authproviderid: 'password', amr: ['pwd'], aal: 1, at });
const email = (at: string) => ({ authproviderid: 'magic-link', amr: ['email'], aal: 1, at });
const signIn = (factors: unknown[]) => ({ provider: 'password', factors, amr: ['pwd', 'email'], aal: 1, acr: 'aal1', mfa: true, at: 'now' });

const admin = (over: Record<string, unknown> = {}) => ({
  username: 'jim', roles: ['vault-owner'], stepUpRoles: ['admin', 'vault-owner'], isAuthenticated: true,
  signIn: signIn([pwd(minutesAgo(2)), email(minutesAgo(1))]), ...over
}) as never;
const request = (ip = '192.168.11.2', headers: Record<string, string> = {}, trustProxy: unknown = false) => ({
  ip, headers, app: { get: (k: string) => (k === 'trust proxy' ? trustProxy : undefined) }
}) as never;

describe('passkey enrolment on a trusted network (#2780)', () => {
  let dir: string;
  const savedKey = process.env[CREDENTIALS_KEY_ENV];
  const started = async (networks: unknown = ['192.168.11.0/24'], pdp: Record<string, unknown> = { permits: () => Promise.resolve(false), holds: () => Promise.resolve(true) }) => {
    const audit: Array<Record<string, unknown>> = [];
    const managers: Record<string, unknown> = {
      ConfigurationManager: {
        getProperty: (k: string, d: unknown) => (k === NETWORKS_KEY ? networks
          : k === 'ngdpbase.auth.factors' ? [{ authproviderid: 'passkey' }, { authproviderid: 'password' }]
            : k === 'ngdpbase.auth.step-up' ? { 'max-age-minutes': 60 }
              : k === 'ngdpbase.application-name' ? 'Wiki' : d),
        getCustomProperty: () => undefined,
        getResolvedDataPath: (k: string, d: string) => (k === 'ngdpbase.auth.credentials.file' ? path.join(dir, 'credentials.json') : d),
        isBaseUrlExplicit: () => true,
        getBaseURL: () => 'https://wiki.example.com'
      },
      PolicyDecisionPoint: pdp,
      // admin and user-admin need AAL2 as shipped; the rest AAL1.
      RoleManager: { roleRequiredAal: () => ({ admin: 2, 'user-admin': 2, editor: 1, 'vault-owner': 1 }), operatorRequiredAal: () => ({}) },
      UserManager: { getUser: () => Promise.resolve({ username: 'jim', password: 'scrypt$x' }), recordSignIn: () => Promise.resolve() },
      AuditManager: { logAuditEvent: (e: Record<string, unknown>) => { audit.push(e); return Promise.resolve('a'); } }
    };
    const am = new AuthManager({ getManager: (n: string) => managers[n] ?? null });
    await am.initialize();
    return { am, audit };
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ngdpbase-2780-'));
    process.env[CREDENTIALS_KEY_ENV] = 'test-credentials-key-not-a-secret';
  });
  afterEach(() => {
    if (savedKey === undefined) delete process.env[CREDENTIALS_KEY_ENV]; else process.env[CREDENTIALS_KEY_ENV] = savedKey;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('an admin on the VPN with password and email link is let add a passkey, naming the network', async () => {
    const { am } = await started();
    expect(am.trustedNetworkEnrolment(request(), admin())).toEqual({ network: '192.168.11.0/24', address: '192.168.11.2' });
  });

  test('works for ::ffff:192.168.11.2, the form the 2026-12-12 email showed', async () => {
    const { am } = await started();
    expect(am.trustedNetworkEnrolment(request('::ffff:192.168.11.2'), admin())).toMatchObject({ address: '192.168.11.2' });
  });

  test.each([
    ['an empty list (the default)', () => started([]), request(), admin()],
    ['an address outside the list', () => started(), request('203.0.113.9'), admin()],
    ['a forwarded address with trust proxy off', () => started(), request('192.168.11.2', { 'x-forwarded-for': '192.168.11.2' }), admin()],
    ['an agent token', () => started(), request(), admin({ viaToken: true })],
    ['a share link', () => started(), request(), admin({ viaShare: true })],
    ['a password alone (one kind of proof)', () => started(), request(), admin({ signIn: { ...signIn([pwd(minutesAgo(1))]), amr: ['pwd'], mfa: false } })],
    ['a sign-in older than the step-up window', () => started(), request(), admin({ signIn: signIn([pwd(minutesAgo(200)), email(minutesAgo(199))]) })],
    ['no sign-in record', () => started(), request(), admin({ signIn: undefined })],
    ['not signed in', () => started(), request(), admin({ isAuthenticated: false })]
  ])('is refused for %s', async (_name, boot, req, user) => {
    const { am } = await boot();
    expect(am.trustedNetworkEnrolment(req, user)).toBeNull();
  });

  test('a plain editor with password and email link, inside the range, gets the leave too (Jim, 2026-12-16)', async () => {
    const { am } = await started();
    const editor = admin({ username: 'molly', roles: ['vault-owner', 'editor'], stepUpRoles: undefined });
    expect(am.trustedNetworkEnrolment(request(), editor)).toEqual({ network: '192.168.11.0/24', address: '192.168.11.2' });
  });

  test('a plain editor is refused from outside the range, with one proof, or when stale', async () => {
    const { am } = await started();
    const editor = (over: Record<string, unknown> = {}) => admin({ username: 'molly', roles: ['vault-owner', 'editor'], stepUpRoles: undefined, ...over });
    expect(am.trustedNetworkEnrolment(request('203.0.113.9'), editor())).toBeNull();
    expect(am.trustedNetworkEnrolment(request(), editor({ signIn: { ...signIn([pwd(minutesAgo(1))]), amr: ['pwd'], mfa: false } }))).toBeNull();
    expect(am.trustedNetworkEnrolment(request(), editor({ signIn: signIn([pwd(minutesAgo(200)), email(minutesAgo(199))]) }))).toBeNull();
  });

  test('a signed-in admin holding the admin role right now also counts', async () => {
    const { am } = await started();
    expect(am.trustedNetworkEnrolment(request(), admin({ roles: ['admin'], stepUpRoles: undefined }))).not.toBeNull();
  });

  test('passkey enrolment options are refused without the grant and made with it', async () => {
    const { am } = await started();
    const user = admin();
    await expect(am.passkeyRegistrationOptions(user, 'jim', 'Jim')).rejects.toThrow('Permission denied');
    const grant = am.trustedNetworkEnrolment(request(), user);
    const options = await am.passkeyRegistrationOptions(user, 'jim', 'Jim', grant ?? undefined) as { challenge: string };
    expect(typeof options.challenge).toBe('string');
  });

  test('the grant never lets one account enrol for another', async () => {
    const { am } = await started();
    const grant = am.trustedNetworkEnrolment(request(), admin());
    await expect(am.passkeyRegistrationOptions(admin(), 'molly', 'Molly', grant ?? undefined)).rejects.toThrow('Permission denied');
  });

  test('using the grant is audited as reauth-network, with the address and the network', async () => {
    const { am, audit } = await started();
    const grant = am.trustedNetworkEnrolment(request(), admin());
    await am.recordTrustedNetworkEnrolment({ ip: '192.168.11.2', session: { username: 'jim' } }, grant as never, 'options');
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ eventType: 'reauth-network', user: 'jim', ipAddress: '192.168.11.2', resource: 'account-security', result: 'success', severity: 'medium' });
    expect(JSON.stringify(audit[0])).toContain('192.168.11.0/24');
  });
});
