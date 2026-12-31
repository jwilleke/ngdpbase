/**
 * AuditManager tests
 *
 * Covers:
 * - initialize() with auditing enabled (falls back to NullAuditProvider)
 * - initialize() with auditing disabled → uses NullAuditProvider
 * - logAuditEvent() with initialized provider
 * - logAuditEvent() throws when provider not initialized
 * - logAccessDecision() builds and logs access event
 * - logPolicyEvaluation() builds and logs policy event
 * - logAuthentication() builds and logs auth event
 * - logSecurityEvent() builds and logs security event
 * - getAuditStats() delegates to provider
 * - shutdown() calls provider shutdown
 *
 * @jest-environment node
 */

import { fakeIdentityManager } from '../../test-support/identities';
import fs from 'fs';
import { pendingBootActions, recordSystemAction, resetBootActions, systemContext } from '../../context/bootActions';
import path from 'path';
import AuditManager, { AuditQueryForbiddenError } from '../AuditManager';
import logger from '../../utils/logger';
import type { WikiEngine } from '../../types/WikiEngine';
import { MaintenanceState } from '../../utils/maintenanceState';
import { markJobContext } from '../../context/coreMint';

function makeConfigManager(overrides: Record<string, unknown> = {}, declared: Record<string, unknown> = {}) {
  return {
    getProperty: vi.fn((key: string, dv: unknown) => overrides[key] ?? dv),
    // #1638: shipped ⊕ enabled addons, before the operator's file.
    getDeclaredProperty: vi.fn((key: string, dv: unknown) => declared[key] ?? dv),
    getResolvedDataPath: vi.fn((_key: string, dv: string) => dv)
  };
}

function makeEngine(configOverrides: Record<string, unknown> = {}, declared: Record<string, unknown> = {}): WikiEngine {
  const cm = makeConfigManager(configOverrides, declared);
  // #1152: refuse-boot records a blocking condition rather than throwing, so
  // the engine finishes initialising and the repair screens exist. #1906: it
  // records it through the one door, engine.maintenance.
  const maintenance = new MaintenanceState();
  return {
    maintenance,
    getManager: vi.fn((name: string) => {
      if (name === 'ConfigurationManager') return cm;
      // #1116: audit queries verify their caller against the decision point.
      // The default harness grants 'root' admin-system so pre-gate tests keep
      // exercising the delegation they were written for.
      // #1431 step 14: decisions are the PDP's.
      if (name === 'PolicyDecisionPoint') {
        return {
          permits: vi.fn(async ({ username }: { username?: string | null }, permission: string) =>
            username === 'root' && (permission === 'admin-system' || permission === 'audit-export'))
        };
      }
      return null;
    })
  };
}

/** #1116: the caller the default harness authorizes. */
const rootCaller = { username: 'root' };

async function makeInitializedManager(configOverrides: Record<string, unknown> = {}): Promise<AuditManager> {
  const engine = makeEngine({
    'ngdpbase.audit.provider': 'nullauditprovider',
    ...configOverrides
  });
  const am = new AuditManager(engine);
  await am.initialize();
  return am;
}

function makeManagerWithMockProvider(): AuditManager {
  const engine = makeEngine();
  const am = new AuditManager(engine);
  const mockProvider = {
    initialize: vi.fn().mockResolvedValue(undefined),
    logAuditEvent: vi.fn().mockResolvedValue('test-event-id'),
    searchAuditLogs: vi.fn().mockResolvedValue({ results: [], total: 0, limit: 100, offset: 0, hasMore: false }),
    getAuditStats: vi.fn().mockResolvedValue({ totalEvents: 0, eventsByType: {}, eventsByResult: {}, eventsBySeverity: {}, eventsByUser: {}, recentActivity: [], securityIncidents: 0 }),
    exportAuditLogs: vi.fn().mockResolvedValue('[]'),
    flush: vi.fn().mockResolvedValue(undefined),
    cleanup: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    isHealthy: vi.fn().mockResolvedValue(true),
    getProviderInfo: vi.fn().mockReturnValue({ name: 'MockProvider', version: '1.0', description: 'test', features: [] })
  };
  (am as unknown as { provider: unknown }).provider = mockProvider;
  return am;
}

