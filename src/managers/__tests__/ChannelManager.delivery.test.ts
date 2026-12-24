/**
 * How a person wants a document delivered: email, postal mail or both (#1969).
 *
 * The choice is one `delivery` list on the person's identity record, read and
 * written through ChannelManager. IdentityManager here is a stand-in that
 * keeps records in memory and applies the door's rule: the person on their
 * own record, `admin` on anyone's (the real door is tested in
 * IdentityManager.contacts.test.ts).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ChannelManager from '../ChannelManager';

type Rec = Record<string, unknown> & { '@id': string; identifier: string };

const as = (username: string, roles: string[] = ['reader'], extra: Record<string, unknown> = {}): never =>
  ({ username, roles, isAuthenticated: true, ...extra }) as never;

const HOME = { '@type': 'PostalAddress', streetAddress: '1 Elm St', addressLocality: 'Springfield', postalCode: '01101' };
const MAILING = { '@type': 'PostalAddress', contactType: 'mailing', streetAddress: 'PO Box 9', addressLocality: 'Shelbyville', postalCode: '02202' };

describe('ChannelManager delivery choice (#1969)', () => {
  let dir: string;
  let people: Record<string, Rec>;
  let audited: Array<Record<string, unknown>>;
  let accountEmail: Record<string, string>;
  let verifiedRows: Record<string, Array<{ kind: string; subject: string }>>;
  let cm: ChannelManager;

  const build = async (): Promise<ChannelManager> => {
    const managers: Record<string, unknown> = {
      ConfigurationManager: { getProperty: (_k: string, d: unknown) => d, getResolvedDataPath: (k: string, d: string) => (k === 'ngdpbase.channels.storagedir' ? dir : d) },
      UserManager: { getUser: (u: string) => Promise.resolve({ username: u, createdAt: '2026-01-01T00:00:00.000Z', email: accountEmail[u] }) },
      // Sign-in by magic link is off on this site: accountEmailLink answers null for everyone (#1969 review).
      AuthManager: { channelAddress: () => null, accountEmailLink: () => Promise.resolve(null), listCredentials: (c: { username: string; roles: string[] }, u: string) => (c.username === 'system' || c.username === u ? Promise.resolve(verifiedRows[u] ?? []) : Promise.reject(new Error('refused: credential-manage'))) },
      IdentityManager: {
        getByIdentifier: (ctx: { username: string; roles: string[] }, identifier: string) => {
          if (ctx.username !== identifier && !ctx.roles.includes('admin')) return Promise.reject(new Error('refused: identity-read'));
          return Promise.resolve(people[identifier] ?? null);
        },
        update: (ctx: { username: string; roles: string[] }, id: string, patch: Record<string, unknown>) => {
          const rec = Object.values(people).find((p) => p['@id'] === id);
          if (!rec) return Promise.resolve(null);
          if (ctx.username !== rec.identifier && !ctx.roles.includes('admin')) return Promise.reject(new Error('refused: identity-manage'));
          Object.assign(rec, patch);
          return Promise.resolve(rec);
        }
      },
      AuditManager: { logAuditEvent: (e: Record<string, unknown>) => { audited.push(e); return Promise.resolve('evt'); }, flushAuditQueue: () => Promise.resolve() }
    };
    const manager = new ChannelManager({ getManager: (n: string) => managers[n] ?? null });
    await manager.initialize();
    return manager;
  };

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'channels-1969-'));
    audited = [];
    accountEmail = {};
    verifiedRows = {};
    people = {
      ann: { '@id': 'urn:uuid:ann', identifier: 'ann', email: 'ann@example.org', address: HOME },
      bob: { '@id': 'urn:uuid:bob', identifier: 'bob' },
      cy: { '@id': 'urn:uuid:cy', identifier: 'cy', contactPoint: [{ '@type': 'ContactPoint', contactType: 'mobile', telephone: '+15555550100' }, MAILING] },
      'person:abc': { '@id': 'urn:uuid:abc', identifier: 'person:abc', email: 'con@example.org' }
    };
    cm = await build();
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  describe('setDelivery and getDelivery', () => {
    test('nothing is chosen until the person chooses', async () => {
      expect(await cm.getDelivery(as('ann'), 'ann')).toEqual([]);
    });

    test('email and postal mail are saved on the identity record, in one place', async () => {
      await cm.setDelivery(as('ann'), 'ann', ['mail', 'email']);
      expect(people.ann.delivery).toEqual(['email', 'mail']);
      expect(await cm.getDelivery(as('ann'), 'ann')).toEqual(['email', 'mail']);
      expect(fs.readdirSync(dir)).not.toContain('ann.json');
    });

    test('email is refused when no email address is on file, and nothing is saved', async () => {
      await expect(cm.setDelivery(as('bob'), 'bob', ['email'])).rejects.toThrow(/email address/i);
      expect(people.bob.delivery).toBeUndefined();
      expect(audited.some((e) => e.eventType === 'channel-refuse')).toBe(true);
    });

    test('an email on the account counts as on file, even when magic-link sign-in is off', async () => {
      accountEmail.bob = 'bob@example.org';
      await cm.setDelivery(as('bob'), 'bob', ['email']);
      expect(people.bob.delivery).toEqual(['email']);
    });

    test('an account email with stray spaces is trimmed, and a blank one is no email', async () => {
      accountEmail.bob = '  bob@example.org ';
      expect((await cm.resolveDelivery(as('bob'), 'bob')).email).toBe('bob@example.org');
      accountEmail.bob = '   ';
      expect((await cm.resolveDelivery(as('bob'), 'bob')).email).toBeNull();
    });

    test('a verified email row counts for an administrator who may read the person but not their credentials', async () => {
      verifiedRows.bob = [{ kind: 'email', subject: 'bob@verified.example' }];
      expect((await cm.resolveDelivery(as('root', ['admin']), 'bob')).email).toBe('bob@verified.example');
    });

    test('a record deleted while it is saved is refused, not reported as saved', async () => {
      const gone = people.ann;
      const update = (cm as unknown as { identities(): { update: (...a: unknown[]) => Promise<unknown> } }).identities();
      vi.spyOn(update, 'update').mockResolvedValue(null);
      await expect(cm.setDelivery(as('ann'), 'ann', ['email'])).rejects.toThrow(/no such person/i);
      expect(gone.delivery).toBeUndefined();
      expect(audited.some((e) => e.eventType === 'channel-refuse')).toBe(true);
      expect(audited.some((e) => e.eventType === 'channel-preference')).toBe(false);
    });

    test('postal mail is refused when neither the home nor the mailing address is on file', async () => {
      await expect(cm.setDelivery(as('bob'), 'bob', ['mail'])).rejects.toThrow(/postal address/i);
      expect(people.bob.delivery).toBeUndefined();
    });

    test('postal mail is accepted with the home address alone', async () => {
      await cm.setDelivery(as('ann'), 'ann', ['mail']);
      expect(people.ann.delivery).toEqual(['mail']);
    });

    test('postal mail is accepted with the mailing address in contactPoint alone', async () => {
      await cm.setDelivery(as('cy'), 'cy', ['mail']);
      expect(people.cy.delivery).toEqual(['mail']);
    });

    test('a postal address with no street is not an address', async () => {
      people.bob.address = { '@type': 'PostalAddress', addressLocality: 'Springfield' };
      await expect(cm.setDelivery(as('bob'), 'bob', ['mail'])).rejects.toThrow(/postal address/i);
    });

    test('text is not a delivery method here, nor is anything else', async () => {
      await expect(cm.setDelivery(as('ann'), 'ann', ['text'] as never)).rejects.toThrow();
      await expect(cm.setDelivery(as('ann'), 'ann', ['fax'] as never)).rejects.toThrow();
      expect(people.ann.delivery).toBeUndefined();
    });

    test('an empty list clears the choice', async () => {
      await cm.setDelivery(as('ann'), 'ann', ['email']);
      await cm.setDelivery(as('ann'), 'ann', []);
      expect(await cm.getDelivery(as('ann'), 'ann')).toEqual([]);
    });

    test('an admin sets another person\'s choice, and it is audited as theirs', async () => {
      await cm.setDelivery(as('root', ['admin']), 'ann', ['mail']);
      expect(people.ann.delivery).toEqual(['mail']);
      expect(audited.some((e) => e.eventType === 'channel-preference')).toBe(true);
    });

    test('another person who is not an admin is refused', async () => {
      await expect(cm.setDelivery(as('bob'), 'ann', ['mail'])).rejects.toThrow();
      expect(people.ann.delivery).toBeUndefined();
      expect(audited.some((e) => e.eventType === 'channel-refuse')).toBe(true);
    });

    test('a token, a share link or a proxy never sets a choice', async () => {
      for (const via of [{ viaToken: true }, { viaShare: true }, { viaProxy: { owner: 'ann', proxy: 'bob' } }]) {
        await expect(cm.setDelivery(as('ann', ['reader'], via), 'ann', ['email'])).rejects.toThrow();
      }
      expect(people.ann.delivery).toBeUndefined();
    });

    test('a person with no account carries the choice, set by an admin', async () => {
      await cm.setDelivery(as('root', ['admin']), 'person:abc', ['email']);
      expect(people['person:abc'].delivery).toEqual(['email']);
    });

    test('a person nobody has a record for is refused', async () => {
      await expect(cm.setDelivery(as('root', ['admin']), 'nobody', ['email'])).rejects.toThrow();
    });
  });

  describe('resolveDelivery', () => {
    test('with nothing chosen, email when there is an address on file', async () => {
      expect(await cm.resolveDelivery(as('ann'), 'ann')).toMatchObject({ methods: ['email'], source: 'default', email: 'ann@example.org' });
    });

    test('with nothing chosen and no email, postal mail, at the address to use', async () => {
      const r = await cm.resolveDelivery(as('cy'), 'cy');
      expect(r).toMatchObject({ methods: ['mail'], source: 'default', email: null });
      expect(r.postalAddress).toMatchObject({ streetAddress: 'PO Box 9' });
    });

    test('the mailing address is the one to post to when both are on file', async () => {
      people.ann.contactPoint = [MAILING];
      const r = await cm.resolveDelivery(as('ann'), 'ann');
      expect(r.postalAddress).toMatchObject({ streetAddress: 'PO Box 9' });
    });

    test('with neither email nor postal address, nothing to deliver to', async () => {
      expect(await cm.resolveDelivery(as('bob'), 'bob')).toMatchObject({ methods: [], source: 'none', missing: [] });
    });

    test('the chosen methods are used when their addresses are there', async () => {
      await cm.setDelivery(as('ann'), 'ann', ['mail']);
      expect(await cm.resolveDelivery(as('ann'), 'ann')).toMatchObject({ methods: ['mail'], source: 'chosen', missing: [] });
    });

    test('a chosen method whose address went missing is reported, and the other method is used', async () => {
      await cm.setDelivery(as('ann'), 'ann', ['mail']);
      delete people.ann.address;
      expect(await cm.resolveDelivery(as('ann'), 'ann')).toMatchObject({ methods: ['email'], source: 'fallback', missing: ['mail'] });
    });

    test('of two chosen methods, the one that still has an address is used and the lost one is reported', async () => {
      await cm.setDelivery(as('ann'), 'ann', ['email', 'mail']);
      delete people.ann.address;
      expect(await cm.resolveDelivery(as('ann'), 'ann')).toMatchObject({ methods: ['email'], source: 'chosen', missing: ['mail'] });
    });

    test('a chosen method that went missing with no other address leaves nothing, and says what was lost', async () => {
      await cm.setDelivery(as('ann'), 'ann', ['mail']);
      delete people.ann.address;
      delete people.ann.email;
      expect(await cm.resolveDelivery(as('ann'), 'ann')).toMatchObject({ methods: [], source: 'none', missing: ['mail'] });
    });
  });

  describe('the section on /profile', () => {
    test('carries the choice and where each method goes', async () => {
      await cm.setDelivery(as('ann'), 'ann', ['mail']);
      const { delivery } = await cm.sectionFor(as('ann'));
      expect(delivery).toEqual({ chosen: ['mail'], email: 'ann@example.org', postalAddress: expect.stringContaining('1 Elm St') });
    });

    test('a person with no address has none to show', async () => {
      expect((await cm.sectionFor(as('bob'))).delivery).toEqual({ chosen: [], email: null, postalAddress: null });
    });

    test('is null when the record cannot be read, and the rest of the section still loads', async () => {
      const section = await cm.sectionFor(as('nobody'));
      expect(section.delivery).toBeNull();
      expect(section.inApp).toBe(true);
    });
  });

  describe('deliveryFor, for an administrator\'s view of another person', () => {
    test('shows that person\'s choice and addresses to an administrator', async () => {
      await cm.setDelivery(as('ann'), 'ann', ['email']);
      expect(await cm.deliveryFor(as('root', ['admin']), 'ann')).toEqual({ chosen: ['email'], email: 'ann@example.org', postalAddress: expect.stringContaining('1 Elm St') });
    });

    test('is null for someone the door refuses', async () => {
      expect(await cm.deliveryFor(as('bob'), 'ann')).toBeNull();
    });
  });
});
