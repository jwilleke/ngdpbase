/**
 * #1825 slice 2: the `page-export` row of a single page names the vault owner,
 * so the owner's access view lists an export of their page by someone else.
 */
import ImportManager from '../ImportManager';
import { recordIsAbout } from '../../providers/BaseAuditProvider';
import type { ActorContext } from '../../context/ActorContext';

const ADMIN = { username: 'ada', roles: ['admin'], isAuthenticated: true } as unknown as ActorContext;
const outcome = (items: string[]) => ({ result: 'success' as const, count: 1, items, format: 'core.ncm-file', runId: 'r1' });

function build() {
  const events: Array<{ eventType: string; user: string; metadata: Record<string, unknown> }> = [];
  const managers: Record<string, unknown> = {
    AuditManager: { logAuditEvent: vi.fn(async (e: never) => { events.push(e); return 'id'; }), flushAuditQueue: vi.fn(async () => undefined) },
    IdentityManager: { identityIdOf: async (_c: unknown, name: string) => `urn:uuid:${name}` }
  };
  const im = new ImportManager({ getManager: (n: string) => managers[n] ?? null } as never);
  const source = (im as unknown as { pagesExportSource: () => { recordExport: (ref: string, ctx: ActorContext, o: unknown) => Promise<void> } }).pagesExportSource();
  return { source, events };
}

describe('single-page export names the vault owner (#1825)', () => {
  test('an admin exporting a page of ann\'s vault is listed in ann\'s access view', async () => {
    const { source, events } = build();
    await source.recordExport('vaults/ann/default/Diary', ADMIN, outcome(['vaults/ann/default/Diary']));
    expect(events[0]).toMatchObject({ eventType: 'page-export', user: 'ada', metadata: { owner: 'urn:uuid:ann', ownerUser: 'ann' } });
    expect(recordIsAbout(events[0] as never, 'ann', 'urn:uuid:ann')).toBe(true);
    expect(recordIsAbout(events[0] as never, 'bob', 'urn:uuid:bob')).toBe(false);
  });

  test('a public page names no owner', async () => {
    const { source, events } = build();
    await source.recordExport('Main', ADMIN, outcome(['Main']));
    expect(events[0].metadata.owner).toBeUndefined();
    expect(events[0].metadata.ownerUser).toBeUndefined();
  });
});
