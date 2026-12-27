/**
 * ConsentManager, the two channel scopes (#2662, slice 1 of #2629): consent
 * to be sent sign-in links (`channel-signin-link`) and notices
 * (`channel-notice`) at one address, each bound to the address row's id.
 * Requirements R4 to R8 and R19 (part) of
 * docs/planning/channel-preferences-requirements.md.
 *
 * The records are a real FileConsentProvider in a per-test mkdtemp folder,
 * removed afterwards (never a data/ tree). Pages, accounts, the PDP and the
 * audit sink are stand-ins, as in ConsentManager.test.ts.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ConsentManager, { ConsentRefusedError } from '../ConsentManager';
import { isJobContext } from '../../context/ActorContext';
import { markJobContext } from '../../context/coreMint';

interface Subj { username: string; isAuthenticated: boolean; roles: string[]; ipAddress?: string; viaProxy?: unknown; viaToken?: unknown; viaShare?: unknown }
const person = (username: string, over: Partial<Subj> = {}): never =>
  ({ username, roles: ['reader'], isAuthenticated: true, ipAddress: '192.0.2.10', ...over }) as never;

const SCOPES = [
  ['channel-signin-link', 'channel-signin-link-consent'],
  ['channel-notice', 'channel-notice-consent']
] as const;
const ROW = 'address-row-1';

describe('ConsentManager channel scopes (#2662)', () => {
  let dir: string;
  let pages: Record<string, Record<string, unknown> | null>;
  let users: Record<string, { username: string; createdAt?: string; isActive?: boolean }>;
  let holdsProfileManage: Set<string>;
  let audited: Array<Record<string, unknown>>;
  let auditFails: boolean;
  let perPerson: Set<string>;
  let cm: ConsentManager;
  /** The address rows the credentials store holds. */
  let rows: Array<{ id: string; username: string; kind: string }>;

  const file = (u: string): string => path.join(dir, `${u}.jsonl`);
  const lines = (u: string): Array<{ kind: string; scope: string; subject?: string }> =>
    fs.existsSync(file(u)) ? fs.readFileSync(file(u), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { kind: string; scope: string; subject?: string }) : [];

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'consent-2662-'));
    pages = {
      'terms-of-service': { title: 'Terms of Service', version: 1 },
      'privacy-policy': { title: 'Privacy Policy', version: 1 },
      'channel-signin-link-consent': { title: 'Sign-in Links by Message', version: 1, effective: '2026-12-06' },
      'channel-notice-consent': { title: 'Notices by Message', version: 1, effective: '2026-12-06' }
    };
    users = {
      ann: { username: 'ann', createdAt: '2026-01-01T00:00:00.000Z' },
      admin: { username: 'admin', createdAt: '2025-01-01T00:00:00.000Z' }
    };
    holdsProfileManage = new Set(['ann', 'admin']);
    audited = [];
    auditFails = false;
    perPerson = new Set();
    rows = [{ id: ROW, username: 'ann', kind: 'email' }];
    const managers: Record<string, unknown> = {
      ConfigurationManager: {
        getProperty: (_k: string, d: unknown) => d,
        getResolvedDataPath: (k: string, d: string) => (k === 'ngdpbase.consent.storagedir' ? dir : d)
      },
      PageManager: { getPageMetadata: (id: string) => Promise.resolve(pages[id] ?? null) },
      UserManager: { getUser: (u: string) => Promise.resolve(users[u]) },
      AuthManager: { channelAddress: (id: string) => rows.find((r) => r.id === id) ?? null },
      PolicyDecisionPoint: { permits: (s: Subj, a: string) => Promise.resolve(a === 'profile-manage' && (isJobContext(s as never) || s.isAuthenticated) && holdsProfileManage.has(s.username)) },
      AddonsManager: { isPerPerson: (slug: string) => perPerson.has(slug) },
      AuditManager: {
        logAuditEvent: (e: Record<string, unknown>) => {
          if (auditFails) return Promise.reject(new Error('audit device full'));
          audited.push(e);
          return Promise.resolve('evt');
        },
        flushAuditQueue: () => Promise.resolve()
      }
    };
    cm = new ConsentManager({ getManager: (n: string) => managers[n] ?? null });
    await cm.initialize();
  });

  afterEach(() => {
    // Only this test's own mkdtemp folder.
    fs.rmSync(dir, { recursive: true, force: true });
  });

  describe.each(SCOPES)('%s', (scope, document) => {
    const seen = [{ id: document, version: '1' }];

    test('is core\'s, bound to a subject: with none there is nothing to ask and nothing can be recorded', async () => {
      expect(await cm.pendingFor('ann', scope)).toEqual([]);
      expect((await cm.pendingFor('ann', scope, ROW)).map((d) => [d.id, d.version])).toEqual([[document, '1']]);
      await expect(cm.accept(person('ann'), scope, seen, 'profile')).rejects.toBeInstanceOf(ConsentRefusedError);
      expect(audited).toEqual([]);
      expect(lines('ann')).toEqual([]);
      perPerson.add(scope);
      expect(() => cm.registerAddonDocuments(scope, { documents: [`${scope}-x`] })).toThrow(/core keeps for itself/);
      expect(cm.allDocumentIds()).toContain(document);
    });

    test('accepting records the address row as the subject, audited first; the other purpose is still asked', async () => {
      const [record, ...more] = await cm.accept(person('ann'), scope, seen, 'profile', ROW);
      expect(more).toEqual([]);
      expect(record).toMatchObject({ kind: 'accept', document, scope, version: '1', subject: ROW, account: '2026-01-01T00:00:00.000Z', context: { by: 'ann', how: 'profile', origin: 'request' } });
      expect(audited).toEqual([expect.objectContaining({ eventType: 'consent-grant', resource: document, metadata: expect.objectContaining({ scope, subject: ROW, how: 'profile' }) })]);
      expect(await cm.pendingFor('ann', scope, ROW)).toEqual([]);
      expect(await cm.pendingFor('ann', scope, 'address-row-2')).toHaveLength(1);
      const [other] = SCOPES.find(([s]) => s !== scope);
      expect(await cm.pendingFor('ann', other, ROW)).toHaveLength(1);
    });

    test.each([
      ['an agent token', { viaToken: { id: 't1', name: 'bot', scopes: ['profile-manage'] } }],
      ['a share link', { viaShare: { id: 's1' } }],
      ['a proxy acting for the person', { viaProxy: { grantId: 'g1', actor: 'jim' } }],
      ['an administrator acting for the person', { roles: ['admin'], viaProxy: { grantId: 'g2', actor: 'admin' } }]
    ])('accepting through %s is refused, and nothing is recorded', async (_label, over) => {
      await expect(cm.accept(person('ann', over as Partial<Subj>), scope, seen, 'profile', ROW)).rejects.toBeInstanceOf(ConsentRefusedError);
      expect(audited).toEqual([]);
      expect(lines('ann')).toEqual([]);
      // The person, signed in themselves, may.
      expect(await cm.accept(person('ann'), scope, seen, 'profile', ROW)).toHaveLength(1);
    });

    test('an administrator in their own session cannot name the person: nothing is recorded for them', async () => {
      await cm.accept(person('admin', { roles: ['admin'] }), scope, seen, 'profile', ROW);
      expect(lines('ann')).toEqual([]);
      expect(await cm.pendingFor('ann', scope, ROW)).toHaveLength(1);
    });

    test.each(['boot', 'schedule', 'system'])('accepting from a %s job is refused, and nothing is recorded', async (origin) => {
      const ctx = markJobContext({ username: 'ann', origin, requestedAt: new Date().toISOString(), reason: 'x' });
      await expect(cm.accept(ctx as never, scope, seen, 'profile', ROW)).rejects.toBeInstanceOf(ConsentRefusedError);
      expect(audited).toEqual([]);
      expect(lines('ann')).toEqual([]);
      expect(await cm.accept(markJobContext({ ...ctx, origin: 'request' }), scope, seen, 'sign-up', ROW)).toHaveLength(1);
    });

    test('on-failure refuse: a failed audit write refuses the acceptance and stores nothing', async () => {
      auditFails = true;
      await expect(cm.accept(person('ann'), scope, seen, 'profile', ROW)).rejects.toThrow();
      expect(lines('ann')).toEqual([]);
      auditFails = false;
      expect(await cm.pendingFor('ann', scope, ROW)).toHaveLength(1);
    });

    test('the person withdraws their own: audited first, then a withdraw line; the address is asked again, and accepting again stands', async () => {
      await cm.accept(person('ann'), scope, seen, 'profile', ROW);
      audited.length = 0;
      const [line, ...more] = await cm.withdrawOwn(person('ann'), scope, ROW, 'profile');
      expect(more).toEqual([]);
      expect(line).toMatchObject({ kind: 'withdraw', document, scope, subject: ROW, context: { by: 'ann', how: 'profile' } });
      expect(audited).toEqual([expect.objectContaining({ eventType: 'consent-withdraw', user: 'ann', reason: 'profile', metadata: expect.objectContaining({ scope, subject: ROW }) })]);
      expect(await cm.pendingFor('ann', scope, ROW)).toHaveLength(1);

      await cm.accept(person('ann'), scope, seen, 'profile', ROW);
      expect(await cm.pendingFor('ann', scope, ROW)).toEqual([]);
      expect(lines('ann').map((l) => l.kind)).toEqual(['accept', 'withdraw', 'accept']);
    });

    test.each([
      ['an agent token', { viaToken: { id: 't1', name: 'bot', scopes: ['profile-manage'] } }],
      ['a share link', { viaShare: { id: 's1' } }],
      ['a proxy acting for the person', { viaProxy: { grantId: 'g1', actor: 'jim' } }],
      ['an administrator acting for the person', { roles: ['admin'], viaProxy: { grantId: 'g2', actor: 'admin' } }],
      ['an anonymous visitor', { isAuthenticated: false }]
    ])('withdrawing through %s is refused, and the consent stands', async (_label, over) => {
      await cm.accept(person('ann'), scope, seen, 'profile', ROW);
      audited.length = 0;
      await expect(cm.withdrawOwn(person('ann', over as Partial<Subj>), scope, ROW, 'profile')).rejects.toBeInstanceOf(ConsentRefusedError);
      expect(audited).toEqual([]);
      expect(await cm.pendingFor('ann', scope, ROW)).toEqual([]);
    });

    test('withdrawing from a job is refused, and without profile-manage too', async () => {
      await cm.accept(person('ann'), scope, seen, 'profile', ROW);
      const job = markJobContext({ username: 'ann', origin: 'schedule', requestedAt: new Date().toISOString(), reason: 'x' });
      await expect(cm.withdrawOwn(job as never, scope, ROW, 'profile')).rejects.toBeInstanceOf(ConsentRefusedError);
      holdsProfileManage.delete('ann');
      await expect(cm.withdrawOwn(person('ann'), scope, ROW, 'profile')).rejects.toBeInstanceOf(ConsentRefusedError);
      expect(await cm.pendingFor('ann', scope, ROW)).toEqual([]);
    });

    test('an administrator withdrawing in their own session touches only their own records', async () => {
      await cm.accept(person('ann'), scope, seen, 'profile', ROW);
      expect(await cm.withdrawOwn(person('admin', { roles: ['admin'] }), scope, ROW, 'profile')).toEqual([]);
      expect(await cm.pendingFor('ann', scope, ROW)).toEqual([]);
    });

    test('on-failure refuse: a withdrawal that cannot be audited withdraws nothing', async () => {
      await cm.accept(person('ann'), scope, seen, 'profile', ROW);
      auditFails = true;
      await expect(cm.withdrawOwn(person('ann'), scope, ROW, 'profile')).rejects.toThrow();
      auditFails = false;
      expect(lines('ann').map((l) => l.kind)).toEqual(['accept']);
      expect(await cm.pendingFor('ann', scope, ROW)).toEqual([]);
    });
  });

  describe('recordEnrolmentConsent: the start-up backfill of #2721', () => {
    const boot = (over: Record<string, unknown> = {}): never =>
      markJobContext({ username: 'system', origin: 'boot', requestedAt: new Date().toISOString(), reason: 'backfill (#2721)', ...over }) as never;

    test('a boot job records the person\'s sign-in consent for the row they enrolled, audited first, by the system', async () => {
      const [record, ...more] = await cm.recordEnrolmentConsent(boot(), 'ann', 'channel-signin-link', ROW, 'second-factor-enrol');
      expect(more).toEqual([]);
      expect(record).toMatchObject({ kind: 'accept', document: 'channel-signin-link-consent', scope: 'channel-signin-link', version: '1', subject: ROW, account: '2026-01-01T00:00:00.000Z', context: { by: 'system', how: 'second-factor-enrol', origin: 'boot' } });
      expect(lines('ann')).toEqual([expect.objectContaining({ kind: 'accept', subject: ROW })]);
      expect(audited).toEqual([expect.objectContaining({ eventType: 'consent-grant', user: 'system', metadata: expect.objectContaining({ scope: 'channel-signin-link', subject: ROW, how: 'second-factor-enrol', origin: 'boot' }) })]);
      expect(await cm.pendingFor('ann', 'channel-signin-link', ROW)).toEqual([]);
      expect(await cm.hasRecordAbout('ann', 'channel-signin-link', ROW)).toBe(true);
    });

    test('the consent-grant event names the account the job recorded it for, and no address (#2721 review, finding 5)', async () => {
      await cm.recordEnrolmentConsent(boot(), 'ann', 'channel-signin-link', ROW, 'second-factor-enrol');
      expect(audited).toEqual([expect.objectContaining({ user: 'system', metadata: expect.objectContaining({ account: 'ann', subject: ROW }) })]);
      expect(JSON.stringify(audited)).not.toMatch(/@/);
    });

    test('a person\'s own acceptance adds no account to its event: the user already is the person', async () => {
      await cm.accept(person('ann'), 'channel-signin-link', [{ id: 'channel-signin-link-consent', version: '1' }], 'profile', ROW);
      expect((audited[0].metadata as Record<string, unknown>).account).toBeUndefined();
    });

    test.each([
      ['another account\'s row', [{ id: ROW, username: 'bob', kind: 'email' }]],
      ['a row that is not an email row', [{ id: ROW, username: 'ann', kind: 'sms' }]],
      ['a row that does not exist', []]
    ])('%s is refused: the door checks the row itself, whoever calls it (#2721 review, finding 6)', async (_label, held) => {
      rows = held;
      await expect(cm.recordEnrolmentConsent(boot(), 'ann', 'channel-signin-link', ROW, 'second-factor-enrol')).rejects.toBeInstanceOf(ConsentRefusedError);
      expect(audited).toEqual([]);
      expect(lines('ann')).toEqual([]);
    });

    test('a row that already stands is not recorded twice', async () => {
      await cm.recordEnrolmentConsent(boot(), 'ann', 'channel-signin-link', ROW, 'second-factor-enrol');
      expect(await cm.recordEnrolmentConsent(boot(), 'ann', 'channel-signin-link', ROW, 'second-factor-enrol')).toEqual([]);
      expect(lines('ann')).toHaveLength(1);
    });

    test.each([
      ['a request', { origin: 'request' }],
      ['a scheduled job', { origin: 'schedule' }],
      ['a boot job under a token', { viaToken: { id: 't1', name: 'bot', scopes: [] } }],
      ['a boot job under a share link', { viaShare: { id: 's1' } }],
      ['a boot job under a proxy grant', { viaProxy: { grantId: 'g1', actor: 'jim' } }]
    ])('%s is refused, and nothing is recorded', async (_label, over) => {
      await expect(cm.recordEnrolmentConsent(boot(over), 'ann', 'channel-signin-link', ROW, 'second-factor-enrol')).rejects.toBeInstanceOf(ConsentRefusedError);
      expect(audited).toEqual([]);
      expect(lines('ann')).toEqual([]);
    });

    test('a person\'s own session is refused: this door is the boot job\'s only', async () => {
      await expect(cm.recordEnrolmentConsent(person('ann'), 'ann', 'channel-signin-link', ROW, 'second-factor-enrol')).rejects.toBeInstanceOf(ConsentRefusedError);
      expect(lines('ann')).toEqual([]);
    });

    test.each(['core', 'channel-notice', 'recovery-words'])('the %s scope is refused: only sign-in links are backfilled', async (scope) => {
      await expect(cm.recordEnrolmentConsent(boot(), 'ann', scope as never, ROW, 'second-factor-enrol')).rejects.toBeInstanceOf(ConsentRefusedError);
      expect(lines('ann')).toEqual([]);
    });

    test('an account that is gone or inactive is refused', async () => {
      users.ann = { ...users.ann, isActive: false };
      await expect(cm.recordEnrolmentConsent(boot(), 'ann', 'channel-signin-link', ROW, 'second-factor-enrol')).rejects.toBeInstanceOf(ConsentRefusedError);
      await expect(cm.recordEnrolmentConsent(boot(), 'nobody', 'channel-signin-link', ROW, 'second-factor-enrol')).rejects.toBeInstanceOf(ConsentRefusedError);
      expect(audited).toEqual([]);
    });

    test('an inactive or missing account is refused with the reason, so a caller can tell it from a real error (#2721 review)', async () => {
      users.ann = { ...users.ann, isActive: false };
      await expect(cm.recordEnrolmentConsent(boot(), 'ann', 'channel-signin-link', ROW, 'second-factor-enrol')).rejects.toMatchObject({ reason: 'no-active-account' });
      await expect(cm.recordEnrolmentConsent(boot(), 'nobody', 'channel-signin-link', ROW, 'second-factor-enrol')).rejects.toMatchObject({ reason: 'no-active-account' });
      await expect(cm.recordEnrolmentConsent(boot(), 'ann', 'core', ROW, 'second-factor-enrol')).rejects.not.toMatchObject({ reason: 'no-active-account' });
    });

    test('on-failure refuse: a failed audit write stores nothing', async () => {
      auditFails = true;
      await expect(cm.recordEnrolmentConsent(boot(), 'ann', 'channel-signin-link', ROW, 'second-factor-enrol')).rejects.toThrow();
      expect(lines('ann')).toEqual([]);
    });

    test('accept itself still refuses a boot job', async () => {
      await expect(cm.accept(boot({ username: 'ann' }), 'channel-signin-link', [{ id: 'channel-signin-link-consent', version: '1' }], 'profile', ROW)).rejects.toBeInstanceOf(ConsentRefusedError);
    });
  });

  test('hasRecordAbout: any acceptance or withdrawal about the row, in that scope only (#2663)', async () => {
    const [[scope, document], [otherScope]] = SCOPES;
    const seen = [{ id: document, version: '1' }];
    expect(await cm.hasRecordAbout('ann', scope, ROW)).toBe(false);
    await cm.accept(person('ann'), scope, seen, 'profile', ROW);
    expect(await cm.hasRecordAbout('ann', scope, ROW)).toBe(true);
    await cm.withdrawOwn(person('ann'), scope, ROW, 'profile');
    expect(await cm.hasRecordAbout('ann', scope, ROW)).toBe(true);
    expect(await cm.hasRecordAbout('ann', scope, 'another-row')).toBe(false);
    expect(await cm.hasRecordAbout('ann', otherScope, ROW)).toBe(false);
    expect(await cm.hasRecordAbout('bob', scope, ROW)).toBe(false);
  });

  test('standsAbout: an acceptance about the row not withdrawn, at any version, in that scope only (#2663)', async () => {
    const [[scope, document], [otherScope]] = SCOPES;
    expect(await cm.standsAbout('ann', scope, ROW)).toBe(false);
    await cm.accept(person('ann'), scope, [{ id: document, version: '1' }], 'profile', ROW);
    expect(await cm.standsAbout('ann', scope, ROW)).toBe(true);
    pages[document] = { ...pages[document], version: 2 };
    expect(await cm.pendingFor('ann', scope, ROW)).toHaveLength(1);
    expect(await cm.standsAbout('ann', scope, ROW)).toBe(true);
    expect(await cm.standsAbout('ann', scope, 'another-row')).toBe(false);
    expect(await cm.standsAbout('ann', otherScope, ROW)).toBe(false);
    await cm.withdrawOwn(person('ann'), scope, ROW, 'profile');
    expect(await cm.standsAbout('ann', scope, ROW)).toBe(false);
  });

  test('withdrawOwn is for the channel scopes only: core\'s terms and the subject-bound words are refused', async () => {
    await expect(cm.withdrawOwn(person('ann'), 'core', ROW, 'profile')).rejects.toBeInstanceOf(ConsentRefusedError);
    await expect(cm.withdrawOwn(person('ann'), 'recovery-words', ROW, 'profile')).rejects.toBeInstanceOf(ConsentRefusedError);
    await expect(cm.withdrawOwn(person('ann'), 'remember-browser', ROW, 'profile')).rejects.toBeInstanceOf(ConsentRefusedError);
  });

  test('"Your consents" lists both scopes, each address with its acceptance and its withdrawals', async () => {
    await cm.accept(person('ann'), 'channel-signin-link', [{ id: 'channel-signin-link-consent', version: '1' }], 'profile', ROW);
    await cm.accept(person('ann'), 'channel-notice', [{ id: 'channel-notice-consent', version: '1' }], 'profile', ROW);
    await cm.withdrawOwn(person('ann'), 'channel-notice', ROW, 'profile');

    const status = await cm.statusFor(person('ann'));
    expect(status.map((s) => s.scope)).toEqual(['core', 'channel-signin-link', 'channel-notice']);

    const [signin] = status.find((s) => s.scope === 'channel-signin-link')!.statuses;
    expect(signin.document.id).toBe('channel-signin-link-consent');
    expect(signin.subject).toBe(ROW);
    expect(signin.current).toMatchObject({ kind: 'accept', subject: ROW });
    expect(signin.withdrawals).toEqual([]);

    const [notice] = status.find((s) => s.scope === 'channel-notice')!.statuses;
    expect(notice.subject).toBe(ROW);
    expect(notice.current).toBeNull();
    expect(notice.withdrawals).toEqual([expect.objectContaining({ kind: 'withdraw', subject: ROW, context: expect.objectContaining({ how: 'profile' }) })]);
  });

  test('"Your consents" lists a channel scope only once the person has a record in it', async () => {
    expect((await cm.statusFor(person('ann'))).map((s) => s.scope)).toEqual(['core']);
    await cm.accept(person('ann'), 'channel-notice', [{ id: 'channel-notice-consent', version: '1' }], 'profile', ROW);
    expect((await cm.statusFor(person('ann'))).map((s) => s.scope)).toEqual(['core', 'channel-notice']);
  });

  test('deleting the account names each entry\'s scope and subject in the consent-withdraw record', async () => {
    await cm.accept(person('ann'), 'core', [{ id: 'terms-of-service', version: '1' }, { id: 'privacy-policy', version: '1' }], 'sign-in');
    await cm.accept(person('ann'), 'channel-signin-link', [{ id: 'channel-signin-link-consent', version: '1' }], 'profile', ROW);
    await cm.accept(person('ann'), 'channel-notice', [{ id: 'channel-notice-consent', version: '1' }], 'profile', 'address-row-2');
    audited.length = 0;

    await cm.removeAccount('ann', person('admin', { roles: ['admin'] }));
    const [event] = audited;
    expect(event).toMatchObject({ eventType: 'consent-withdraw', resource: 'ann', reason: 'account-deleted' });
    const accepted = (event.metadata as { accepted: Array<Record<string, unknown>> }).accepted;
    expect(accepted).toEqual([
      expect.objectContaining({ document: 'terms-of-service', scope: 'core' }),
      expect.objectContaining({ document: 'privacy-policy', scope: 'core' }),
      expect.objectContaining({ document: 'channel-signin-link-consent', scope: 'channel-signin-link', subject: ROW }),
      expect.objectContaining({ document: 'channel-notice-consent', scope: 'channel-notice', subject: 'address-row-2' })
    ]);
    expect(accepted[0]).not.toHaveProperty('subject');
    expect(fs.existsSync(file('ann'))).toBe(false);
  });
});