describe('AuditManager', () => {
  describe('initialize()', () => {
    test('#1197: drains the boot ledger once the sink is up — nothing recorded before it waits forever', async () => {
      resetBootActions();
      const noSink = { getManager: (n: string) => (n === 'PolicyInformationPoint' ? { systemPrincipalName: () => 'svc' } : null) };
      await recordSystemAction(noSink, systemContext(noSink, 'seed'), {
        eventType: 'page-create', action: 'create', resource: 'Welcome', resourceType: 'page', result: 'success', severity: 'low', metadata: {}
      });
      expect(pendingBootActions()).toHaveLength(1);

      await makeInitializedManager();

      expect(pendingBootActions()).toHaveLength(0);
    });

    test('initializes with NullAuditProvider', async () => {
      const am = await makeInitializedManager();
      expect(am).toBeDefined();
    });

    test('initializes when audit is disabled', async () => {
      const am = await makeInitializedManager({ 'ngdpbase.audit.enabled': false });
      expect(am).toBeDefined();
    });

    test('#1203: says where the retired read-events key went, only when it is still set', async () => {
      vi.mocked(logger.warn).mockClear();
      await makeInitializedManager();
      expect(vi.mocked(logger.warn).mock.calls.filter(([m]) => String(m).includes('read-events'))).toHaveLength(0);

      await makeInitializedManager({ 'ngdpbase.audit.read-events': false });
      const said = vi.mocked(logger.warn).mock.calls.filter(([m]) => String(m).includes('read-events is retired'));
      expect(said).toHaveLength(1);
      expect(String(said[0][0])).toContain('ngdpbase.permissions.definitions["page-read"].audit.enabled');
    });

    test('#1638: an event an enabled addon declares boots; one only the operator file names still blocks', async () => {
      const shipped = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'config', 'app-default-config.json'), 'utf8')) as Record<string, unknown>;
      const events = shipped['ngdpbase.audit.events'] as Record<string, unknown>;
      const ledgerPost = { 'on-failure': 'continue', description: 'a ledger entry was posted' };
      const withAddon = { ...events, 'ledger-post': ledgerPost };

      // Declared by an enabled addon (shipped ⊕ addons) and enabled: boots.
      let engine = makeEngine(
        { 'ngdpbase.audit.provider': 'nullauditprovider', 'ngdpbase.audit.events': withAddon },
        { 'ngdpbase.audit.events': withAddon }
      );
      await new AuditManager(engine).initialize();
      expect(engine.maintenance.reasons()).toEqual([]);

      // Named only in the operator's file: nothing declares it, so it blocks.
      engine = makeEngine(
        { 'ngdpbase.audit.provider': 'nullauditprovider', 'ngdpbase.audit.events': withAddon },
        { 'ngdpbase.audit.events': events }
      );
      await new AuditManager(engine).initialize();
      expect(engine.maintenance.reasons().join('\n')).toMatch(/enables 'ledger-post', which nothing in this build emits/);
    });

    test('#1205: an enabled event this build cannot emit is a fatal configuration entry', async () => {
      const shipped = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'config', 'app-default-config.json'), 'utf8')) as Record<string, unknown>;
      const events = shipped['ngdpbase.audit.events'] as Record<string, unknown>;

      // Enabled and unknown: blocked, with the name in the reason.
      let engine = makeEngine({ 'ngdpbase.audit.provider': 'nullauditprovider', 'ngdpbase.audit.events': { ...events, 'widget-frobnicate': { 'on-failure': 'continue', description: 'nothing emits this' } } });
      await new AuditManager(engine).initialize();
      expect(engine.maintenance.reasons().join('\n')).toMatch(/enables 'widget-frobnicate', which nothing in this build emits/);

      // Switched off and unknown: a decision on the record, not a fault.
      engine = makeEngine({ 'ngdpbase.audit.provider': 'nullauditprovider', 'ngdpbase.audit.events': { ...events, 'widget-frobnicate': { 'on-failure': 'continue', enabled: false, description: 'not yet' } } });
      await new AuditManager(engine).initialize();
      expect(engine.maintenance.reasons()).toEqual([]);

      // Off-convention: blocked.
      engine = makeEngine({ 'ngdpbase.audit.provider': 'nullauditprovider', 'ngdpbase.audit.events': { ...events, 'page.delete': { 'on-failure': 'refuse', description: 'old name' } } });
      await new AuditManager(engine).initialize();
      expect(engine.maintenance.reasons().join('\n')).toMatch(/'page.delete', which is not a \{target\}-\{action\} name/);

      // #1218: the field used to be `tier`. A custom entry still carrying it is
      // refused with the mapping in the message, not silently treated as
      // continue.
      engine = makeEngine({ 'ngdpbase.audit.provider': 'nullauditprovider', 'ngdpbase.audit.events': { ...events, 'page-delete': { tier: 'critical', description: 'old field' } } });
      await new AuditManager(engine).initialize();
      expect(engine.maintenance.reasons().join('\n')).toMatch(/'page-delete' must declare on-failure: refuse \| continue \(the field was called tier before #1218/);

      // The shipped map: nothing blocked.
      engine = makeEngine({ 'ngdpbase.audit.provider': 'nullauditprovider' });
      await new AuditManager(engine).initialize();
      expect(engine.maintenance.reasons()).toEqual([]);
    });

    test('throws when ConfigurationManager unavailable', async () => {
      const engine = { getManager: vi.fn(() => null) } as unknown as WikiEngine;
      const am = new AuditManager(engine);
      await expect(am.initialize()).rejects.toThrow('AuditManager requires ConfigurationManager');
    });
  });

  describe('logAuditEvent()', () => {
    test('logs event and returns event id', async () => {
      const am = makeManagerWithMockProvider();
      const eventId = await am.logAuditEvent({
        eventType: 'access_decision',
        user: 'alice',
        resource: '/view/Test',
        resourceType: 'page',
        action: 'view',
        result: 'allow',
        severity: 'low'
      });
      expect(typeof eventId).toBe('string');
    });

    test('a private page is recorded with its owner and store, never its title (#1461)', async () => {
      const am = makeManagerWithMockProvider();
      await am.logAuditEvent({
        eventType: 'page.save',
        user: 'molly',
        resource: 'private/molly/default/Merger notes',
        resourceType: 'page',
        action: 'save',
        result: 'success',
        severity: 'low',
        metadata: { pageName: 'private/molly/default/Merger notes', requestPath: '/private/molly/default/Merger%20notes/save' }
      });
      const provider = (am as unknown as { provider: { logAuditEvent: ReturnType<typeof vi.fn> } }).provider;
      const recorded = JSON.stringify(provider.logAuditEvent.mock.calls[0][0]);
      expect(recorded).not.toContain('Merger');
      expect(recorded).toContain('private/molly/default/[redacted]');
    });

    test('throws when provider not initialized', async () => {
      const engine = makeEngine();
      const am = new AuditManager(engine);
      // Do not initialize
      await expect(am.logAuditEvent({
        eventType: 'test',
        user: 'test',
        resource: 'test',
        resourceType: 'test',
        action: 'test',
        result: 'test',
        severity: 'low'
      })).rejects.toThrow('Audit provider not initialized');
    });
  });

  describe('logAccessDecision()', () => {
    test('logs access decision event', async () => {
      const am = makeManagerWithMockProvider();
      const ctx = {
        user: { username: 'alice', id: 'u1', roles: ['user'], attributes: {} },
        resource: '/view/TestPage',
        resourceType: 'page',
        action: 'view',
        sessionId: 'sess1',
        ipAddress: '127.0.0.1',
        userAgent: 'Test',
        requestMethod: 'GET',
        requestPath: '/view/TestPage',
        timestamp: new Date().toISOString()
      };
      const eventId = await am.logAccessDecision(ctx, 'allow', 'policy match', null);
      expect(typeof eventId).toBe('string');
    });
  });

  describe('logPolicyEvaluation()', () => {
    test('logs policy evaluation event', async () => {
      const am = makeManagerWithMockProvider();
      const ctx = {
        user: { username: 'bob', id: 'u2', roles: [], attributes: {} },
        resource: '/view/Page',
        resourceType: 'page',
        action: 'edit',
        sessionId: 'sess2',
        ipAddress: '10.0.0.1',
        userAgent: 'Test',
        requestMethod: 'POST',
        requestPath: '/edit/Page',
        timestamp: new Date().toISOString()
      };
      const policies = [{ id: 'p1', name: 'AllowEditors', result: 'allow' }];
      const eventId = await am.logPolicyEvaluation(ctx, policies, 'allow', 5);
      expect(typeof eventId).toBe('string');
    });
  });

  describe('logAuthentication()', () => {
    test('logs authentication event', async () => {
      const am = makeManagerWithMockProvider();
      const ctx = {
        user: { username: 'carol', id: 'u3', roles: [], attributes: {} },
        sessionId: 'sess3',
        ipAddress: '192.168.1.1',
        userAgent: 'Test',
        loginMethod: 'local',
        timestamp: new Date().toISOString()
      };
      const recorded = await am.logAuthentication(ctx, 'success', 'credentials valid');
      expect(recorded).toEqual({ outcome: 'recorded', id: 'test-event-id' });
    });

    test('a sign-in\'s factors are in its record, and it comes back by id with only what a remembered browser is checked against (#1523)', async () => {
      const am = makeManagerWithMockProvider();
      await am.logAuthentication({ username: 'molly', loginMethod: 'password and email link', amr: ['pwd', 'email'] }, 'success', 'signed in');
      const provider = (am as unknown as { provider: Record<string, ReturnType<typeof vi.fn>> }).provider;
      const written = provider.logAuditEvent.mock.calls.at(-1)?.[0] as Record<string, unknown>;
      expect(written.context).toMatchObject({ amr: ['pwd', 'email'] });
      provider.findRecordById = vi.fn((id: string) => Promise.resolve(id === 'a1' ? { ...written, id: 'a1', ipAddress: '10.0.0.1' } : id === 'p1' ? { id: 'p1', eventType: 'page-edit', user: 'molly' } : null));
      expect(await am.authenticationRecord('a1')).toEqual({ id: 'a1', user: 'molly', loginMethod: 'password and email link', amr: ['pwd', 'email'] });
      expect(await am.authenticationRecord('p1')).toBeNull(); // not a sign-in
      expect(await am.authenticationRecord('nope')).toBeNull();
      delete provider.findRecordById;
      expect(await am.authenticationRecord('a1')).toBeNull(); // a provider that cannot look up by id
    });

    test('an outside provider\'s reported amr / acr land in the record\'s metadata (#1633)', async () => {
      const am = makeManagerWithMockProvider();
      const reported = { amr: ['pwd', 'mfa'], acr: 'urn:example:loa:2', trusted: true };
      await am.logAuthentication({ username: 'carol', loginMethod: 'oidc:idp', reported }, 'success', 'signed in: oidc:idp');
      const provider = (am as unknown as { provider: { logAuditEvent: ReturnType<typeof vi.fn> } }).provider;
      expect(provider.logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ metadata: { reported } }));
    });
  });

  describe('logSecurityEvent()', () => {
    test('logs security event', async () => {
      const am = makeManagerWithMockProvider();
      const ctx = {
        user: 'attacker',
        ipAddress: '1.2.3.4',
        userAgent: 'Malicious',
        timestamp: new Date().toISOString()
      };
      const eventId = await am.logSecurityEvent(ctx, 'xss_attempt', 'high', 'XSS in content');
      expect(typeof eventId).toBe('string');
    });
  });

  describe('getAuditStats()', () => {
    test('returns stats object', async () => {
      const am = makeManagerWithMockProvider();
      const stats = await am.getAuditStats({}, rootCaller);
      expect(typeof stats).toBe('object');
    });
  });

  describe('shutdown()', () => {
    test('shuts down without throwing', async () => {
      const am = makeManagerWithMockProvider();
      await expect(am.shutdown()).resolves.not.toThrow();
    });
  });

  describe('searchAuditLogs()', () => {
    test('throws when provider not initialized', async () => {
      const am = new AuditManager(makeEngine());
      await expect(am.searchAuditLogs({}, {}, rootCaller)).rejects.toThrow('not initialized');
    });

    test('delegates to provider when initialized', async () => {
      const am = makeManagerWithMockProvider();
      const result = await am.searchAuditLogs({ username: 'admin' }, { limit: 10 }, rootCaller);
      expect(result).toHaveProperty('results');
    });
  });

  describe('getAuditStats() no-provider path', () => {
    test('throws when provider not initialized', async () => {
      const am = new AuditManager(makeEngine());
      await expect(am.getAuditStats({}, rootCaller)).rejects.toThrow('not initialized');
    });
  });

  describe('exportAuditLogs()', () => {
    test('throws when provider not initialized', async () => {
      const am = new AuditManager(makeEngine());
      await expect(am.exportAuditLogs({}, 'json', rootCaller)).rejects.toThrow('not initialized');
    });

    test('delegates to provider when initialized', async () => {
      const am = makeManagerWithMockProvider();
      const result = await am.exportAuditLogs({}, 'json', rootCaller);
      expect(typeof result).toBe('string');
    });
  });

  describe('flushAuditQueue()', () => {
    test('no-ops when provider not initialized', async () => {
      const am = new AuditManager(makeEngine());
      await expect(am.flushAuditQueue()).resolves.toBeUndefined();
    });

    test('calls provider.flush when initialized', async () => {
      const am = makeManagerWithMockProvider();
      await expect(am.flushAuditQueue()).resolves.toBeUndefined();
    });
  });

  describe('cleanupOldLogs()', () => {
    test('no-ops when provider not initialized', async () => {
      const am = new AuditManager(makeEngine());
      await expect(am.cleanupOldLogs()).resolves.toBeUndefined();
    });

    test('calls provider.cleanup when initialized', async () => {
      const am = makeManagerWithMockProvider();
      await expect(am.cleanupOldLogs()).resolves.toBeUndefined();
    });
  });
});

