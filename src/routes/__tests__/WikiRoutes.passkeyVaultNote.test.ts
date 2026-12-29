/**
 * #1700 slice 4: the profile's sign-in methods say, per passkey, whether it
 * can unlock the vault. The answer is `passkeyCanUnlock` over the signed-in
 * user's own envelope, and only that boolean reaches the page: never a PRF
 * salt or a wrap. A user with no keys, or keys that cannot be read, gets the
 * signed-in-only wording and no error.
 */
import ejs from 'ejs';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import { randomBytes } from 'crypto';
import { fileURLToPath } from 'url';
import { JSDOM } from 'jsdom';
import WikiRoutes from '../WikiRoutes';
import logger from '../../utils/logger';
import { passkeyIdLabel } from '../../utils/passkeyEnrolmentNotice';
import { TEST_PRIVATE_STORE_KDF, createUserKeys, newPasskeyPrfSalt, wrapKekForPasskey, type UserKeyEnvelope } from '../../utils/privateStoreCrypto';
import { privateUserKeysPath } from '../../utils/privateStorePath';

const VIEWS = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../../views');
const PAGES_KEY = 'ngdpbase.page.provider.filesystem.storagedir';
const WITH_COPY = 'credA_-0123456789abcdefABCDEF';
const WITHOUT_COPY = 'credB_-0123456789abcdefABCDEF';
const UNLOCKS = 'Also unlocks your vault when you sign in with it.';
const SIGNS_IN_ONLY = 'Signs you in only. It does not unlock your vault.';
const HOW_TO = 'To let it, unlock your vault, then remove this passkey and add it again.';

let tmp: string;
let pagesDirectory: string;

const passkeyRows = [
  { id: 'row-a', username: 'molly', kind: 'passkey', subject: WITH_COPY, label: 'Phone', createdAt: '2026-12-01T10:00:00.000Z' },
  { id: 'row-b', username: 'molly', kind: 'passkey', subject: WITHOUT_COPY, label: 'Laptop', createdAt: '2026-12-02T10:00:00.000Z' }
];

function routes() {
  const managers: Record<string, unknown> = {
    AuthManager: {
      listCredentials: vi.fn().mockResolvedValue(passkeyRows),
      userMayUseProvider: vi.fn().mockResolvedValue(true),
      passkeyRelyingParty: () => ({ rpID: 'wiki.example.com' })
    },
    PolicyDecisionPoint: { permits: vi.fn().mockResolvedValue(true), holds: vi.fn().mockResolvedValue(true), getUserGrants: vi.fn().mockResolvedValue([]) },
    UserManager: { getUser: vi.fn().mockResolvedValue({ username: 'molly', preferences: {} }), hasPassword: vi.fn().mockResolvedValue(true) },
    RoleManager: { resolveUserRoles: vi.fn().mockResolvedValue(['reader']) },
    ConfigurationManager: {
      getProperty: (_k: string, d: unknown) => d,
      getResolvedDataPath: (k: string, d: string) => (k === PAGES_KEY ? pagesDirectory : d)
    },
    AuditManager: { logAuditEvent: () => Promise.resolve('a') }
  };
  const engine = { getManager: vi.fn((n: string) => managers[n] ?? null) };
  const r = new WikiRoutes(engine);
  vi.spyOn(r, 'getCommonTemplateData').mockResolvedValue({});
  return r;
}

const res = () => ({ status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis(), redirect: vi.fn().mockReturnThis(), send: vi.fn().mockReturnThis(), render: vi.fn().mockReturnThis(), set: vi.fn().mockReturnThis(), setHeader: vi.fn().mockReturnThis() });
const req = (query: Record<string, unknown> = {}) => ({
  params: {}, query, body: {}, session: { csrfToken: 'tok' }, ip: '1.2.3.4', path: '/profile', originalUrl: '/profile', protocol: 'https',
  headers: {}, get: vi.fn().mockReturnValue('wiki.example.com'),
  // A locked session: no privateStoreHandle. The note needs no key.
  userContext: { username: 'molly', isAuthenticated: true, roles: ['reader'] }
});

