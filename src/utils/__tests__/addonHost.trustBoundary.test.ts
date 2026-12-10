/**
 * #2259: which job contexts an add-on may mint through the host.
 *
 * An add-on needs `host.systemContext(reason)` for lookups and for the
 * pages it ships, so it stays; what it must not do is name another principal
 * (`jobContextFromSystem`) or another user (`jobContextFromRequest`).
 */
import type { Request } from 'express';
import { buildAddonHost } from '../addonHost';
import { ApiContext } from '../../context/ApiContext';
import { jobContextFromSystem } from '../../context/JobContext';

const engine = {
  getManager: (name: string) => (name === 'PolicyInformationPoint' ? { systemPrincipalName: () => 'svc-test' } : null)
} as never;

const requestOf = (username: string) =>
  ApiContext.from({ userContext: { username, roles: ['admin'], isAuthenticated: true }, session: {} }, engine);

describe('#2259 the contexts an add-on mints through the host', () => {
  const host = buildAddonHost('ledger', {}, undefined, engine);

  test('systemContext is the system principal, stamped with the add-on that asked', () => {
    expect(host.systemContext('ledger: seed')).toMatchObject({ username: 'svc-test', origin: 'boot', addon: 'ledger' });
  });

  test('jobContextFromSystem ignores the principal it is given: a victim cannot be named', () => {
    const ctx = host.jobContextFromSystem('alice', 'ledger: a job for alice');
    expect(ctx).toMatchObject({ username: 'svc-test', origin: 'boot', reason: 'ledger: a job for alice', addon: 'ledger' });
  });

  test('jobContextFromRequest takes the request a route holds', () => {
    expect(host.jobContextFromRequest(requestOf('jim'))).toMatchObject({ username: 'jim', origin: 'request' });
  });

  test('jobContextFromRequest refuses an identity the add-on made up, and says what to pass', () => {
    expect(() => host.jobContextFromRequest({ username: 'jim' })).toThrow(/ApiContext\.from\(req/);
  });

  test('jobContextFromRequest refuses a system context handed back in, so a stamp cannot be laundered', () => {
    expect(() => host.jobContextFromRequest(host.systemContext('ledger: x') as never)).toThrow(/ApiContext\.from\(req/);
    expect(() => host.jobContextFromRequest(jobContextFromSystem('svc-test', 'core made this') as never)).toThrow(/ApiContext\.from\(req/);
  });
});
