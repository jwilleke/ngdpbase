/**
 * #2007 slice 1 — the Delete account card is for the signed-in person only.
 *
 * `UserManager.deleteOwnAccount` refuses a delegated caller (a proxy, an agent
 * token or a share), so /profile does not offer the card to a delegated
 * session. This renders the real profile page from the real handler's data.
 */
import ejs from 'ejs';
import path from 'path';
import { fileURLToPath } from 'url';
import { JSDOM } from 'jsdom';
import WikiRoutes from '../WikiRoutes';
import logger from '../../utils/logger';

const VIEWS = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../../views');

function routes() {
  const managers: Record<string, unknown> = {
    AuthManager: {
      listCredentials: vi.fn().mockResolvedValue([]),
      userMayUseProvider: vi.fn().mockResolvedValue(true),
      passkeyRelyingParty: () => ({ rpID: 'wiki.example.com' })
    },
    // account-delete is held: only the session's delegation can hide the card.
    PolicyDecisionPoint: { permits: vi.fn().mockResolvedValue(true), holds: vi.fn().mockResolvedValue(true), getUserGrants: vi.fn().mockResolvedValue([]) },
    UserManager: { getUser: vi.fn().mockResolvedValue({ username: 'ann', preferences: {} }), hasPassword: vi.fn().mockResolvedValue(true) },
    RoleManager: { resolveUserRoles: vi.fn().mockResolvedValue(['reader']) },
    ConfigurationManager: { getProperty: (_k: string, d: unknown) => d, getResolvedDataPath: (_k: string, d: string) => d },
    AuditManager: { logAuditEvent: () => Promise.resolve('a') }
  };
  const engine = { getManager: vi.fn((n: string) => managers[n] ?? null) };
  const r = new WikiRoutes(engine);
  vi.spyOn(r, 'getCommonTemplateData').mockResolvedValue({});
  return r;
}

const res = () => ({ status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis(), redirect: vi.fn().mockReturnThis(), send: vi.fn().mockReturnThis(), render: vi.fn().mockReturnThis(), set: vi.fn().mockReturnThis(), setHeader: vi.fn().mockReturnThis() });
const req = (delegation: Record<string, unknown>) => ({
  params: {}, query: {}, body: {}, session: { csrfToken: 'tok' }, ip: '1.2.3.4', path: '/profile', originalUrl: '/profile', protocol: 'https',
  headers: {}, get: vi.fn().mockReturnValue('wiki.example.com'),
  userContext: { username: 'ann', isAuthenticated: true, roles: ['reader'], ...delegation }
});

/** The real handler's render data, and the real profile page it renders. */
async function profile(delegation: Record<string, unknown>): Promise<{ data: Record<string, unknown>; doc: Document }> {
  const out = res();
  await (routes() as unknown as { profilePage: (q: unknown, s: unknown) => Promise<void> }).profilePage(req(delegation), out);
  const call = out.render.mock.calls.find((c: unknown[]) => c[0] === 'profile');
  expect(call, 'the profile page rendered').toBeDefined();
  const data = call?.[1] as Record<string, unknown>;
  const html = await ejs.renderFile(path.join(VIEWS, 'profile.ejs'), {
    pageName: '', csrfToken: 'tok', error: null, success: null, permissions: [],
    user: { username: 'ann', email: 'a@example.com', displayName: 'Ann', roles: ['reader'], preferences: {}, createdAt: '2026-01-01T00:00:00.000Z' },
    availableTimezones: [], availableDateFormats: [], contributions: { privatePages: 0, pages: 0, edits: 0, comments: 0 },
    addonProfileSections: [], jsonForScript: (v: unknown) => JSON.stringify(v), pageUrl: (n: string) => `/view/${n}`, lockedUnless: () => '', nonce: 'n',
    ...data
  }, { includer: (original: string) => (original === 'header' || original === 'footer' ? { template: '' } : undefined) as never });
  return { data, doc: new JSDOM(html).window.document };
}

beforeEach(() => {
  for (const level of ['info', 'warn', 'error', 'debug'] as const) vi.spyOn(logger, level).mockImplementation(() => logger);
});
afterEach(() => vi.restoreAllMocks());

describe('the Delete account card on /profile (#2007)', () => {
  test('a direct sign-in that holds account-delete sees the card', async () => {
    const { data, doc } = await profile({});
    expect(data.canDeleteAccount).toBe(true);
    expect(doc.querySelector('#delete-account')).not.toBeNull();
  });

  test.each([
    ['a proxy session', { viaProxy: { grantId: 'g1', principal: 'bob' } }],
    ['an agent token', { viaToken: { id: 't1', scopes: [] } }],
    ['a share', { viaShare: { id: 's1' } }]
  ])('%s does not see the card, which deleteOwnAccount would refuse', async (_label, delegation) => {
    const { data, doc } = await profile(delegation);
    expect(data.canDeleteAccount).toBe(false);
    expect(doc.querySelector('#delete-account')).toBeNull();
  });
});
