/**
 * Add-ons reach core through a host, not ../../dist imports (#1813 slice 1).
 *
 * Real addon folders in a mkdtemp directory, loaded by the real AddonsManager;
 * only configuration is a stand-in. Each addon's register() parks what it was
 * handed on globalThis so the test can inspect it.
 */

import os from 'os';
import path from 'path';
import fs from 'fs-extra';

const SLOT = '__addonHostTest';

const HOST_KEYS = [
  'ApiContext', 'ApiError', 'sendApiError', 'plainRouteError',
  'recordAuditEvent', 'addonAuditEventName', 'actorOf',
  'jobContextFromRequest', 'jobContextFromSystem', 'jobContextWithReason', 'systemContext',
  'logger', 'guardedFetch', 'setEnabledForPerson',
  'registerShim', 'registerReceiver', 'registerExportSource', 'registerDataSource', 'registerJob', 'registerMaintenance',
  'resolveEgressPolicy', 'validateUrl', 'createGuardedElasticsearchClient', 'refusedNodeMessage', 'isAtLeast',
  'zonedParts', 'keyedSerial', 'reviews', 'registerReviewHandler', 'registerRouteHandler', 'allowSignedOutWrite', 'declareProtectedResource', 'access'
].sort();

describe('AddonsManager — host passed to register (#1813)', () => {
  let tmpDir: string;
  let AddonsManager: any;
  let calls: Record<string, unknown[]>;

  /** What the ledger addon's own default-config.json declares. */
  const ledgerDefaults = {
    'ngdpbase.permissions.definitions': {
      'ledger-post': { description: 'Post to the ledger', audit: { 'on-failure': 'continue', description: 'Ledger posted' } }
    },
    'ngdpbase.audit.events': {
      'ledger-close': { 'on-failure': 'continue', description: 'Ledger period closed' }
    }
  };

  const load = async (): Promise<any> => {
    const cm = {
      getProperty: vi.fn((key: string, def: unknown) => {
        if (key === 'ngdpbase.managers.addons-manager.enabled') return true;
        if (key === 'ngdpbase.managers.addons-manager.addons-path') return tmpDir;
        if (key === 'ngdpbase.page.provider.filesystem.storagedir') return path.join(tmpDir, 'pages');
        if (key === 'ngdpbase.addons') return {};
        if (key === 'ngdpbase.version') return '99.0.0';
        if (key === 'ngdpbase.addons.ledger.enabled') return true;
        if (key === 'ngdpbase.addons.legacy.enabled') return true;
        if (key === 'ngdpbase.addons.importer.enabled') return true;
        if (key === 'ngdpbase.addons.lister.enabled') return true;
        return def;
      }),
      getAddonDeclaredDefaults: vi.fn((slug: string) => (slug === 'ledger' ? ledgerDefaults : {})),
      setProperty: vi.fn(async () => {}),
      getAllProperties: vi.fn(() => ({})),
      getResolvedDataPath: vi.fn(() => path.join(tmpDir, 'pages')),
      getCustomProperty: vi.fn(() => null),
      setRuntimeProperty: vi.fn()
    };
    // #1973: the system principal is the PolicyInformationPoint's, as on a site.
    const pip = { systemPrincipalName: () => 'svc-site' };
    const managers: Record<string, unknown> = { ConfigurationManager: cm, PolicyInformationPoint: pip, ImportManager: iceRegistry };
    const manager = new AddonsManager({ getManager: (n: string) => managers[n] ?? null });
    await manager.initialize();
    return manager;
  };

  /** #1979: the import engine's registry, as the host reaches it. */
  const iceRegistry = {
    registerShim: vi.fn((owner: string, shim: { name: string }) => `${owner}.${shim.name}`),
    registerReceiver: vi.fn((owner: string, receiver: { name: string }) => `${owner}.${receiver.name}`),
    registerExportSource: vi.fn((owner: string, source: { name: string }) => `${owner}.${source.name}`)
  };

  const writeAddon = async (slug: string, registerSource: string, manifest?: Record<string, unknown>) => {
    const dir = path.join(tmpDir, slug);
    await fs.ensureDir(dir);
    await fs.writeJson(path.join(dir, 'package.json'), { name: slug, version: '1.0.0', ...(manifest ? { ngdpbase: manifest } : {}) });
    await fs.writeFile(path.join(dir, 'index.js'),
      `module.exports = { name: '${slug}', version: '1.0.0', register: ${registerSource} };\n`);
  };

  const hostOf = (slug: string): any => calls[slug][2];

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'addons-host-'));
    calls = {};
    (globalThis as any)[SLOT] = calls;
    vi.resetModules();
    const mod = await import('../AddonsManager');
    AddonsManager = mod.default ?? mod;

    await writeAddon('ledger',
      `function (engine, config, host) { globalThis['${SLOT}'].ledger = [engine, config, host]; }`);
    await writeAddon('legacy',
      `function (engine, config) { globalThis['${SLOT}'].legacy = [engine, config]; }`);
  });

  afterEach(async () => {
    delete (globalThis as any)[SLOT];
    await fs.remove(tmpDir).catch(() => {});
  });

  test('a three-argument add-on receives the host with all its values', async () => {
    const manager = await load();
    expect((await manager.getStatus()).find((s: any) => s.name === 'ledger')).toMatchObject({ loaded: true, error: null });

    const host = hostOf('ledger');
    expect(Object.keys(host).sort()).toEqual(HOST_KEYS);

    const ctx = await import('../../context/ApiContext');
    const actor = await import('../../context/ActorContext');
    const http = await import('../../http/guardedFetch');
    // #2738: the host's ApiContext is core's class behind a guard on `from`: the same prototype, so instanceof agrees.
    expect(host.ApiContext.prototype).toBe(ctx.ApiContext.prototype);
    expect(host.ApiError).toBe(ctx.ApiError);
    expect(host.sendApiError).toBe(ctx.sendApiError);
    expect(host.actorOf).toBe(actor.actorOf);
    // #2259: these two are core's functions behind this add-on's guards, not core's own values.
    expect(typeof host.jobContextFromRequest).toBe('function');
    expect(host.jobContextFromSystem('someone', 'why')).toMatchObject({ origin: 'boot', reason: 'why', addon: 'ledger' });
    expect(host.guardedFetch).toBe(http.guardedFetch);
    // #1813: the egress tools and the version check are core's own functions, unchanged.
    const egress = await import('../../http/egressPolicy');
    const ssrf = await import('../../http/ssrf');
    const es = await import('../../http/guardedElasticsearch');
    const version = await import('../../utils/version');
    expect(host.resolveEgressPolicy).toBe(egress.resolveEgressPolicy);
    expect(host.validateUrl).toBe(ssrf.validateUrl);
    expect(host.createGuardedElasticsearchClient).toBe(es.createGuardedElasticsearchClient);
    expect(host.refusedNodeMessage).toBe(es.refusedNodeMessage);
    expect(host.isAtLeast).toBe(version.isAtLeast);
    // #1998: core's own zonedParts, so a scheduled job finds its local month without an Intl copy.
    const availability = await import('../../utils/availability');
    expect(host.zonedParts).toBe(availability.zonedParts);
    expect(typeof host.recordAuditEvent).toBe('function');
    expect(typeof host.addonAuditEventName).toBe('function');
    expect(typeof host.logger.info).toBe('function');
  });

  test('a two-argument add-on still loads', async () => {
    const manager = await load();
    const legacy = (await manager.getStatus()).find((s: any) => s.name === 'legacy');
    expect(legacy).toMatchObject({ loaded: true, error: null });
    expect(calls.legacy).toHaveLength(2);
  });

  test('#1973: systemContext(reason) is a boot context under core\'s system principal, never one the add-on names', async () => {
    await load();
    const ctx = hostOf('ledger').systemContext('ledger: register its forms');
    expect(ctx).toMatchObject({ username: 'svc-site', origin: 'boot', reason: 'ledger: register its forms' });
    expect(typeof ctx.requestedAt).toBe('string');
    expect(hostOf('ledger').systemContext.length).toBe(1);
  });

  test('the host is frozen', async () => {
    await load();
    const host = hostOf('ledger');
    expect(Object.isFrozen(host)).toBe(true);
    expect(() => { host.guardedFetch = () => null; }).toThrow(TypeError);
  });

  describe('#2065: keyedSerial() — core\'s KeyedSerial, one per manager', () => {
    const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

    test('each call returns a new instance of core\'s own KeyedSerial', async () => {
      await load();
      const host = hostOf('ledger');
      const { KeyedSerial } = await import('../../utils/keyedSerial');
      const a = host.keyedSerial();
      const b = host.keyedSerial();
      expect(a).toBeInstanceOf(KeyedSerial);
      expect(b).toBeInstanceOf(KeyedSerial);
      expect(a).not.toBe(b);
    });

    test('two read-modify-writes of one record at once both land', async () => {
      await load();
      const serial = hostOf('ledger').keyedSerial();
      // The add-on's own store: copy the map, change it, save it after a wait, as AccommodationManager does.
      let store: Record<string, string[]> = { 'unit-1': [] };
      const addTo = (id: string, entry: string) => serial.run(id, async () => {
        const copy = { ...store, [id]: [...(store[id] ?? [])] };
        await tick();
        copy[id].push(entry);
        store = copy;
      });
      await Promise.all([addTo('unit-1', 'upsert'), addTo('unit-1', 'billing')]);
      expect(store['unit-1']).toEqual(['upsert', 'billing']);
    });

    test('different records run side by side', async () => {
      await load();
      const serial = hostOf('ledger').keyedSerial();
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const first = serial.run('unit-1', () => held);
      let otherRan = false;
      await serial.run('unit-2', async () => { otherRan = true; });
      expect(otherRan).toBe(true);
      release();
      await first;
    });
  });

  test('each add-on gets its own host', async () => {
    await writeAddon('legacy',
      `function (engine, config, host) { globalThis['${SLOT}'].legacy = [engine, config, host]; }`);
    await load();
    expect(hostOf('legacy')).not.toBe(hostOf('ledger'));
  });

  test('the logger is a child of core\'s logger, tagged with the add-on slug', async () => {
    // The logger is mocked globally (vitest.setup.ts); winston's child() adds
    // its argument as metadata to every line, which FileLoggingProvider renders.
    const { default: logger } = await import('../../utils/logger');
    const child = vi.mocked(logger.child);
    child.mockClear();
    await load();
    const call = child.mock.calls.findIndex(([meta]) => (meta as { addon?: string }).addon === 'ledger');
    expect(call).toBeGreaterThanOrEqual(0);
    expect(child.mock.calls[call][0]).toEqual({ addon: 'ledger' });
    expect(hostOf('ledger').logger).toBe(child.mock.results[call].value);
  });

  test('the audit helpers accept the add-on\'s declared events', async () => {
    await load();
    const host = hostOf('ledger');
    expect(host.addonAuditEventName('ledger-post')).toBe('ledger-post');
    expect(host.addonAuditEventName('ledger-close')).toBe('ledger-close');
  });

  test('#1979: the manifest\'s shims and receivers are what the host lets the add-on register', async () => {
    iceRegistry.registerShim.mockClear();
    iceRegistry.registerReceiver.mockClear();
    await writeAddon('importer',
      `function (engine, config, host) {
        globalThis['${SLOT}'].importer = [engine, config, host];
        host.registerReceiver({ name: 'statements', accepts: ['importer.line'], mayUse: async () => true, receive: async () => ({ status: 'stored' }) });
        host.registerShim({ name: 'ofx', direction: 'in', accepts: { extensions: ['.ofx'] }, produces: 'importer.line', receivers: ['importer.statements'], read: async () => ({ items: [] }) });
      }`,
      { shims: ['ofx'], receivers: ['statements'] });
    const manager = await load();
    expect((await manager.getStatus()).find((s: any) => s.name === 'importer')).toMatchObject({ loaded: true, error: null });
    expect(iceRegistry.registerShim).toHaveBeenCalledWith('importer', expect.objectContaining({ name: 'ofx' }));
    expect(iceRegistry.registerReceiver).toHaveBeenCalledWith('importer', expect.objectContaining({ name: 'statements' }));
    // The ledger add-on's manifest declares none.
    expect(() => hostOf('ledger').registerShim({ name: 'ofx' })).toThrow(/declared: none/);
  });

  test('#2174: the manifest\'s exportSources are what the host lets the add-on register as export sources', async () => {
    iceRegistry.registerExportSource.mockClear();
    await writeAddon('lister',
      `function (engine, config, host) {
        globalThis['${SLOT}'].lister = [engine, config, host];
        host.registerExportSource({ name: 'entries', yields: 'record', mayExport: async () => true, read: async () => null });
      }`,
      { exportSources: ['entries'] });
    const manager = await load();
    expect((await manager.getStatus()).find((s: any) => s.name === 'lister')).toMatchObject({ loaded: true, error: null });
    expect(iceRegistry.registerExportSource).toHaveBeenCalledWith('lister', expect.objectContaining({ name: 'entries' }));
    expect(() => hostOf('lister').registerExportSource({ name: 'other' })).toThrow(/may register only the exportSources.*declared: entries/);
    expect(() => hostOf('ledger').registerExportSource({ name: 'entries' })).toThrow(/declared: none/);
  });

  describe('#2074: dataSources', () => {
    const entries = { name: 'entries', read: async () => ({ columns: [], rows: [] }) };

    test('the manifest\'s dataSources are what the host lets the add-on register, under its own slug', async () => {
      await writeAddon('lister',
        `function (engine, config, host) {
          globalThis['${SLOT}'].lister = [engine, config, host];
          host.registerDataSource({ name: 'entries', read: async () => ({ columns: [], rows: [] }) });
        }`,
        { dataSources: ['entries'] });
      const manager = await load();
      expect((await manager.getStatus()).find((s: any) => s.name === 'lister')).toMatchObject({ loaded: true, error: null });
      expect(manager.dataSources.get('lister.entries')).toMatchObject({ owner: 'lister', name: 'entries' });

      // a name the manifest does not list, and a name in another add-on's prefix, are refused
      expect(() => hostOf('lister').registerDataSource({ ...entries, name: 'other' })).toThrow(/may register only the dataSources its manifest declares.*declared: entries/);
      expect(() => hostOf('lister').registerDataSource({ ...entries, name: 'ledger.entries' })).toThrow(/is not one of them/);
      // an add-on that declares none registers none
      expect(() => hostOf('ledger').registerDataSource(entries)).toThrow(/declared: none/);
      expect(manager.dataSources.ids()).toEqual(['lister.entries']);
    });

    test('shutting the add-on down drops its sources', async () => {
      await writeAddon('lister',
        `function (engine, config, host) {
          globalThis['${SLOT}'].lister = [engine, config, host];
          host.registerDataSource({ name: 'entries', read: async () => ({ columns: [], rows: [] }) });
        }`,
        { dataSources: ['entries'] });
      const manager = await load();
      expect(manager.dataSources.ids()).toEqual(['lister.entries']);
      await manager.shutdown();
      expect(manager.dataSources.ids()).toEqual([]);
    });

    test('an add-on whose register() fails after registering a source leaves none behind', async () => {
      await writeAddon('lister',
        `function (engine, config, host) {
          host.registerDataSource({ name: 'entries', read: async () => ({ columns: [], rows: [] }) });
          throw new Error('boom');
        }`,
        { dataSources: ['entries'] });
      const manager = await load();
      expect((await manager.getStatus()).find((s: any) => s.name === 'lister')).toMatchObject({ loaded: false });
      expect(manager.dataSources.ids()).toEqual([]);
    });
  });

  test('an undeclared audit event is refused through the host', async () => {
    await load();
    const host = hostOf('ledger');
    const sink = { logAuditEvent: vi.fn(async () => {}) };

    expect(() => host.addonAuditEventName('journal-entry-create')).toThrow(/Add-on 'ledger' may record only the audit events it declares/);
    await expect(host.recordAuditEvent(sink, { eventType: 'journal-entry-create', user: 'system' }))
      .rejects.toThrow(/'journal-entry-create' is not one of them/);
    // a core event is not this add-on's either
    await expect(host.recordAuditEvent(sink, { eventType: 'page-edit', user: 'system' }))
      .rejects.toThrow(/may record only the audit events it declares/);
    expect(sink.logAuditEvent).not.toHaveBeenCalled();
  });
});