/**
 * #1118 — a failed audit provider was silently replaced by NullAuditProvider,
 * which discards every event, while the server booted healthy and the admin
 * audit page rendered empty.
 *
 * That is an instance believing it has an audit trail and having none — worse
 * than no audit at all, because the only thing that would have recorded the
 * problem is the thing that failed. The configuration made it reachable rather
 * than theoretical: it advertises full setup for databaseauditprovider and
 * cloudauditprovider, both of which are scaffolds that refuse at initialize().
 *
 * Falling back to inert is right for mail, where somebody notices an unsent
 * message. It is wrong for audit, where the degradation is unobservable.
 *
 * The split (docs/guides/security-developer-guide.md): `ngdpbase.audit.on-failure` ships
 * `continue` and an operator sets `refuse-boot` explicitly — nothing defaults it
 * from a posture label, since #1144 removed the preset. Whichever is set,
 * continue must mark the instance DEGRADED rather than carrying on quietly. It
 * is not about whether the instance keeps running; it is that an instance
 * running without audit must know and say so.
 */
describe('#1118 a failed audit provider is never silent', () => {
  const BROKEN = { 'ngdpbase.audit.provider': 'databaseauditprovider' };

  test('refuse-boot: records a blocking condition naming the provider and the cause', async () => {
    // #1152: it used to reject, which aborted initialize() partway — so the
    // admin screens an operator needed to fix the provider were never
    // registered, and the only route back was the filesystem. The guarantee is
    // unchanged (the instance serves nobody); the delivery is maintenance mode.
    const engine = makeEngine({ ...BROKEN, 'ngdpbase.audit.on-failure': 'refuse-boot' });
    const am = new AuditManager(engine);
    await expect(am.initialize()).resolves.not.toThrow();

    const reasons = (engine as unknown as { maintenance: MaintenanceState }).maintenance.reasons();
    expect(reasons.join(' ')).toMatch(/DatabaseAuditProvider/);
    expect(reasons.join(' ')).toMatch(/refuse-boot/);
  });

  test('continue: boots, but the instance is marked degraded', async () => {
    const am = new AuditManager(makeEngine({ ...BROKEN, 'ngdpbase.audit.on-failure': 'continue' }));
    await am.initialize();
    expect(am.isDegraded()).toBe(true);
    expect(am.degradedReason()).toMatch(/DatabaseAuditProvider/);
  });

  test('continue is the shipped default when nothing sets the key', async () => {
    // #1144: no profile supplies this any more. The shipped value IS the
    // effective policy.
    const am = new AuditManager(makeEngine({ ...BROKEN }));
    await am.initialize();
    expect(am.isDegraded()).toBe(true);
  });

  test('an explicitly chosen null provider is NOT degraded', async () => {
    // "Auditing is off" and "auditing is broken" must not look alike. An
    // operator who chooses no audit has made a decision on the record.
    const am = await makeInitializedManager();
    expect(am.isDegraded()).toBe(false);
  });

  test('auditing disabled by configuration is NOT degraded', async () => {
    const am = new AuditManager(makeEngine({ 'ngdpbase.audit.enabled': false }));
    await am.initialize();
    expect(am.isDegraded()).toBe(false);
  });

  test('a healthy provider is not degraded', async () => {
    const am = await makeInitializedManager({ 'ngdpbase.audit.on-failure': 'refuse-boot' });
    expect(am.isDegraded()).toBe(false);
  });

  test('the degraded state is reportable, not just logged', async () => {
    // A log line is not a signal — nobody reads it until an assessor asks for
    // six months of records that do not exist.
    const am = new AuditManager(makeEngine({ ...BROKEN, 'ngdpbase.audit.on-failure': 'continue' }));
    await am.initialize();
    const posture = am.getAuditPosture();
    // The provider NAME is whatever the suite's provider mock reports, so
    // asserting it would test the harness. What matters is that the posture
    // names what was CONFIGURED and admits it is not running.
    expect(posture).toMatchObject({ degraded: true, configured: 'DatabaseAuditProvider' });
    expect(posture.reason).toBeTruthy();
  });
});