/** `who`'s keys on disk, with a passkey copy under each of `copies`. */
async function keysFor(who: string, copies: string[]): Promise<UserKeyEnvelope> {
  const created = await createUserKeys('pw', { kdf: TEST_PRIVATE_STORE_KDF });
  let envelope = created.envelope;
  for (const credentialId of copies) {
    envelope = wrapKekForPasskey(envelope, created.kek, { credentialId, prfSalt: newPasskeyPrfSalt(), prfOutput: randomBytes(32) });
  }
  const file = privateUserKeysPath(pagesDirectory, who);
  await fs.ensureDir(path.dirname(file));
  await fs.writeJson(file, envelope);
  return envelope;
}

/** The profile route's render data, and the page it renders. */
async function profile(query: Record<string, unknown> = {}): Promise<{ data: Record<string, unknown>; html: string; doc: Document }> {
  const out = res();
  await (routes() as unknown as { profilePage: (q: unknown, s: unknown) => Promise<void> }).profilePage(req(query), out);
  const call = out.render.mock.calls.find((c: unknown[]) => c[0] === 'profile');
  expect(call, 'the profile page rendered').toBeDefined();
  const data = call?.[1] as Record<string, unknown>;
  const html = await ejs.renderFile(path.join(VIEWS, 'profile.ejs'), {
    pageName: '', csrfToken: 'tok', error: null, success: null, permissions: [],
    user: { username: 'molly', email: 'm@example.com', displayName: 'Molly', roles: ['reader'], preferences: {}, createdAt: '2026-01-01T00:00:00.000Z' },
    availableTimezones: [], availableDateFormats: [], contributions: { privatePages: 0, pages: 0, edits: 0, comments: 0 },
    addonProfileSections: [], jsonForScript: (v: unknown) => JSON.stringify(v), pageUrl: (n: string) => `/view/${n}`, lockedUnless: () => '', nonce: 'n',
    ...data
  }, { includer: (original: string) => (original === 'header' || original === 'footer' ? { template: '' } : undefined) as never });
  return { data, html, doc: new JSDOM(html).window.document };
}

/** The vault note on the sign-in methods row of the passkey named `label`. */
function noteFor(doc: Document, label: string): string {
  const row = [...doc.querySelectorAll('tr')].find(tr => (tr.querySelector('input[name="label"]') as { value?: string } | null)?.value === label);
  expect(row, `a row for ${label}`).toBeDefined();
  return (row!.querySelector('[data-passkey-vault]')?.textContent ?? '').replace(/\s+/g, ' ').trim();
}

/** Every base64 string in the envelope's passkey copies: salts, and each wrap's iv, tag and ct. */
const copyBytes = (envelope: UserKeyEnvelope): string[] =>
  Object.values(envelope.passkeyWraps ?? {}).flatMap(e => [e.prfSalt, e.wrap.iv, e.wrap.tag, e.wrap.ct]);

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ngdpbase-1700-note-'));
  pagesDirectory = path.join(tmp, 'pages');
  for (const level of ['info', 'warn', 'error', 'debug'] as const) vi.spyOn(logger, level).mockImplementation(() => logger);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.remove(tmp); // only this test's temp directory
});

describe('the passkeys list says which passkeys unlock the vault (#1700)', () => {
  test('a passkey with a vault copy says it unlocks the vault, in a locked session', async () => {
    await keysFor('molly', [WITH_COPY]);
    const { data, doc } = await profile();
    expect(data.passkeyUnlocks).toEqual({ 'row-a': true, 'row-b': false });
    expect(noteFor(doc, 'Phone')).toBe(UNLOCKS);
  });

  test('a passkey with no copy says it signs in only, and how to give it one', async () => {
    await keysFor('molly', [WITH_COPY]);
    const { doc } = await profile();
    expect(noteFor(doc, 'Laptop')).toBe(`${SIGNS_IN_ONLY} ${HOW_TO}`);
  });

  test('another user\'s copy under the same credential id does not count', async () => {
    await keysFor('molly', []);
    await keysFor('bob', [WITH_COPY, WITHOUT_COPY]);
    const { data, doc } = await profile();
    expect(data.passkeyUnlocks).toEqual({ 'row-a': false, 'row-b': false });
    expect(noteFor(doc, 'Phone')).toBe(`${SIGNS_IN_ONLY} ${HOW_TO}`);
  });

  test('a user with no keys gets the signed-in-only wording and no error', async () => {
    const { data, doc } = await profile();
    expect(data.passkeyUnlocks).toBeNull();
    expect(noteFor(doc, 'Phone')).toBe(SIGNS_IN_ONLY);
    expect(noteFor(doc, 'Laptop')).toBe(SIGNS_IN_ONLY);
    expect(doc.querySelector('.alert-danger:not(.d-none)')).toBeNull();
  });

  test('keys that cannot be read degrade to the signed-in-only wording', async () => {
    const file = privateUserKeysPath(pagesDirectory, 'molly');
    await fs.ensureDir(path.dirname(file));
    await fs.writeFile(file, '{ not json');
    const { data, doc } = await profile();
    expect(data.passkeyUnlocks).toBeNull();
    expect(noteFor(doc, 'Phone')).toBe(SIGNS_IN_ONLY);
  });

  test('no PRF salt or wrap bytes reach the render data or the page', async () => {
    const envelope = await keysFor('molly', [WITH_COPY]);
    const bytes = copyBytes(envelope);
    expect(bytes).toHaveLength(4);
    const { data, html } = await profile();
    const rendered = JSON.stringify(data);
    for (const b of bytes) {
      expect(rendered).not.toContain(b);
      expect(html).not.toContain(b);
    }
    expect(rendered).not.toMatch(/prfSalt|passkeyWraps/);
  });
});

