/**
 * #3317: the delete door and the Delete button decide from the file itself.
 *
 * A real PageManager, PolicyEvaluator, PolicyDecisionPoint and
 * PolicyInformationPoint over the SHIPPED policies, with a real
 * AttachmentManager and FileManager on top. What these pin:
 *   - a file record is decided by its category, owner and author-lock, at the
 *     door as at the button; a refusal leaves the file where it is;
 *   - links to the file, from one, several or no asset and from a locked page,
 *     are not an input to the decision;
 *   - a legacy attachment (no category, no record) is treated as a file of the
 *     default category; its uploader, or the configured default owner when no
 *     owner is recorded, may delete it; a recorded owner is kept.
 */
vi.unmock('../PageManager');
vi.unmock('../../providers/VersioningFileProvider');
vi.unmock('../../providers/FileSystemProvider');
vi.unmock('../VersioningFileProvider');
vi.unmock('../FileSystemProvider');

import { readFileSync } from 'fs';
import path from 'path';
import AttachmentManager from '../AttachmentManager';
import { recordSite, type RecordSite } from '../../__tests__/__fixtures__/recordSite';
import { withFilesDoor } from '../../test-support/filesDoor';
import type { ActorContext } from '../../context/ActorContext';
import { markSubject } from '../../context/coreMint';

const shippedPolicies = (JSON.parse(readFileSync(path.join(process.cwd(), 'config', 'app-default-config.json'), 'utf8')) as Record<string, unknown>)['ngdpbase.access.policies'] as unknown[];

const person = (username: string, roles: string[]): ActorContext => (markSubject({ username, roles, isAuthenticated: true })) as never;
const ERIN = person('erin', ['editor', 'vault-owner']);
const ELI = person('eli', ['editor', 'vault-owner']);
const ADA = person('ada', ['admin', 'vault-owner']);
const RITA = person('rita', ['reader', 'vault-owner']);
const JWILLEKE = person('jwilleke', ['reader', 'vault-owner']);
const BYTES = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0xfe, 0x80]);

interface Door {
  m: AttachmentManager;
  destroyed: string[];
  legacy: Record<string, string>;
}

async function make(site: RecordSite): Promise<Door> {
  const destroyed: string[] = [];
  const legacy: Record<string, string> = {};
  const m = withFilesDoor(new AttachmentManager(site.engine as never));
  (m as unknown as { attachmentProvider: unknown }).attachmentProvider = {
    getAttachmentMetadata: (id: string) => Promise.resolve(id in legacy ? { identifier: id, filename: `${id}.pdf`, size: 10, uploadedBy: legacy[id] } : null),
    deleteAttachment: (id: string) => { destroyed.push(id); return Promise.resolve(true); },
    listFilesInStore: () => Promise.resolve([])
  };
  site.managers.AttachmentManager = m;
  // Authors and uploaders are plain usernames here, as on a site that has not converted its records.
  delete site.managers.IdentityManager;
  // The delete is recorded first (asset-delete is declared on-failure: refuse), so the door needs a sink that can.
  site.managers.AuditManager = { logAuditEvent: () => Promise.resolve('id'), flushAuditQueue: () => Promise.resolve() };
  return { m, destroyed, legacy };
}