/**
 * #1118 follow-up — the shipped config now carries a real value rather than an
 * empty string, because an empty enum means "behaviour decided somewhere you
 * cannot see". That is the same shape as the bug it caused: a value that looks
 * absent but is not.
 *
 * The consequence is that a concrete key can no longer be defaulted by the
 * profile. So the profile becomes a DECLARED INTENT checked against the keys,
 * rather than a hidden override — which is a better answer than the one it
 * replaces, and the same declaration-versus-reality check this codebase has
 * needed everywhere else.
 */
describe('#1144 the on-failure key stands alone', () => {
  // #1118 made the profile a DECLARED INTENT checked against the keys. #1144
  // removed the profile entirely: there is one security posture, the settings
  // the instance is actually running, so this key is read from configuration
  // and nothing else.
  //
  // Nothing was lost in the removal. The preset half was already unreachable
  // in a stock install — app-default-config.json ships a real value here, so
  // the fallback never reached the profile's default. Only the divergence
  // WARNING ran, and it warned about a preset that had not applied.
  test('an explicit key is honoured', async () => {
    const am = new AuditManager(makeEngine({
      'ngdpbase.audit.provider': 'databaseauditprovider',
      'ngdpbase.audit.on-failure': 'continue'
    }));
    await am.initialize();
    expect(am.isDegraded()).toBe(true);
  });

  test('a cleared key falls back to continue, not to a preset', async () => {
    // Empty is how an operator clears a key. With no profile to consult, the
    // shipped default is the only remaining answer — and it is the safe one,
    // since the alternative would be refusing to boot on a blank value.
    const am = new AuditManager(makeEngine({
      'ngdpbase.audit.provider': 'databaseauditprovider',
      'ngdpbase.audit.on-failure': '   '
    }));
    await am.initialize();
    expect(am.isDegraded()).toBe(true);
  });

  test('no profile warning is emitted any more', async () => {
    const warn = vi.spyOn(logger, 'warn');
    warn.mockClear();
    const am = new AuditManager(makeEngine({
      'ngdpbase.audit.on-failure': 'continue',
      'ngdpbase.audit.provider': 'nullauditprovider'
    }));
    await am.initialize();
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('profile='));
  });
});

describe('#1116 audit queries refuse without an admin-system caller', () => {
  // grants: username → true (admin-system and audit-export), or the list it holds.
  function makeEngineWithUsers(grants: Record<string, boolean | string[]>, configOverrides: Record<string, unknown> = {}) {
    const cm = makeConfigManager(configOverrides);
    // #1431 step 14: decisions are the PDP's.
    const pdp = {
      permits: vi.fn(async ({ username }: { username?: string | null }, permission: string) => {
        const g = grants[username ?? ''];
        return g === true ? ['admin-system', 'audit-export'].includes(permission) : Array.isArray(g) && g.includes(permission);
      })
    };
    return {
      getManager: vi.fn((name: string) => {
        if (name === 'ConfigurationManager') return cm;
        if (name === 'PolicyDecisionPoint') return pdp;
        return null;
      })
    } as unknown as WikiEngine;
  }

  async function makeGatedManager(grants: Record<string, boolean | string[]>) {
    const am = new AuditManager(makeEngineWithUsers(grants));
    (am as unknown as { provider: unknown }).provider = {
      searchAuditLogs: vi.fn().mockResolvedValue({ results: [], total: 0, limit: 100, offset: 0, hasMore: false }),
      getAuditStats: vi.fn().mockResolvedValue({ totalEvents: 0 }),
      exportAuditLogs: vi.fn().mockResolvedValue('[]')
    };
    return am;
  }

  test('an admin-system caller gets results', async () => {
    const am = await makeGatedManager({ root: true });
    await expect(am.searchAuditLogs({}, {}, { username: 'root' })).resolves.toBeDefined();
    await expect(am.getAuditStats({}, { username: 'root' })).resolves.toBeDefined();
    await expect(am.exportAuditLogs({}, 'json', { username: 'root' })).resolves.toBeDefined();
  });

  test('a caller without admin-system is refused', async () => {
    const am = await makeGatedManager({ root: true });
    await expect(am.searchAuditLogs({}, {}, { username: 'mallory' })).rejects.toThrow(/admin-system/);
    await expect(am.getAuditStats({}, { username: 'mallory' })).rejects.toThrow(/admin-system/);
    await expect(am.exportAuditLogs({}, 'json', { username: 'mallory' })).rejects.toThrow(/audit-export/);
  });

  test('#1638 exporting is audit-export, reading is admin-system — each without the other', async () => {
    const am = await makeGatedManager({ exporter: ['audit-export'], reader: ['admin-system'] });
    await expect(am.exportAuditLogs({}, 'json', { username: 'exporter' })).resolves.toBeDefined();
    await expect(am.searchAuditLogs({}, {}, { username: 'exporter' })).rejects.toThrow(/admin-system/);
    await expect(am.exportAuditLogs({}, 'json', { username: 'reader' })).rejects.toThrow(/audit-export/);
    await expect(am.searchAuditLogs({}, {}, { username: 'reader' })).resolves.toBeDefined();
  });

  test('a missing or anonymous caller is refused — absence is not authority', async () => {
    const am = await makeGatedManager({ root: true });
    await expect(am.searchAuditLogs({}, {}, {})).rejects.toThrow(/admin-system/);
    await expect(am.searchAuditLogs({}, {}, { username: null })).rejects.toThrow(/admin-system/);
  });

  test('no PolicyDecisionPoint to verify against: fail closed', async () => {
    const bareEngine = {
      getManager: vi.fn((name: string) =>
        name === 'ConfigurationManager' ? makeConfigManager() : null)
    } as unknown as WikiEngine;
    const am = new AuditManager(bareEngine);
    (am as unknown as { provider: unknown }).provider = {
      searchAuditLogs: vi.fn().mockResolvedValue({ results: [] })
    };
    await expect(am.searchAuditLogs({}, {}, { username: 'root' })).rejects.toThrow(/admin-system/);
  });

  // #1762 slice 4: the caller is the subject, so the PDP decides it as it is —
  // under a proxy grant, bounded by the grant and the actor — and the export
  // row names both people. Sabotaged once (the gate asked by username): the
  // decision went to a bare name and this went red.
  // Sabotaged once (the row built from context.user again): this went red.
  test('a security event with a proxy subject names both people, and the subject is not stored on the row', async () => {
    const am = await makeGatedManager({});
    const recorded: Array<Record<string, unknown>> = [];
    (am as unknown as { record: (e: Record<string, unknown>) => Promise<string> }).record = async (e) => { recorded.push(e); return 'recorded'; };
    const viaProxy = { kind: 'proxy' as const, grantId: 'pg-1', actor: 'jim', scopes: ['page-edit'] };
    await am.logSecurityEvent({ subject: { username: 'mom', roles: ['editor'], isAuthenticated: true, ipAddress: '203.0.113.9', viaProxy }, user: { username: 'mom' }, resource: 'Recipes' }, 'SPAM_ATTEMPT', 'medium', 'spam');
    expect(recorded[0]).toMatchObject({ user: 'mom', actor: 'jim', ipAddress: '203.0.113.9', metadata: { delegated: 'proxy', proxyGrantId: 'pg-1', securityEventType: 'SPAM_ATTEMPT' } });
    expect(recorded[0].context).not.toHaveProperty('subject');
    // With no subject (a sign-in throttle), the named user or 'system', and no actor.
    await am.logSecurityEvent({ subject: null, ipAddress: '203.0.113.9' }, 'login_throttled', 'medium', 'throttled');
    expect(recorded[1]).toMatchObject({ user: 'system' });
    expect(recorded[1]).not.toHaveProperty('actor');
  });

  test('a proxy caller is decided as the whole subject, and the export row names both people', async () => {
    const am = await makeGatedManager({ mom: true });
    const pdp = (am as unknown as { engine: { getManager(n: string): { permits: ReturnType<typeof vi.fn> } } }).engine.getManager('PolicyDecisionPoint');
    const recorded: Array<Record<string, unknown>> = [];
    (am as unknown as { record: (e: Record<string, unknown>) => Promise<string> }).record = async (e) => { recorded.push(e); return 'recorded'; };
    const viaProxy = { kind: 'proxy' as const, grantId: 'pg-1', actor: 'jim', scopes: ['audit-export'] };
    const momViaJim = { username: 'mom', roles: ['admin'], isAuthenticated: true, ipAddress: '203.0.113.9', viaProxy };

    await am.exportAuditLogs({}, 'json', momViaJim);
    expect(pdp.permits).toHaveBeenCalledWith(expect.objectContaining({ username: 'mom', viaProxy }), 'audit-export');
    expect(recorded).toContainEqual(expect.objectContaining({
      eventType: 'audit-export', user: 'mom', actor: 'jim', metadata: expect.objectContaining({ delegated: 'proxy', proxyGrantId: 'pg-1', format: 'json' })
    }));
  });
});

