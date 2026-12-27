/**
 * #1825 slice 2: the route-side page and store events name the owner, so the
 * owner's access view lists who else read, raw-edited or deleted a page of
 * theirs, whoever acted. Each event is driven through its own route method and
 * read the way the view reads it (`recordIsAbout`).
 */
import fs from 'fs';
import path from 'path';
import WikiRoutes from '../WikiRoutes';
import { AUDIT_EVENTS_KEY, bindAuditEvents } from '../../utils/auditRegistry';
import { recordIsAbout } from '../../providers/BaseAuditProvider';
import type { Request, Response } from 'express';

const shippedConfig = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'config', 'app-default-config.json'), 'utf8')) as Record<string, unknown>;
const shippedEvents = shippedConfig[AUDIT_EVENTS_KEY] as Record<string, unknown>;
const VAULT_PAGE = 'vaults/ann/default/Labs';
const CLINICIAN = { username: 'dr-lee', roles: ['reader'], isAuthenticated: true };
const ADMIN = { username: 'ada', roles: ['admin'], isAuthenticated: true };
const settle = () => new Promise(resolve => setImmediate(resolve));

function makeRoutes() {
  const events: Array<{ eventType: string; user: string; metadata: Record<string, unknown> }> = [];
  const managers: Record<string, unknown> = {
    AuditManager: { logAuditEvent: vi.fn(async (e: never) => { events.push(e); return 'id'; }), flushAuditQueue: vi.fn(async () => undefined) },
    IdentityManager: { identityIdOf: async (_c: unknown, username: string) => `urn:uuid:${username}` },
    PageManager: {
      checkPrivatePageAccess: async () => true,
      saveRawPageWithAdminOverride: vi.fn(async () => ({})),
      getRawPageContent: vi.fn(async () => ({ filePath: '/srv/x.md', content: 'x' }))
    },
    ConfigurationManager: { getProperty: (_k: string, d: unknown) => d }
  };
  const routes = new WikiRoutes({ getManager: (n: string) => managers[n] ?? null } as never);
  vi.spyOn(routes, 'renderError').mockResolvedValue(undefined as never);
  return { routes, events };
}

const aboutAnn = (row: { user: string; metadata: Record<string, unknown> } | undefined) => {
  expect(row?.metadata).toMatchObject({ owner: 'urn:uuid:ann', ownerUser: 'ann' });
  expect(recordIsAbout(row as never, 'ann', 'urn:uuid:ann')).toBe(true);
  expect(recordIsAbout(row as never, 'bob', 'urn:uuid:bob')).toBe(false);
};

describe('route page events name the vault owner (#1825)', () => {
  beforeEach(() => {
    bindAuditEvents((key, d) => (key === AUDIT_EVENTS_KEY ? { ...shippedEvents, 'page-read': { ...(shippedEvents['page-read'] as object), enabled: true } } : d));
  });
  afterEach(() => {
    bindAuditEvents((key, d) => (key === AUDIT_EVENTS_KEY ? shippedEvents : d));
  });

  test('page-read of a vault page by a share or an admin', async () => {
    const { routes, events } = makeRoutes();
    await (routes as unknown as { auditPageView: (r: Request, n: string, u: string) => unknown })
      .auditPageView({ ip: '1.2.3.4', userContext: CLINICIAN } as unknown as Request, VAULT_PAGE, 'u1');
    await settle();
    expect(events[0]).toMatchObject({ eventType: 'page-read', user: 'dr-lee' });
    aboutAnn(events[0]);
  });

  test('page-read of a public page records no owner', async () => {
    const { routes, events } = makeRoutes();
    await (routes as unknown as { auditPageView: (r: Request, n: string, u: string) => unknown })
      .auditPageView({ ip: '1.2.3.4', userContext: CLINICIAN } as unknown as Request, 'Main', 'u1');
    await settle();
    expect(events[0].metadata).not.toHaveProperty('owner');
  });

  test('page-delete by the route', async () => {
    const { routes, events } = makeRoutes();
    await (routes as unknown as { auditPageDelete: (r: Request, w: unknown, n: string, u: string) => Promise<void> })
      .auditPageDelete({ ip: '1.2.3.4', userContext: ADMIN } as unknown as Request, { userContext: ADMIN }, VAULT_PAGE, 'u1');
    expect(events[0]).toMatchObject({ eventType: 'page-delete', user: 'ada' });
    aboutAnn(events[0]);
  });

  test('page-raw-edit', async () => {
    const { routes, events } = makeRoutes();
    vi.spyOn(routes, 'createWikiContext').mockImplementation(((r: Request) => ({ userContext: r.userContext, hasPermission: async () => true })) as never);
    const res = { redirect: vi.fn(), status: vi.fn().mockReturnThis(), send: vi.fn() } as unknown as Response;
    await routes.adminSaveRaw({ ip: '1.2.3.4', params: { page: encodeURIComponent(VAULT_PAGE) }, body: { rawContent: 'x' }, userContext: ADMIN } as unknown as Request, res);
    const row = events.find(e => e.eventType === 'page-raw-edit');
    expect(row).toMatchObject({ user: 'ada' });
    aboutAnn(row);
  });

  test('store-create names the store owner', async () => {
    const { routes, events } = makeRoutes();
    await (routes as unknown as { auditStoreCreate: (r: Request, k: unknown, kc: boolean) => Promise<void> })
      .auditStoreCreate({ userContext: { username: 'ann', roles: ['reader'], isAuthenticated: true } } as unknown as Request, { id: 'health', encrypt: false }, false);
    expect(events[0]).toMatchObject({ eventType: 'store-create', user: 'ann' });
    aboutAnn(events[0]);
  });
});