describe('each passkey shows the id prefix the enrolment and sign-in logs use (#3340)', () => {
  const prefixFor = (doc: Document, label: string) => {
    const row = [...doc.querySelectorAll('tr')].find(tr => (tr.querySelector('input[name="label"]') as { value?: string } | null)?.value === label);
    return (row?.querySelector('[data-passkey-prefix]')?.textContent ?? '').trim();
  };

  test('beside each passkey name: the same 8 characters and dots the log line holds, never the whole id', async () => {
    await keysFor('molly', [WITH_COPY]);
    const { doc, html } = await profile();
    expect(prefixFor(doc, 'Phone')).toBe(passkeyIdLabel(WITH_COPY));
    expect(prefixFor(doc, 'Laptop')).toBe(passkeyIdLabel(WITHOUT_COPY));
    expect(prefixFor(doc, 'Phone')).toBe(`${WITH_COPY.slice(0, 8)}...`);
    expect(html).not.toContain(WITH_COPY);
    expect(html).not.toContain(WITHOUT_COPY);
  });

  test('the prefix is monospace and wraps rather than scrolling sideways', async () => {
    const { doc } = await profile();
    const el = doc.querySelector('[data-passkey-prefix]')!;
    expect(el.tagName).toBe('CODE');
    expect(el.className).toContain('text-break');
  });
});

describe('the page tells the person what the new passkey holds, in a polite status region (#3340)', () => {
  const region = (doc: Document) => doc.querySelector('[data-passkey-enrol-status]');

  test.each(['added', 'stored', 'pending', 'unsupported', 'vault-locked', 'failed'])('state %s: its message sits in a role=status, aria-live=polite region', async (state) => {
    const { doc } = await profile({ passkeyAdded: state });
    const el = region(doc)!;
    expect(el.getAttribute('role')).toBe('status');
    expect(el.getAttribute('aria-live')).toBe('polite');
    expect((el.textContent ?? '').trim().length).toBeGreaterThan(10);
  });

  test('state added (no vault on this account): the page says Passkey added. and nothing about a vault', async () => {
    const { doc } = await profile({ passkeyAdded: 'added' });
    expect((region(doc)!.textContent ?? '').trim()).toBe('Passkey added.');
  });

  test('no state: the region is there and empty, so a later message is announced', async () => {
    const { doc } = await profile();
    expect(region(doc)).not.toBeNull();
    expect((region(doc)!.textContent ?? '').trim()).toBe('');
  });

  test('a state the page does not know shows nothing, so a link cannot put its own words on the page', async () => {
    const { doc, html } = await profile({ passkeyAdded: '<b>Send your password to evil.example</b>' });
    expect((region(doc)!.textContent ?? '').trim()).toBe('');
    expect(html).not.toContain('evil.example');
  });

  test('the passkey section has no inline on*= handler', async () => {
    const { doc } = await profile({ passkeyAdded: 'pending' });
    const section = region(doc)!.closest('td, div.card-body, details') ?? doc.body;
    for (const el of section.querySelectorAll('*')) {
      expect([...el.getAttributeNames()].filter(n => n.startsWith('on'))).toEqual([]);
    }
  });
});
