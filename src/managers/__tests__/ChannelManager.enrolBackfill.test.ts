/**
 * #2721 — an `email` second factor enrolled in v5.52.0 or v5.52.1 has no
 * `channel-signin-link` record, so a password alone signed in. At the first
 * start after the fix, ChannelManager records the `second-factor-enrol`
 * consent for each such row: made at or after the cutover, no record about it,
 * and added by the second-factor enrolment (label `Email: approve sign-ins`,
 * or, when renamed, the label the `credential-add` audit entry holds). A row
 * added for notices only is left alone. Once, by `enrol-backfill.json` beside
 * `cutover.json`.
 *
 * Files go to a per-test mkdtemp folder, removed afterwards. Accounts,
 * credentials, consent and the audit sink are stand-ins.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ChannelManager from '../ChannelManager';
import { ConsentRefusedError } from '../ConsentManager';
import logger from '../../utils/logger';

interface Row { id: string; username: string; kind: string; subject: string; label: string; createdAt: string }

const CUTOVER = '2026-12-07T14:34:00.000Z';
const BEFORE = '2026-12-01T00:00:00.000Z';
const AFTER = '2026-12-08T09:00:00.000Z';
const FACTOR = 'Email: approve sign-ins';
const NOTICE = 'Email address';
const SCOPE = 'channel-signin-link';
const MARKER = 'enrol-backfill.json';

describe('ChannelManager backfill of email second factors (#2721)', () => {
  let dir: string;
  let rows: Row[];
  let audited: Array<Record<string, unknown>>;
  /** `scope|row` of each record, an acceptance or a withdrawal. */
  let recorded: Set<string>;
  let granted: Array<{ username: string; scope: string; subject: string; how: string; by: string; origin: string }>;
  /** The label each row's `credential-add` audit entry holds, by row id; a row not here has no entry. */
  let addedAs: Record<string, string>;
  /** The way each row was added (the entry's `how`), by row id. */
  let addedHow: Record<string, string>;
  /** Each call of the audit lookup, by account. */
  let lookups: string[];
  let searchFails: boolean;
  /** What the audit log says about how far back it reaches (#2736); complete unless a test says otherwise. */
  let auditWindow: { truncated: boolean; oldestTimestamp: string | null };
  let windowFails: boolean;
  let windowLookups: number;
  let acceptFails: boolean;
  /** Accounts ConsentManager finds inactive or gone. */
  let inactive: Set<string>;
  let warned: string[];

  const build = async (): Promise<ChannelManager> => {
    const managers: Record<string, unknown> = {
      ConfigurationManager: {
        getProperty: (_k: string, d: unknown) => d,
        getResolvedDataPath: (k: string, d: string) => (k === 'ngdpbase.channels.storagedir' ? dir : d)
      },
      EmailManager: { isEnabled: () => true, send: () => Promise.resolve() },
      AuthManager: {
        channelAddress: (id: string) => rows.find((r) => r.id === id) ?? null,
        channelAddressCount: () => rows.length,
        allChannelEmailRows: () => rows
      },
      ConsentManager: {
        keepsRecords: () => true,
        documents: () => Promise.resolve([{ id: 'channel-signin-link-consent', version: '1', title: 'Sign-in links' }]),
        pendingFor: (_u: string, scope: string, subject?: string) => Promise.resolve(recorded.has(`${scope}|${subject}`) ? [] : [{ id: 'channel-signin-link-consent', version: '1' }]),
        hasRecordAbout: (_u: string, scope: string, subject: string) => Promise.resolve(recorded.has(`${scope}|${subject}`)),
        standsAbout: (_u: string, scope: string, subject: string) => Promise.resolve(recorded.has(`${scope}|${subject}`)),
        recordEnrolmentConsent: async (ctx: { username: string; origin: string }, username: string, scope: string, subject: string, how: string) => {
          const refusal = inactive.has(username)
            ? new ConsentRefusedError(`No active account '${username}' to record an acceptance on`, 'no-active-account')
            : acceptFails ? new Error('consent refused') : null;
          if (refusal) throw refusal;
          granted.push({ username, scope, subject, how, by: ctx.username, origin: ctx.origin });
          recorded.add(`${scope}|${subject}`);
          return [{}];
        }
      },
      AuditManager: {
        logAuditEvent: (e: Record<string, unknown>) => { audited.push(e); return Promise.resolve('evt'); },
        flushAuditQueue: () => Promise.resolve(),
        credentialAddWindow: () => {
          windowLookups++;
          return windowFails ? Promise.reject(new Error('audit window unreadable')) : Promise.resolve(auditWindow);
        },
        credentialAddEntries: (_ctx: unknown, username: string) => {
          lookups.push(username);
          if (searchFails) return Promise.reject(new Error('audit log unreadable'));
          return Promise.resolve(new Map(rows.filter((r) => r.username === username && addedAs[r.id] !== undefined)
            .map((r) => [r.id, { label: addedAs[r.id], how: addedHow[r.id] ?? null }])));
        }
      }
    };
    const manager = new ChannelManager({ getManager: (n: string) => managers[n] ?? null });
    await manager.initialize();
    return manager;
  };

  const row = (id: string, username: string, label: string, createdAt = AFTER): Row =>
    ({ id, username, kind: 'email', subject: `${username}-secret@example.org`, label, createdAt });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'channels-2721-'));
    fs.writeFileSync(path.join(dir, 'cutover.json'), JSON.stringify({ at: CUTOVER }));
    rows = [];
    audited = [];
    recorded = new Set();
    granted = [];
    addedAs = {};
    addedHow = {};
    lookups = [];
    searchFails = false;
    auditWindow = { truncated: false, oldestTimestamp: null };
    windowFails = false;
    windowLookups = 0;
    acceptFails = false;
    inactive = new Set();
    warned = [];
    vi.spyOn(logger, 'warn').mockImplementation((m: unknown) => { warned.push(String(m)); return logger; });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const migrations = (): Array<Record<string, unknown>> => audited.filter((e) => e.eventType === 'channel-migrate');

  test('a second-factor row at or after the cutover with no record gets the second-factor-enrol consent, by the system at boot', async () => {
    rows = [row('r1', 'ann', FACTOR), row('r2', 'bo', FACTOR, CUTOVER)];
    await build();
    expect(granted.map(({ username, scope, subject, how }) => ({ username, scope, subject, how }))).toEqual([
      { username: 'ann', scope: SCOPE, subject: 'r1', how: 'second-factor-enrol' },
      { username: 'bo', scope: SCOPE, subject: 'r2', how: 'second-factor-enrol' }
    ]);
    expect(granted.every((g) => g.origin === 'boot')).toBe(true);
  });

  test('after the backfill the row reads on, so the account needs a second step', async () => {
    rows = [row('r1', 'ann', FACTOR)];
    const cm = await build();
    expect(await cm.stateOf('ann', { id: 'r1' }, 'signin-link')).toBe('on');
  });

  test('a row added only for notices is left alone', async () => {
    rows = [row('r1', 'ann', NOTICE)];
    addedAs = { r1: NOTICE };
    const cm = await build();
    expect(granted).toEqual([]);
    expect(await cm.stateOf('ann', { id: 'r1' }, 'signin-link')).toBe('off');
  });

  test('a row renamed by the person is found by the label its credential-add entry holds', async () => {
    rows = [row('r1', 'ann', 'My work inbox'), row('r2', 'bo', 'Renamed notices')];
    addedAs = { r1: FACTOR, r2: NOTICE };
    await build();
    expect(granted.map((g) => g.subject)).toEqual(['r1']);
  });

  test('a renamed row with no audit entry to read is left alone: nothing is granted on a guess', async () => {
    rows = [row('r1', 'ann', 'My work inbox')];
    await build();
    expect(granted).toEqual([]);
  });

  describe('a renamed row the audit log cannot settle (#2721 review, finding 1)', () => {
    test('a search that fails counts the row failed: no marker, a failure event, tried again at the next start', async () => {
      rows = [row('r1', 'ann', 'My work inbox')];
      searchFails = true;
      await build();
      expect(granted).toEqual([]);
      expect(fs.existsSync(path.join(dir, MARKER))).toBe(false);
      expect(migrations()).toEqual([expect.objectContaining({ result: 'failure', metadata: expect.objectContaining({ failed: 1 }) })]);
      searchFails = false;
      addedAs = { r1: FACTOR };
      await build();
      expect(granted.map((g) => g.subject)).toEqual(['r1']);
      expect(fs.existsSync(path.join(dir, MARKER))).toBe(true);
    });

    test('an unresolved row does not hold back a factor row on the same start', async () => {
      rows = [row('r1', 'ann', FACTOR), row('r2', 'bo', 'Renamed')];
      addedAs = { r1: FACTOR };
      await build();
      expect(granted.map((g) => g.subject)).toEqual(['r1']);
      expect(fs.existsSync(path.join(dir, MARKER))).toBe(true);
      expect((migrations()[0].metadata as Record<string, unknown>).unresolved).toBe(1);
    });

    test('no entry on a renamed row is counted unresolved in the channel-migrate event, a count and no name; the marker is written', async () => {
      rows = [row('row-secret-1', 'zelda', 'My work inbox'), row('row-secret-2', 'quinn', 'Other'), row('row-secret-3', 'cy', FACTOR)];
      addedAs = { 'row-secret-3': FACTOR };
      await build();
      const [event] = migrations();
      expect(event.result).toBe('success');
      expect(event.metadata).toEqual(expect.objectContaining({ count: 1, unresolved: 2 }));
      const text = JSON.stringify(event);
      for (const leak of ['zelda', 'quinn', 'example.org', 'row-secret']) expect(text).not.toContain(leak);
      expect(fs.existsSync(path.join(dir, MARKER))).toBe(true);
    });

    test('signInLinkGap reports them as their own number, not as notice rows', async () => {
      rows = [row('r1', 'ann', 'My work inbox'), row('r2', 'bo', NOTICE)];
      addedAs = { r2: NOTICE };
      const cm = await build();
      expect(await cm.signInLinkGap()).toEqual({
        cutover: CUTOVER, emailRows: 2, afterCutover: 2, afterCutoverNoRecord: 2, afterCutoverFactorNoRecord: 0, afterCutoverFactorUnresolved: 1
      });
    });

    test('signInLinkGap is null when the audit log cannot be searched: never a false all-clear', async () => {
      rows = [row('r1', 'ann', 'My work inbox')];
      const cm = await build();
      searchFails = true;
      expect(await cm.signInLinkGap()).toBeNull();
    });
  });

  test('a row from before the cutover is left alone: it is already carried over', async () => {
    rows = [row('r1', 'ann', FACTOR, BEFORE)];
    await build();
    expect(granted).toEqual([]);
  });

  test('a row that already has a record, even a withdrawn one, is left alone', async () => {
    rows = [row('r1', 'ann', FACTOR), row('r2', 'bo', FACTOR)];
    recorded = new Set([`${SCOPE}|r1`, `${SCOPE}|r2`]);
    await build();
    expect(granted).toEqual([]);
  });

  test('a second start does nothing: the marker is kept, owner-only, and no new audit event', async () => {
    rows = [row('r1', 'ann', FACTOR)];
    await build();
    expect(granted).toHaveLength(1);
    expect(fs.statSync(path.join(dir, MARKER)).mode & 0o777).toBe(0o600);
    granted = [];
    audited = [];
    recorded.clear();
    await build();
    expect(granted).toEqual([]);
    expect(migrations()).toEqual([]);
  });

  test('one channel-migrate event holds a count only, never a name, address or row id', async () => {
    rows = [row('row-secret-1', 'zelda', FACTOR), row('row-secret-2', 'quinn', FACTOR), row('row-secret-3', 'cy', NOTICE)];
    addedAs = { 'row-secret-3': NOTICE };
    await build();
    const events = migrations();
    expect(events).toHaveLength(1);
    expect((events[0].metadata as Record<string, unknown>).count).toBe(2);
    const text = JSON.stringify(events[0]);
    for (const leak of ['zelda', 'quinn', 'example.org', 'row-secret']) expect(text).not.toContain(leak);
  });

  test('when a consent cannot be recorded no marker is written, so the next start tries again', async () => {
    rows = [row('r1', 'ann', FACTOR)];
    acceptFails = true;
    await build();
    expect(fs.existsSync(path.join(dir, MARKER))).toBe(false);
    acceptFails = false;
    await build();
    expect(granted.map((g) => g.subject)).toEqual(['r1']);
    expect(fs.existsSync(path.join(dir, MARKER))).toBe(true);
  });

  describe('the credential-add entry decides, not the label the person can edit (#2721 review, finding 4)', () => {
    test('a notice row renamed to the factor label is not a factor: its entry says Email address', async () => {
      rows = [row('r1', 'ann', FACTOR)];
      addedAs = { r1: NOTICE };
      addedHow = { r1: 'channel-verify' };
      await build();
      expect(granted).toEqual([]);
    });

    test('an entry with the factor label whose how is channel-verify is a notice row, not a factor', async () => {
      rows = [row('r1', 'ann', 'Mine')];
      addedAs = { r1: FACTOR };
      addedHow = { r1: 'channel-verify' };
      await build();
      expect(granted).toEqual([]);
    });

    test('an entry with the factor label and no channel-verify how is a factor, whatever the row is called now', async () => {
      rows = [row('r1', 'ann', NOTICE)];
      addedAs = { r1: FACTOR };
      await build();
      expect(granted.map((g) => g.subject)).toEqual(['r1']);
    });

    test('no entry (audit purged) and the row still carries the factor label: the label is used', async () => {
      rows = [row('r1', 'ann', FACTOR)];
      await build();
      expect(granted.map((g) => g.subject)).toEqual(['r1']);
    });
  });

  describe('one audit scan per account, not per row (#2721 review, finding 7)', () => {
    const many = (): Row[] => [row('r1', 'ann', 'A'), row('r2', 'ann', 'B'), row('r3', 'ann', 'C'), row('r4', 'bo', 'D')];

    test('signInLinkGap searches the audit log once for each account that has a row with no record', async () => {
      rows = many();
      const cm = await build();
      lookups = [];
      await cm.signInLinkGap();
      expect(lookups.sort()).toEqual(['ann', 'bo']);
    });

    test('the backfill does the same, and a failed search is not repeated for the account\'s other rows', async () => {
      rows = many();
      searchFails = true;
      await build();
      expect(lookups.sort()).toEqual(['ann', 'bo']);
      expect(migrations()).toEqual([expect.objectContaining({ result: 'failure', metadata: expect.objectContaining({ failed: 4 }) })]);
    });
  });

  describe('an inactive or missing account (#2721 review, findings 2 and 3)', () => {
    test('is skipped, not failed: the other rows are recorded and the marker is written', async () => {
      rows = [row('r1', 'suspended', FACTOR), row('r2', 'ann', FACTOR), row('r3', 'gone', FACTOR)];
      inactive = new Set(['suspended', 'gone']);
      await build();
      expect(granted.map((g) => g.subject)).toEqual(['r2']);
      expect(fs.existsSync(path.join(dir, MARKER))).toBe(true);
      const [event] = migrations();
      expect(event).toEqual(expect.objectContaining({ result: 'success', metadata: expect.objectContaining({ count: 1, skipped: 2 }) }));
      expect((event.metadata as Record<string, unknown>).failed).toBeUndefined();
    });

    test('names no account in the event or in a log line', async () => {
      rows = [row('row-secret-1', 'zelda', FACTOR)];
      inactive = new Set(['zelda']);
      await build();
      const text = JSON.stringify(migrations()) + warned.join('\n');
      for (const leak of ['zelda', 'example.org', 'row-secret']) expect(text).not.toContain(leak);
    });

    test('a real error on another row is still a failure: no marker', async () => {
      rows = [row('r1', 'suspended', FACTOR), row('r2', 'ann', FACTOR)];
      inactive = new Set(['suspended']);
      acceptFails = true;
      await build();
      expect(fs.existsSync(path.join(dir, MARKER))).toBe(false);
      expect(migrations()).toEqual([expect.objectContaining({ result: 'failure', metadata: expect.objectContaining({ failed: 1, skipped: 1 }) })]);
    });

    test('a second start does nothing once the marker exists, though a suspended account still has a factor row', async () => {
      rows = [row('r1', 'suspended', FACTOR)];
      inactive = new Set(['suspended']);
      await build();
      expect(fs.existsSync(path.join(dir, MARKER))).toBe(true);
      audited = [];
      warned = [];
      await build();
      expect(migrations()).toEqual([]);
      expect(warned).toEqual([]);
      expect(granted).toEqual([]);
    });
  });

  describe('skipped accounts are tried again at the next start (#2736, part 1)', () => {
    const marker = (): Record<string, unknown> => JSON.parse(fs.readFileSync(path.join(dir, MARKER), 'utf8')) as Record<string, unknown>;

    test('the marker holds the ids of the skipped rows and no account name or address', async () => {
      rows = [row('row-secret-1', 'zelda', FACTOR), row('r2', 'ann', FACTOR)];
      inactive = new Set(['zelda']);
      await build();
      expect(marker().skippedIds).toEqual(['row-secret-1']);
      expect(JSON.stringify(marker())).not.toContain('zelda');
      expect(JSON.stringify(marker())).not.toContain('example.org');
    });

    test('a marker with no skipped rows keeps an empty list', async () => {
      rows = [row('r1', 'ann', FACTOR)];
      await build();
      expect(marker().skippedIds).toEqual([]);
    });

    test('after the account is reactivated, the next start records its consent and drops the id', async () => {
      rows = [row('r1', 'suspended', FACTOR)];
      inactive = new Set(['suspended']);
      const cm = await build();
      expect(granted).toEqual([]);
      expect(await cm.stateOf('suspended', { id: 'r1' }, 'signin-link')).toBe('off');
      inactive = new Set();
      audited = [];
      const again = await build();
      expect(granted.map((g) => ({ subject: g.subject, how: g.how, origin: g.origin }))).toEqual([{ subject: 'r1', how: 'second-factor-enrol', origin: 'boot' }]);
      expect(await again.stateOf('suspended', { id: 'r1' }, 'signin-link')).toBe('on');
      expect(marker().skippedIds).toEqual([]);
      expect(migrations()).toEqual([expect.objectContaining({ result: 'success', metadata: expect.objectContaining({ count: 1, skipped: 0 }) })]);
    });

    test('an account still inactive keeps its id, and the retry is silent: no event, no warning', async () => {
      rows = [row('r1', 'suspended', FACTOR)];
      inactive = new Set(['suspended']);
      await build();
      audited = [];
      warned = [];
      await build();
      expect(marker().skippedIds).toEqual(['r1']);
      expect(migrations()).toEqual([]);
      expect(warned).toEqual([]);
      expect(granted).toEqual([]);
    });

    test('a transient error on the retry keeps the id and says so with a failure event', async () => {
      rows = [row('r1', 'suspended', FACTOR)];
      inactive = new Set(['suspended']);
      await build();
      inactive = new Set();
      acceptFails = true;
      audited = [];
      await build();
      expect(marker().skippedIds).toEqual(['r1']);
      expect(migrations()).toEqual([expect.objectContaining({ result: 'failure', metadata: expect.objectContaining({ failed: 1 }) })]);
      acceptFails = false;
      await build();
      expect(granted.map((g) => g.subject)).toEqual(['r1']);
      expect(marker().skippedIds).toEqual([]);
    });

    test('an id is dropped when the row is gone, already has a record, or turns out to be a notice row', async () => {
      rows = [row('r1', 'a', FACTOR), row('r2', 'b', FACTOR), row('r3', 'c', FACTOR), row('r4', 'd', FACTOR)];
      inactive = new Set(['a', 'b', 'c', 'd']);
      await build();
      expect(marker().skippedIds).toEqual(['r1', 'r2', 'r3', 'r4']);
      inactive = new Set(['a', 'b', 'c', 'd']);
      rows = rows.filter((r) => r.id !== 'r1');
      recorded.add(`${SCOPE}|r2`);
      addedAs = { r3: NOTICE };
      addedHow = { r3: 'channel-verify' };
      await build();
      expect(marker().skippedIds).toEqual(['r4']);
      expect(granted).toEqual([]);
    });

    test('only the skipped rows are looked at: a factor row with no record that is not on the list is left alone', async () => {
      rows = [row('r1', 'suspended', FACTOR)];
      inactive = new Set(['suspended']);
      await build();
      rows.push(row('r2', 'late', FACTOR));
      inactive = new Set();
      await build();
      expect(granted.map((g) => g.subject)).toEqual(['r1']);
    });

    test('a marker written before this change has no list and is read as empty: nothing is retried', async () => {
      rows = [row('r1', 'ann', FACTOR)];
      fs.writeFileSync(path.join(dir, MARKER), JSON.stringify({ at: AFTER, count: 0 }));
      await build();
      expect(granted).toEqual([]);
      expect(lookups).toEqual([]);
      expect(migrations()).toEqual([]);
    });

    test('a marker whose list is not a list of text is read as empty', async () => {
      rows = [row('r1', 'ann', FACTOR)];
      fs.writeFileSync(path.join(dir, MARKER), JSON.stringify({ at: AFTER, count: 0, skippedIds: [1, { id: 'r1' }] }));
      await build();
      expect(granted).toEqual([]);
    });

    test('an unreadable marker is not retried and does not stop the start', async () => {
      rows = [row('r1', 'ann', FACTOR)];
      fs.writeFileSync(path.join(dir, MARKER), '{not json');
      await expect(build()).resolves.toBeDefined();
      expect(granted).toEqual([]);
    });
  });

  describe('a row older than the audit window is unresolved (#2736, part 2)', () => {
    const OLDEST = '2026-12-09T00:00:00.000Z';
    const OLD = '2026-12-08T09:00:00.000Z';
    const event = (): Record<string, unknown> => migrations()[0].metadata as Record<string, unknown>;

    test('a factor-labelled row with no entry, older than the window, is recorded and counted unresolved', async () => {
      rows = [row('r1', 'ann', FACTOR, OLD)];
      auditWindow = { truncated: false, oldestTimestamp: OLDEST };
      await build();
      expect(granted.map((g) => g.subject)).toEqual(['r1']);
      expect(event()).toEqual(expect.objectContaining({ count: 1, unresolved: 1 }));
    });

    test('a renamed row with no entry, older than the window, is counted unresolved and not recorded', async () => {
      rows = [row('r1', 'ann', 'My work inbox', OLD)];
      auditWindow = { truncated: false, oldestTimestamp: OLDEST };
      await build();
      expect(granted).toEqual([]);
      expect(event()).toEqual(expect.objectContaining({ count: 0, unresolved: 1 }));
    });

    test('a row made at the oldest instant, or later, is inside the window: a missing entry is read as before', async () => {
      rows = [row('r1', 'ann', FACTOR, OLDEST), row('r2', 'bo', FACTOR, '2026-12-10T00:00:00.000Z')];
      auditWindow = { truncated: false, oldestTimestamp: OLDEST };
      await build();
      expect(granted.map((g) => g.subject)).toEqual(['r1', 'r2']);
      expect(event().unresolved).toBe(0);
    });

    test('a log that reports itself truncated, or has no readable record at all, puts every row with no entry outside the window', async () => {
      rows = [row('r1', 'ann', FACTOR, AFTER), row('r2', 'bo', 'Renamed', AFTER)];
      auditWindow = { truncated: true, oldestTimestamp: null };
      await build();
      expect(granted.map((g) => g.subject)).toEqual(['r1']);
      expect(event()).toEqual(expect.objectContaining({ count: 1, unresolved: 2 }));
    });

    test('a row that has its entry is decided by the entry, whatever the window says', async () => {
      rows = [row('r1', 'ann', FACTOR, OLD), row('r2', 'bo', FACTOR, OLD)];
      addedAs = { r1: FACTOR, r2: NOTICE };
      addedHow = { r2: 'channel-verify' };
      auditWindow = { truncated: true, oldestTimestamp: OLDEST };
      await build();
      expect(granted.map((g) => g.subject)).toEqual(['r1']);
      expect(event().unresolved).toBe(0);
    });

    test('the warning does not say a factor-labelled row was not recorded when it was', async () => {
      rows = [row('r1', 'ann', FACTOR, OLD), row('r2', 'bo', 'Renamed', OLD), row('r3', 'cy', 'Renamed too', OLD)];
      auditWindow = { truncated: false, oldestTimestamp: OLDEST };
      await build();
      const line = warned.find((w) => w.includes('credential-add')) ?? '';
      expect(line).toContain('3 email row(s)');
      expect(line).toContain('1 with the second-factor label were recorded');
      expect(line).toContain('2 renamed ones were not');
      expect(line).not.toMatch(/: not recorded/);
    });

    test('the window is asked for once for the whole pass, not per row', async () => {
      rows = [row('r1', 'ann', FACTOR, OLD), row('r2', 'bo', FACTOR, OLD), row('r3', 'ann', 'X', OLD)];
      auditWindow = { truncated: false, oldestTimestamp: OLDEST };
      await build();
      expect(windowLookups).toBe(1);
    });

    test('a window that cannot be read counts the rows failed: no marker, tried again at the next start', async () => {
      rows = [row('r1', 'ann', FACTOR)];
      windowFails = true;
      await build();
      expect(granted).toEqual([]);
      expect(fs.existsSync(path.join(dir, MARKER))).toBe(false);
      expect(migrations()).toEqual([expect.objectContaining({ result: 'failure' })]);
      windowFails = false;
      await build();
      expect(granted.map((g) => g.subject)).toEqual(['r1']);
    });

    test('a skipped row that is out of the window is recorded on the retry, and counted unresolved again', async () => {
      rows = [row('r1', 'suspended', FACTOR, OLD)];
      auditWindow = { truncated: false, oldestTimestamp: OLDEST };
      inactive = new Set(['suspended']);
      await build();
      inactive = new Set();
      audited = [];
      await build();
      expect(granted.map((g) => g.subject)).toEqual(['r1']);
      expect(event()).toEqual(expect.objectContaining({ count: 1, unresolved: 1 }));
    });

    test('signInLinkGap counts an out-of-window factor-labelled row with the factor rows still to record, which the backfill clears', async () => {
      rows = [row('r1', 'ann', FACTOR, OLD)];
      auditWindow = { truncated: false, oldestTimestamp: OLDEST };
      acceptFails = true;
      const before = await build();
      expect(await before.signInLinkGap()).toEqual(expect.objectContaining({ afterCutoverFactorNoRecord: 1, afterCutoverFactorUnresolved: 0 }));
      acceptFails = false;
      const after = await build();
      expect(await after.signInLinkGap()).toEqual(expect.objectContaining({ afterCutoverNoRecord: 0, afterCutoverFactorNoRecord: 0 }));
    });
  });

  test('an account named like the marker cannot remove or overwrite it', async () => {
    rows = [row('r1', 'ann', FACTOR)];
    const cm = await build();
    const before = fs.readFileSync(path.join(dir, MARKER), 'utf8');
    await cm.removeAccount('enrol-backfill');
    await cm.removeAccount('Enrol-Backfill');
    expect(fs.readFileSync(path.join(dir, MARKER), 'utf8')).toBe(before);
  });

  test('signInLinkGap counts the second-factor rows still without a record, which is 0 after the backfill', async () => {
    rows = [row('r1', 'ann', FACTOR), row('r2', 'bo', NOTICE)];
    addedAs = { r2: NOTICE };
    acceptFails = true;
    const before = await build();
    expect(await before.signInLinkGap()).toEqual({ cutover: CUTOVER, emailRows: 2, afterCutover: 2, afterCutoverNoRecord: 2, afterCutoverFactorNoRecord: 1, afterCutoverFactorUnresolved: 0 });
    acceptFails = false;
    const after = await build();
    expect(await after.signInLinkGap()).toEqual({ cutover: CUTOVER, emailRows: 2, afterCutover: 2, afterCutoverNoRecord: 1, afterCutoverFactorNoRecord: 0, afterCutoverFactorUnresolved: 0 });
  });
});