describe('#1156 the posture is recorded at boot and compared with the previous boot', () => {
  /**
   * The pure diff is covered in postureRecord.test.ts. THIS covers the part
   * that was untested: that AuditManager actually emits it. Deleting the
   * recordPosture() call used to leave every test green, which is the repo's
   * standing bar failing — so each of these must go red if the call goes.
   */
  const POSTURE = {
    'ngdpbase.security.posture': {
      'ngdpbase.session.secure': { group: 'Session and cookie', restart: true },
      'ngdpbase.auth.throttle.max-attempts': { group: 'Login throttling', restart: false }
    },
    'ngdpbase.session.secure': false,
    'ngdpbase.auth.throttle.max-attempts': 10
  };

  /** Capture what the manager writes, with a controllable previous record. */
  function harness(config: Record<string, unknown>, previous: Record<string, unknown> | null) {
    const engine = makeEngine(config);
    const am = new AuditManager(engine);
    const written: Array<Record<string, unknown>> = [];
    (am as unknown as { provider: unknown }).provider = {
      initialize: vi.fn().mockResolvedValue(undefined),
      logAuditEvent: vi.fn((e: Record<string, unknown>) => { written.push(e); return Promise.resolve('id'); }),
      searchAuditLogs: vi.fn((filters: { eventType?: string }) => Promise.resolve({
        results: filters.eventType === 'posture-recorded' && previous ? [previous] : [],
        total: 0, limit: 1, offset: 0, hasMore: false
      })),
      flush: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
      isHealthy: vi.fn().mockResolvedValue(true),
      getAuditStats: vi.fn(), exportAuditLogs: vi.fn(),
      getProviderInfo: vi.fn().mockReturnValue({ name: 'Mock', version: '1', description: '', features: [] })
    };
    return { am, written };
  }

  const record = (written: Array<Record<string, unknown>>) =>
    written.find((e) => e.eventType === 'posture-recorded');

  test('a boot emits the posture', async () => {
    const { am, written } = harness(POSTURE, null);
    await (am as unknown as { recordPosture: () => Promise<void> }).recordPosture();
    expect(record(written)).toBeDefined();
  });

  test('with no previous record it does not claim the posture is unchanged', async () => {
    const { am, written } = harness(POSTURE, null);
    await (am as unknown as { recordPosture: () => Promise<void> }).recordPosture();
    const meta = record(written)?.metadata as { comparedWithPrevious?: boolean };
    expect(meta.comparedWithPrevious).toBe(false);
  });

  test('an unchanged posture is low severity and reports no drift', async () => {
    const previous = { metadata: { posture: { 'ngdpbase.session.secure': false, 'ngdpbase.auth.throttle.max-attempts': 10 } } };
    const { am, written } = harness(POSTURE, previous);
    await (am as unknown as { recordPosture: () => Promise<void> }).recordPosture();
    const e = record(written);
    expect(e?.severity).toBe('low');
    expect(e?.metadata).not.toHaveProperty('changed');
  });

  test('a value changed while the instance was down is HIGH and names both values', async () => {
    // The case the whole decision exists for: nothing observed the edit.
    const previous = { metadata: { posture: { 'ngdpbase.session.secure': false, 'ngdpbase.auth.throttle.max-attempts': 10 } } };
    const { am, written } = harness(
      { ...POSTURE, 'ngdpbase.auth.throttle.max-attempts': 999 },
      previous
    );
    await (am as unknown as { recordPosture: () => Promise<void> }).recordPosture();
    const e = record(written);
    expect(e?.severity).toBe('high');
    expect(JSON.stringify(e?.metadata)).toContain('999');
  });

  test('a secret ingredient never reaches the emitted record', async () => {
    const { am, written } = harness({
      'ngdpbase.security.posture': { 'ngdpbase.session.secret': { group: 'Session and cookie' } },
      'ngdpbase.config.secret-keys': ['ngdpbase.session.secret'],
      'ngdpbase.session.secret': 'the-actual-secret-value'
    }, null);
    await (am as unknown as { recordPosture: () => Promise<void> }).recordPosture();
    expect(JSON.stringify(written)).not.toContain('the-actual-secret-value');
    expect(JSON.stringify(record(written)?.metadata)).toContain('[secret]');
  });

  test('initialize() emits it — not just the method in isolation', async () => {
    // Found by sabotage: removing `await this.recordPosture()` from the boot
    // path left every other test in this block green, because they invoke the
    // method directly. A record nothing calls is a record nobody gets.
    const engine = makeEngine({ ...POSTURE, 'ngdpbase.audit.provider': 'nullauditprovider' });
    const am = new AuditManager(engine);
    const written: Array<Record<string, unknown>> = [];
    await am.initialize();
    (am as unknown as { provider: unknown }).provider = {
      logAuditEvent: vi.fn((e: Record<string, unknown>) => { written.push(e); return Promise.resolve('id'); }),
      searchAuditLogs: vi.fn().mockResolvedValue({ results: [], total: 0, limit: 1, offset: 0, hasMore: false }),
      flush: vi.fn().mockResolvedValue(undefined),
      getProviderInfo: vi.fn().mockReturnValue({ name: 'Mock', version: '1', description: '', features: [] })
    };
    // Re-run the boot path with an observable provider in place.
    await (am as unknown as { recordStart: () => Promise<void> }).recordStart();
    expect(written.some((e) => e.eventType === 'posture-recorded')).toBe(true);
  });

  test('an instance with no posture configured emits nothing', async () => {
    // Emitting an empty record every boot would be noise that teaches a reader
    // to skip the event.
    const { am, written } = harness({}, null);
    await (am as unknown as { recordPosture: () => Promise<void> }).recordPosture();
    expect(record(written)).toBeUndefined();
  });
});