describe('a file record is deleted by the rules of the file itself (#3317)', () => {
  let site: RecordSite;
  let door: Door;

  beforeEach(async () => {
    site = await recordSite(shippedPolicies);
    door = await make(site);
  });
  afterEach(async () => { await site.close(); });

  const save = (name: string, category: string, as: ActorContext, metadata: Record<string, unknown> = {}) =>
    site.pm.saveFileRecord({ name, bytes: BYTES, encodingFormat: 'application/pdf', metadata: { 'system-category': category, ...metadata } }, as);

  const refusedAtDoor = async (id: string, who: ActorContext) => {
    door.destroyed.length = 0;
    await expect(door.m.deleteAttachment(id, who)).rejects.toThrow(/Permission denied/);
    expect(door.destroyed).toEqual([]);
  };

  test('an editor is refused a file in a pushed category, at the button and at the door; an administrator is not', async () => {
    const file = await save('Manual.pdf', 'documentation', ADA);
    expect(await door.m.mayDeleteAttachment(ERIN, file.uuid)).toBe(false);
    await refusedAtDoor(file.uuid, ERIN);
    expect(await door.m.mayDeleteAttachment(ADA, file.uuid)).toBe(true);
    await expect(door.m.deleteAttachment(file.uuid, ADA)).resolves.toBe(false);
  });

  test("an editor is refused a file in another author's self-managed category; its author and an administrator are not", async () => {
    const file = await save('Clip.pdf', 'capture', ELI, { author: 'eli' });
    expect(await door.m.mayDeleteAttachment(ERIN, file.uuid)).toBe(false);
    await refusedAtDoor(file.uuid, ERIN);
    for (const who of [ELI, ADA]) {
      console.log('DBG', who.username, await door.m.mayDeleteAttachment(who, file.uuid));
      expect(await door.m.mayDeleteAttachment(who, file.uuid)).toBe(true);
      await expect(door.m.deleteAttachment(file.uuid, who)).resolves.toBe(false);
    }
  });

  test('an editor is allowed a file in the general category, and a reader is not', async () => {
    const file = await save('Menu.pdf', 'general', ELI);
    expect(await door.m.mayDeleteAttachment(ERIN, file.uuid)).toBe(true);
    await expect(door.m.deleteAttachment(file.uuid, ERIN)).resolves.toBe(false);
    expect(await door.m.mayDeleteAttachment(RITA, file.uuid)).toBe(false);
    await refusedAtDoor(file.uuid, RITA);
  });

  test('the door refuses what the button refuses, for every person and category', async () => {
    const files = [
      await save('A.pdf', 'general', ELI),
      await save('B.pdf', 'documentation', ADA),
      await save('C.pdf', 'capture', ELI, { author: 'eli' }),
      await save('D.pdf', 'capture', ERIN, { author: 'erin' })
    ];
    const differ: string[] = [];
    for (const file of files) {
      for (const who of [ERIN, ELI, ADA, RITA]) {
        const button = await door.m.mayDeleteAttachment(who, file.uuid);
        const refused = await door.m.deleteAttachment(file.uuid, who).then(() => false, () => true);
        if (button === refused) differ.push(`${file.name} by ${who.username}: button ${button}, door refused ${refused}`);
      }
    }
    expect(differ).toEqual([]);
  });

  test('links to a file do not change who may delete it: none, one, several, and from a locked page', async () => {
    // A page the author-lock keeps to its author, in a pushed category, that links the files below.
    await site.pm.savePage('Locked page', 'Only ada may change this.', { 'system-category': 'documentation', 'author-lock': true }, ADA);
    await site.pm.savePage('Home', 'Open to all.', { 'system-category': 'general' }, ADA);
    const answers: string[] = [];
    for (const mentions of [[], ['Home'], ['Home', 'Home', 'Locked page'], ['Locked page']]) {
      const general = await save(`G${answers.length}.pdf`, 'general', ELI, { mentions });
      const pushed = await save(`P${answers.length}.pdf`, 'documentation', ADA, { mentions });
      answers.push([
        await door.m.mayDeleteAttachment(ERIN, general.uuid),
        await door.m.mayDeleteAttachment(ERIN, pushed.uuid),
        await door.m.mayDeleteAttachment(ADA, pushed.uuid)
      ].join());
    }
    expect(answers).toEqual(Array(4).fill('true,false,true'));
  });
});

