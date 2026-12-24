/**
 * Postal mail is a request to a person (#1969): the site posts no letters, so
 * it tells the holders of the role the site names
 * (`ngdpbase.communication.postal-mail.role`, `admin` by default) who to post
 * to, at which address, with a link to the document. The same role is told
 * when a person cannot be reached at all, or when a method they chose has lost
 * its address. NotificationManager here records what it is asked; the
 * role lookup itself is tested in NotificationManager.roleHolders.test.ts.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ChannelManager from '../ChannelManager';

type Rec = Record<string, unknown> & { '@id': string; identifier: string };

const ADMIN = { username: 'root', roles: ['admin'], isAuthenticated: true } as never;
const DOC = { title: 'Invoice 2026-12 for unit 4B', link: 'https://wiki.example.org/accounting/invoices/12' };
const HOME = { '@type': 'PostalAddress', streetAddress: '1 Elm St', addressLocality: 'Springfield', addressRegion: 'MA', postalCode: '01101' };

describe('ChannelManager postal mail request (#1969)', () => {
  let dir: string;
  let people: Record<string, Rec>;
  let config: Record<string, unknown>;
  let told: Array<{ role: string; title?: string; message?: string; level?: string }>;
  let nobody: boolean;
  let cm: ChannelManager;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'channels-1969b-'));
    config = {};
    told = [];
    nobody = false;
    people = {
      ann: { '@id': 'urn:uuid:ann', identifier: 'ann', name: 'Ann Lee', email: 'ann@example.org', address: HOME },
      bob: { '@id': 'urn:uuid:bob', identifier: 'bob', name: 'Bob Ray' },
      cy: { '@id': 'urn:uuid:cy', identifier: 'cy', name: 'Cy Dee', address: HOME }
    };
    const managers: Record<string, unknown> = {
      ConfigurationManager: {
        getProperty: (k: string, d: unknown) => (k in config ? config[k] : d),
        getResolvedDataPath: (k: string, d: string) => (k === 'ngdpbase.channels.storagedir' ? dir : d)
      },
      UserManager: { getUser: (u: string) => Promise.resolve({ username: u, createdAt: '2026-01-01T00:00:00.000Z' }) },
      AuthManager: { channelAddress: () => null, accountEmailLink: () => Promise.resolve(null), listCredentials: () => Promise.resolve([]) },
      IdentityManager: {
        getByIdentifier: (_ctx: unknown, identifier: string) => Promise.resolve(people[identifier] ?? null),
        update: (_ctx: unknown, id: string, patch: Record<string, unknown>) => {
          const rec = Object.values(people).find((p) => p['@id'] === id);
          if (rec) Object.assign(rec, patch);
          return Promise.resolve(rec ?? null);
        }
      },
      NotificationManager: {
        notifyRoleHolders: (role: string, input: { title?: string; message?: string; level?: string }) => {
          if (nobody) return Promise.resolve(null);
          told.push({ role, ...input });
          return Promise.resolve(`notification_${told.length}`);
        }
      },
      AuditManager: { logAuditEvent: () => Promise.resolve('evt'), flushAuditQueue: () => Promise.resolve() }
    };
    cm = new ChannelManager({ getManager: (n: string) => managers[n] ?? null });
    await cm.initialize();
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  describe('requestPostalMail', () => {
    test('one notice to the default role, naming the person, the postal address and the document link', async () => {
      expect(await cm.requestPostalMail(ADMIN, 'ann', DOC)).toBe('requested');
      expect(told).toHaveLength(1);
      expect(told[0].role).toBe('admin');
      const text = `${told[0].title}\n${told[0].message}`;
      for (const part of ['Ann Lee', '1 Elm St', 'Springfield', '01101', DOC.link, DOC.title]) expect(text).toContain(part);
    });

    test('the role is the one the site configures', async () => {
      config['ngdpbase.communication.postal-mail.role'] = 'executive';
      await cm.requestPostalMail(ADMIN, 'ann', DOC);
      expect(told.map((t) => t.role)).toEqual(['executive']);
    });

    test('a blank configured role means admin', async () => {
      config['ngdpbase.communication.postal-mail.role'] = '  ';
      await cm.requestPostalMail(ADMIN, 'ann', DOC);
      expect(told.map((t) => t.role)).toEqual(['admin']);
    });

    test('no postal address on file: no letter request; the role is told the person cannot be reached', async () => {
      expect(await cm.requestPostalMail(ADMIN, 'bob', DOC)).toBe('no-address');
      expect(told).toHaveLength(1);
      expect(told[0].message).toContain('Bob Ray');
      expect(told[0].message).toContain(DOC.link);
      expect(told[0].message).not.toMatch(/Springfield/);
    });

    test('nobody to tell is reported, never as a success', async () => {
      nobody = true;
      expect(await cm.requestPostalMail(ADMIN, 'ann', DOC)).toBe('nobody');
    });

    test('a person with no record is not posted to', async () => {
      expect(await cm.requestPostalMail(ADMIN, 'nobody', DOC)).toBe('no-address');
      expect(told).toHaveLength(0);
    });
  });

  describe('reportDeliveryGap', () => {
    test('a person who can be reached as they chose causes no notice', async () => {
      await cm.setDelivery(ADMIN, 'ann', ['email']);
      const r = await cm.reportDeliveryGap(ADMIN, 'ann', DOC);
      expect(r.methods).toEqual(['email']);
      expect(told).toHaveLength(0);
    });

    test('neither email nor postal address: the role is told, once', async () => {
      const r = await cm.reportDeliveryGap(ADMIN, 'bob', DOC);
      expect(r.methods).toEqual([]);
      expect(told).toHaveLength(1);
      expect(told[0]).toMatchObject({ role: 'admin', level: 'warning' });
      expect(told[0].message).toContain('Bob Ray');
      expect(told[0].message).toContain(DOC.link);
    });

    test('a saved method whose address went missing: the role is told even though the other method is used', async () => {
      await cm.setDelivery(ADMIN, 'ann', ['mail']);
      delete people.ann.address;
      const r = await cm.reportDeliveryGap(ADMIN, 'ann', DOC);
      expect(r.methods).toEqual(['email']);
      expect(told).toHaveLength(1);
      expect(told[0].message).toMatch(/postal/i);
      expect(told[0].message).toContain('Ann Lee');
    });

    test('a lost email address is reported as an email address, and postal mail is used', async () => {
      await cm.setDelivery(ADMIN, 'ann', ['email']);
      delete people.ann.email;
      const r = await cm.reportDeliveryGap(ADMIN, 'ann', DOC);
      expect(r.methods).toEqual(['mail']);
      expect(told).toHaveLength(1);
      expect(told[0].message).toMatch(/email address/i);
    });

    test('the notice carries no address it was not given: a person with only a home address is named, not their email', async () => {
      await cm.reportDeliveryGap(ADMIN, 'bob', DOC);
      expect(JSON.stringify(told)).not.toContain('@example.org');
    });

    test('uses the configured role', async () => {
      config['ngdpbase.communication.postal-mail.role'] = 'executive';
      await cm.reportDeliveryGap(ADMIN, 'bob', DOC);
      expect(told.map((t) => t.role)).toEqual(['executive']);
    });
  });
});