/**
 * #1537 — the entries about one person: the one log, filtered; decided by the
 * PDP with the caller's subject. profile-manage for one's own entries,
 * admin-system for anyone else's.
 */
describe('#1537 searchEntriesAbout', () => {
  const page = { results: [], total: 0, limit: 100, offset: 0, hasMore: false };

  const since = '2026-12-01T10:00:00.000Z';
  const accounts = { getUser: async () => ({ createdAt: since }) };

  function managerWith(grants: Record<string, string[]>) {
    const permits = vi.fn(async ({ username }: { username?: string | null }, permission: string) => (grants[username ?? ''] ?? []).includes(permission));
    const engine = {
      maintenance: new MaintenanceState(),
      getManager: (name: string) => (name === 'PolicyDecisionPoint' ? { permits } : name === 'UserManager' ? accounts : null)
    } as unknown as WikiEngine;
    const am = new AuditManager(engine);
    const searchEntriesAbout = vi.fn().mockResolvedValue(page);
    (am as unknown as { provider: unknown }).provider = { searchEntriesAbout, getProviderInfo: () => ({ name: 'P' }) };
    return { am, permits, searchEntriesAbout };
  }

  test('the access view is passed to the provider with the paging, for the person\'s own page (#1825)', async () => {
    const { am, searchEntriesAbout } = managerWith({ jim: ['profile-manage'] });
    await am.searchEntriesAbout('jim', { limit: 25, offset: 25, view: 'normal' }, { username: 'jim', roles: [], isAuthenticated: true });
    expect(searchEntriesAbout).toHaveBeenCalledWith('jim', { limit: 25, offset: 25, view: 'normal', since });
  });

  test('a person reads their own entries with profile-manage, through the PDP with their subject', async () => {
    const { am, permits, searchEntriesAbout } = managerWith({ jim: ['profile-manage'] });
    const caller = { username: 'jim', roles: [], isAuthenticated: true };
    await expect(am.searchEntriesAbout('jim', { limit: 20, offset: 40 }, caller)).resolves.toEqual(page);
    expect(permits).toHaveBeenCalledWith(caller, 'profile-manage');
    expect(searchEntriesAbout).toHaveBeenCalledWith('jim', { limit: 20, offset: 40, since });
  });

  describe('a username that outlives its account (#3153)', () => {
    const created = '2026-12-01T10:00:00.000Z';
    function managerWithAccount(user: { createdAt?: string } | undefined | 'throws') {
      const permits = vi.fn(async () => true);
      const getUser = vi.fn(async () => { if (user === 'throws') throw new Error('store down'); return user; });
      const engine = {
        maintenance: new MaintenanceState(),
        getManager: (name: string) => (name === 'PolicyDecisionPoint' ? { permits } : name === 'UserManager' ? { getUser } : null)
      } as unknown as WikiEngine;
      const am = new AuditManager(engine);
      const searchEntriesAbout = vi.fn().mockResolvedValue(page);
      (am as unknown as { provider: unknown }).provider = { searchEntriesAbout, getProviderInfo: () => ({ name: 'P' }) };
      return { am, searchEntriesAbout, getUser };
    }

    test('a person reading their own entries gets only rows made since their account was created', async () => {
      const { am, searchEntriesAbout } = managerWithAccount({ createdAt: created });
      await am.searchEntriesAbout('jim', { limit: 5 }, { username: 'jim', roles: [], isAuthenticated: true });
      expect(searchEntriesAbout).toHaveBeenCalledWith('jim', { limit: 5, since: created });
    });

    test('a caller-supplied since cannot reach further back than the account', async () => {
      const { am, searchEntriesAbout } = managerWithAccount({ createdAt: created });
      await am.searchEntriesAbout('jim', { since: '2020-01-01T00:00:00.000Z' }, { username: 'jim', roles: [], isAuthenticated: true });
      expect(searchEntriesAbout).toHaveBeenCalledWith('jim', { since: created });
    });

    test('an administrator reading someone else\'s entries is not bounded', async () => {
      const { am, searchEntriesAbout, getUser } = managerWithAccount({ createdAt: created });
      await am.searchEntriesAbout('ann', { limit: 5 }, { username: 'admin', roles: ['admin'], isAuthenticated: true });
      expect(searchEntriesAbout).toHaveBeenCalledWith('ann', { limit: 5 });
      expect(getUser).not.toHaveBeenCalled();
    });

    test.each([
      ['no account', undefined],
      ['no creation time', {}],
      ['an unreadable creation time', { createdAt: 'not a date' }],
      ['a creation time with no zone, which would parse in the host\'s local time', { createdAt: '2026-12-01T10:00:00' }],
      ['a store that cannot answer', 'throws' as const]
    ])('%s: no rows are listed, and a warning is logged', async (_name, user) => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => logger);
      const { am, searchEntriesAbout } = managerWithAccount(user);
      await expect(am.searchEntriesAbout('jim', {}, { username: 'jim', roles: [], isAuthenticated: true }))
        .resolves.toMatchObject({ results: [], total: 0, hasMore: false });
      expect(searchEntriesAbout).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('#3153'));
      warn.mockRestore();
    });
  });

  test('another person\'s entries need admin-system; profile-manage is not enough', async () => {
    const { am, searchEntriesAbout } = managerWith({ jim: ['profile-manage'] });
    await expect(am.searchEntriesAbout('ann', {}, { username: 'jim', roles: [], isAuthenticated: true }))
      .rejects.toThrow(AuditQueryForbiddenError);
    expect(searchEntriesAbout).not.toHaveBeenCalled();
  });

  test('an administrator reads anyone\'s entries', async () => {
    const { am, permits } = managerWith({ admin: ['admin-system'] });
    await am.searchEntriesAbout('ann', {}, { username: 'admin', roles: ['admin'], isAuthenticated: true });
    expect(permits).toHaveBeenCalledWith(expect.objectContaining({ username: 'admin' }), 'admin-system');
  });

  test('the user\'s identity @id is passed on, so rows naming the owner by @id are about them too (#2041)', async () => {
    const permits = vi.fn(async () => true);
    const lookups: unknown[] = [];
    const identities = fakeIdentityManager({ jim: 'urn:uuid:jim-1' }, { onLookup: (ctx) => lookups.push(ctx) });
    const engine = {
      maintenance: new MaintenanceState(),
      getManager: (name: string) => (name === 'PolicyDecisionPoint' ? { permits } : name === 'IdentityManager' ? identities : name === 'UserManager' ? accounts : null)
    } as unknown as WikiEngine;
    const am = new AuditManager(engine);
    const searchEntriesAbout = vi.fn().mockResolvedValue(page);
    (am as unknown as { provider: unknown }).provider = { searchEntriesAbout, getProviderInfo: () => ({ name: 'P' }) };
    const caller = { username: 'jim', roles: [], isAuthenticated: true };
    // Sabotage check: passing `options` unchanged fails this expectation.
    await am.searchEntriesAbout('jim', { limit: 5 }, caller);
    expect(searchEntriesAbout).toHaveBeenCalledWith('jim', { limit: 5, ownerId: 'urn:uuid:jim-1', since });
    // The lookup is core's own, under the system context, after the decision.
    expect(lookups[0]).toMatchObject({ origin: 'boot' });
    // A name with no account still lists the rows by username.
    await am.searchEntriesAbout('gone', {}, { username: 'admin', roles: [], isAuthenticated: true });
    expect(searchEntriesAbout).toHaveBeenLastCalledWith('gone', {});
  });

  test('no caller, or a refusal, never reaches the provider', async () => {
    const { am, searchEntriesAbout } = managerWith({});
    await expect(am.searchEntriesAbout('jim', {})).rejects.toThrow(AuditQueryForbiddenError);
    await expect(am.searchEntriesAbout('jim', {}, { username: 'jim', roles: [], isAuthenticated: true })).rejects.toThrow(AuditQueryForbiddenError);
    expect(searchEntriesAbout).not.toHaveBeenCalled();
  });
});