describe('a legacy attachment has no category: it is decided as a file of the default category (#3317)', () => {
  let site: RecordSite;
  let door: Door;

  const start = async (overrides: Record<string, unknown> = {}) => {
    site = await recordSite(shippedPolicies, { 'ngdpbase.files.storage': 'legacy', ...overrides });
    door = await make(site);
  };
  afterEach(async () => { await site.close(); });

  const allowed = async (id: string, who: ActorContext) => {
    expect(await door.m.mayDeleteAttachment(who, id)).toBe(true);
    door.destroyed.length = 0;
    await expect(door.m.deleteAttachment(id, who)).resolves.toBe(true);
    expect(door.destroyed).toContain(id);
  };
  const refused = async (id: string, who: ActorContext) => {
    expect(await door.m.mayDeleteAttachment(who, id)).toBe(false);
    door.destroyed.length = 0;
    await expect(door.m.deleteAttachment(id, who)).rejects.toThrow(/Permission denied/);
    expect(door.destroyed).toEqual([]);
  };

  test('an editor deletes it as on a general page, an administrator too, a reader does not', async () => {
    await start();
    door.legacy['att-1'] = 'bob';
    await allowed('att-1', ERIN);
    await allowed('att-1', ADA);
    await refused('att-1', RITA);
  });

  test('a file with no recorded owner belongs to the configured default owner, who may delete it', async () => {
    await start({ 'ngdpbase.files.migration.default-owner': 'jwilleke' });
    for (const [id, recorded] of [['att-u', 'Unknown'], ['att-e', ''], ['att-m', 'someone@example.com']] as const) {
      door.legacy[id] = recorded;
      await allowed(id, JWILLEKE);
      await refused(id, RITA);
    }
  });

  test('owner-map is applied before the default owner, as the migration dry run does', async () => {
    await start({ 'ngdpbase.files.migration.default-owner': 'jwilleke', 'ngdpbase.files.migration.owner-map': { Unknown: 'rita' } });
    door.legacy['att-1'] = 'Unknown';
    await allowed('att-1', RITA);
    await refused('att-1', JWILLEKE);
  });

  test('a file that already has an owner keeps it: the default owner is not given it', async () => {
    await start({ 'ngdpbase.files.migration.default-owner': 'jwilleke' });
    door.legacy['att-1'] = 'rita';
    await refused('att-1', JWILLEKE);
    await allowed('att-1', RITA);
  });

  test('with no default owner configured the shipped one applies, and an unowned file is refused to everyone else', async () => {
    await start();
    door.legacy['att-1'] = 'Unknown';
    await refused('att-1', JWILLEKE);
    await refused('att-1', RITA);
  });
});

describe('the delete door walks a file record as the button does (#3317)', () => {
  const ID = '11111111-1111-4111-8111-111111111111';

  const setup = (walk: boolean) => {
    const destroyed: string[] = [];
    const engine = {
      getManager: (name: string) => {
        if (name === 'PolicyDecisionPoint') {
          // The broad grant: asset-delete asked with no page is permitted.
          return { permits: () => Promise.resolve(true), holds: () => Promise.resolve(true), decide: () => Promise.resolve({ permit: true, applicable: true, reason: 'policy_allow', policyIds: ['p'] }) };
        }
        if (name === 'PageManager') return { hasFileRecord: () => Promise.resolve(true), mayActOnFileRecord: () => Promise.resolve(walk) };
        if (name === 'AuditManager') return { logAuditEvent: () => Promise.resolve('id'), flushAuditQueue: () => Promise.resolve() };
        return null;
      }
    } as never;
    const m = withFilesDoor(new AttachmentManager(engine));
    (m as unknown as { attachmentProvider: unknown }).attachmentProvider = {
      getAttachmentMetadata: () => Promise.resolve({ identifier: ID, filename: 'a.pdf', size: 1, uploadedBy: 'bob' }),
      deleteAttachment: (id: string) => { destroyed.push(id); return Promise.resolve(true); },
      listFilesInStore: () => Promise.resolve([])
    };
    return { m, destroyed };
  };

  test('a record the walk refuses is not deleted, whatever a bare asset-delete says', async () => {
    const { m, destroyed } = setup(false);
    expect(await m.mayDeleteAttachment(ERIN, ID)).toBe(false);
    await expect(m.deleteAttachment(ID, ERIN)).rejects.toThrow(/Permission denied/);
    expect(destroyed).toEqual([]);
  });

  test('a record the walk allows is not refused, and this door destroys nothing for it', async () => {
    const { m, destroyed } = setup(true);
    expect(await m.mayDeleteAttachment(ERIN, ID)).toBe(true);
    await expect(m.deleteAttachment(ID, ERIN)).resolves.toBe(false);
    expect(destroyed).toEqual([]);
  });
});