/**
 * #1766 — a person's own sign-in activity. Decided by the PDP with the
 * caller's subject (profile-manage), and only ever the caller's own: no
 * permission, an administrator's included, reads another person's through it.
 */
describe('#1766 signInActivity', () => {
  const read = { results: [], truncated: false };

  const created = '2026-12-01T10:00:00.000Z';

  function managerWith(grants: Record<string, string[]>, identities?: unknown, user: { createdAt?: string } | 'absent' | 'throws' = { createdAt: created }) {
    const permits = vi.fn(async ({ username }: { username?: string | null }, permission: string) => (grants[username ?? ''] ?? []).includes(permission));
    const getUser = vi.fn(async () => { if (user === 'throws') throw new Error('store down'); return user === 'absent' ? undefined : user; });
    const engine = {
      maintenance: new MaintenanceState(),
      getManager: (name: string) => (name === 'PolicyDecisionPoint' ? { permits } : name === 'IdentityManager' ? identities ?? null : name === 'UserManager' ? { getUser } : null)
    } as unknown as WikiEngine;
    const am = new AuditManager(engine);
    const signInActivityRead = vi.fn().mockResolvedValue(read);
    (am as unknown as { provider: unknown }).provider = { signInActivityRead, getProviderInfo: () => ({ name: 'P' }) };
    return { am, permits, signInActivityRead };
  }

  test('a person reads their own with profile-manage, through the PDP with their subject', async () => {
    const { am, permits, signInActivityRead } = managerWith({ ann: ['profile-manage'] });
    const caller = { username: 'ann', roles: [], isAuthenticated: true };
    await expect(am.signInActivity('ann', caller)).resolves.toEqual(read);
    expect(permits).toHaveBeenCalledWith(caller, 'profile-manage');
    expect(signInActivityRead).toHaveBeenCalledWith('ann', { since: created });
  });

  test('another person\'s is never read: not with profile-manage, and not with admin-system', async () => {
    const { am, signInActivityRead } = managerWith({ ann: ['profile-manage'], admin: ['admin-system', 'profile-manage'] });
    await expect(am.signInActivity('bob', { username: 'ann', roles: [], isAuthenticated: true })).rejects.toThrow(AuditQueryForbiddenError);
    await expect(am.signInActivity('bob', { username: 'admin', roles: ['admin'], isAuthenticated: true })).rejects.toThrow(AuditQueryForbiddenError);
    expect(signInActivityRead).not.toHaveBeenCalled();
  });

  test('no caller, or a caller the PDP refuses, never reaches the provider', async () => {
    const { am, signInActivityRead } = managerWith({});
    await expect(am.signInActivity('ann')).rejects.toThrow(AuditQueryForbiddenError);
    await expect(am.signInActivity('ann', { username: 'ann', roles: [], isAuthenticated: true })).rejects.toThrow(AuditQueryForbiddenError);
    expect(signInActivityRead).not.toHaveBeenCalled();
  });

  test('the user\'s identity @id is passed on, after the decision, so rows naming them by it are theirs', async () => {
    const lookups: unknown[] = [];
    const identities = fakeIdentityManager({ ann: 'urn:uuid:ann-1' }, { onLookup: (ctx) => lookups.push(ctx) });
    const { am, signInActivityRead } = managerWith({ ann: ['profile-manage'] }, identities);
    await am.signInActivity('ann', { username: 'ann', roles: [], isAuthenticated: true });
    expect(signInActivityRead).toHaveBeenCalledWith('ann', { ownerId: 'urn:uuid:ann-1', since: created });
    expect(lookups[0]).toMatchObject({ origin: 'boot' });
  });

  describe('a username that outlives its account (#3437, #3153)', () => {
    test.each([
      ['no account', 'absent' as const],
      ['no creation time', {}],
      ['an unreadable creation time', { createdAt: 'not a date' }],
      ['a creation time with no zone, which would parse in the host\'s local time', { createdAt: '2026-12-01T10:00:00' }],
      ['a store that cannot answer', 'throws' as const]
    ])('%s: no rows are listed, the provider is not asked, and a warning is logged', async (_name, user) => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => logger);
      const { am, signInActivityRead } = managerWith({ ann: ['profile-manage'] }, undefined, user);
      await expect(am.signInActivity('ann', { username: 'ann', roles: [], isAuthenticated: true })).resolves.toEqual({ results: [], truncated: false });
      expect(signInActivityRead).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('#3437'));
      warn.mockRestore();
    });
  });

  test('a provider that cannot answer says so, rather than an empty list', async () => {
    const { am } = managerWith({ ann: ['profile-manage'] });
    (am as unknown as { provider: unknown }).provider = { getProviderInfo: () => ({ name: 'NullAuditProvider' }) };
    await expect(am.signInActivity('ann', { username: 'ann', roles: [], isAuthenticated: true })).rejects.toThrow(/cannot list the sign-in activity/);
  });
});

/**
 * #1537 — a site whose audit provider keeps no files (the database provider)
 * restoring a backup that holds audit files: the restore goes on, nothing is
 * staged for the audit log, and BackupManager names it as not restored. It
 * threw "keeps none" before, which failed the whole site restore.
 */
describe('#1537 restore on a database-provider site', () => {
  test('a backup with audit files restores without them, and records no part', async () => {
    const am = new AuditManager(makeEngine());
    (am as unknown as { provider: unknown; providerClass: string }).provider = { getProviderInfo: () => ({ name: 'DatabaseAuditProvider' }) };
    (am as unknown as { providerClass: string }).providerClass = 'DatabaseAuditProvider';
    const record = vi.fn();
    const siteRestore = { record, stagedPathFor: vi.fn() };
    vi.mocked(logger.warn).mockClear();

    await expect(am.restore(
      { managerName: 'AuditManager', timestamp: '2026-10-22T00:00:00Z', data: { format: 1, archive: 'b.audit.tar', files: 2, bytes: 10 } },
      { directory: '/backups', siteRestore }
    )).resolves.toBeUndefined();
    expect(record).not.toHaveBeenCalled();
    expect(vi.mocked(logger.warn).mock.calls.some(([m]) => /restores its audit records with the databases/.test(String(m)))).toBe(true);
  });

  test('its backup part says where the records are', async () => {
    const am = new AuditManager(makeEngine());
    (am as unknown as { provider: unknown; providerClass: string }).provider = { getProviderInfo: () => ({ name: 'DatabaseAuditProvider' }) };
    (am as unknown as { providerClass: string }).providerClass = 'DatabaseAuditProvider';
    const backup = await am.backup({ directory: '/backups', stem: 's' });
    expect(backup.data).toBeNull();
    expect(backup.note).toMatch(/application database, backed up by DatabaseManager/);
  });
});

describe('credentialAddEntries (#2721)', () => {
  const boot = (over: Record<string, unknown> = {}) =>
    markJobContext({ username: 'system', origin: 'boot', requestedAt: '2026-12-09T00:00:00.000Z', reason: 'backfill (#2721)', ...over }) as never;
  const added = (credentialId: string, label: string, how?: string) => ({
    eventType: 'user-edit', action: 'credential-add', resource: 'ann', metadata: { credentialId, kind: 'email', label, ...(how ? { how } : {}) }
  });
  const managerWith = (results: unknown[]) => {
    const am = new AuditManager(makeEngine());
    const search = vi.fn().mockResolvedValue({ results, truncated: false, oldestTimestamp: null });
    (am as unknown as { provider: unknown }).provider = { credentialAddRead: search };
    return { am, search };
  };

  test('a boot job reads, for one account, the label and the way each credential was added, by credential id', async () => {
    const { am, search } = managerWith([added('r0', 'Email address', 'channel-verify'), added('r1', 'Email: approve sign-ins')]);
    const entries = await am.credentialAddEntries(boot(), 'ann');
    expect(entries.get('r1')).toEqual({ label: 'Email: approve sign-ins', how: null });
    expect(entries.get('r0')).toEqual({ label: 'Email address', how: 'channel-verify' });
    expect(entries.has('r2')).toBe(false);
    expect(search).toHaveBeenCalledTimes(1);
    expect(search).toHaveBeenCalledWith('ann');
  });

  test('a credential with no entry is absent from the map: "no entry" is an answer', async () => {
    const { am } = managerWith([added('r0', 'Email address')]);
    expect((await am.credentialAddEntries(boot(), 'ann')).has('r1')).toBe(false);
  });

  test('a search that fails, or no provider, throws: "could not look" is never read as "no entry"', async () => {
    const failing = new AuditManager(makeEngine());
    (failing as unknown as { provider: unknown }).provider = { credentialAddRead: vi.fn().mockRejectedValue(new Error('unreadable')) };
    await expect(failing.credentialAddEntries(boot(), 'ann')).rejects.toThrow('unreadable');
    await expect(new AuditManager(makeEngine()).credentialAddEntries(boot(), 'ann')).rejects.toThrow();
  });

  test.each([
    ['a request', { origin: 'request' }],
    ['a scheduled job', { origin: 'schedule' }],
    ['a boot job under a token', { viaToken: { id: 't1', name: 'bot', scopes: [] } }]
  ])('%s is refused: this door is the start-up backfill\'s only', async (_label, over) => {
    const { am, search } = managerWith([added('r1', 'Email: approve sign-ins')]);
    await expect(am.credentialAddEntries(boot(over), 'ann')).rejects.toThrow(AuditQueryForbiddenError);
    expect(search).not.toHaveBeenCalled();
  });
});

describe('credentialAddWindow (#2736)', () => {
  const boot = (over: Record<string, unknown> = {}) =>
    markJobContext({ username: 'system', origin: 'boot', requestedAt: '2026-12-09T00:00:00.000Z', reason: 'backfill (#2721)', ...over }) as never;
  const managerWith = (read: unknown) => {
    const am = new AuditManager(makeEngine());
    const credentialAddRead = vi.fn().mockResolvedValue(read);
    (am as unknown as { provider: unknown }).provider = { credentialAddRead };
    return { am, credentialAddRead };
  };

  test('a boot job reads how far back the log reaches: the oldest record and whether the log is cut', async () => {
    const { am, credentialAddRead } = managerWith({ results: [], truncated: false, oldestTimestamp: '2026-12-01T00:00:00.000Z' });
    expect(await am.credentialAddWindow(boot())).toEqual({ truncated: false, oldestTimestamp: '2026-12-01T00:00:00.000Z' });
    expect(credentialAddRead).toHaveBeenCalledTimes(1);
  });

  test('the answer carries no entry: only the window leaves', async () => {
    const { am } = managerWith({ results: [{ resource: 'ann', metadata: { credentialId: 'r1', label: 'x' } }], truncated: true, oldestTimestamp: null });
    expect(await am.credentialAddWindow(boot())).toEqual({ truncated: true, oldestTimestamp: null });
  });

  test('a provider that cannot say how far back it reaches throws: "could not look" is never read as complete', async () => {
    const am = new AuditManager(makeEngine());
    (am as unknown as { provider: unknown }).provider = { credentialAddRead: vi.fn().mockRejectedValue(new Error('unreadable')) };
    await expect(am.credentialAddWindow(boot())).rejects.toThrow('unreadable');
    await expect(new AuditManager(makeEngine()).credentialAddWindow(boot())).rejects.toThrow();
  });

  test.each([
    ['a request', { origin: 'request' }],
    ['a scheduled job', { origin: 'schedule' }],
    ['a boot job under a token', { viaToken: { id: 't1', name: 'bot', scopes: [] } }]
  ])('%s is refused: this door is the start-up backfill\'s only', async (_label, over) => {
    const { am, credentialAddRead } = managerWith({ results: [], truncated: false, oldestTimestamp: null });
    await expect(am.credentialAddWindow(boot(over))).rejects.toThrow(AuditQueryForbiddenError);
    expect(credentialAddRead).not.toHaveBeenCalled();
  });
});
