/**
 * #1825: the file provider's entries about a person answer the same access
 * view as the database provider's: Normal drops the person's own actions and
 * refusals before the page is cut, All keeps every row about them, and a row
 * where the person was only the actor on someone else's data is in neither.
 */
vi.unmock('../FileAuditProvider');

import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import FileAuditProvider from '../FileAuditProvider';

let dir: string;

function makeProvider() {
  const config: Record<string, unknown> = {
    'ngdpbase.audit.provider.file.logdirectory': dir,
    'ngdpbase.audit.provider.file.auditfilename': 'audit.log',
    'ngdpbase.audit.provider.file.archivefilename': 'audit-archive.log',
    'ngdpbase.audit.provider.file.maxfilesize': '1MB',
    'ngdpbase.audit.provider.file.maxfiles': 5,
    'ngdpbase.audit.flushinterval': 100000
  };
  const engine = {
    getManager: (name: string) => (name === 'ConfigurationManager'
      ? { getProperty: (k: string, d: unknown) => (k in config ? config[k] : d), getResolvedDataPath: () => dir }
      : null)
  } as never;
  return new FileAuditProvider(engine);
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ngdp-audit-1825-'));
});

afterEach(async () => {
  // Scoped to this test's own temp dir, never a live data tree.
  await fs.remove(dir);
});

const log = (p: FileAuditProvider, extra: Record<string, unknown>) =>
  p.logAuditEvent({ eventType: 'page-read', action: 'page-read', result: 'success', severity: 'low', ...extra });
const names = (page: { results: Array<{ resource?: string }> }): string[] => page.results.map((r) => r.resource ?? '').sort();

describe('FileAuditProvider.searchEntriesAbout, the access view (#1825)', () => {
  test('Normal drops own actions and refusals (actor unset or the person), keeps share, proxy, admin and others\' refusals', async () => {
    const p = makeProvider();
    await p.initialize();
    const mine = { owner: 'jim' };
    await log(p, { user: 'jim', resource: 'self-direct', metadata: mine });
    await log(p, { user: 'jim', actor: 'jim', resource: 'self-named', metadata: mine });
    await log(p, { user: 'jim', eventType: 'authorization-deny', result: 'deny', resource: 'self-refused', metadata: mine });
    await log(p, { user: 'jim', actor: 'ann', resource: 'by-proxy', metadata: { ...mine, delegated: 'proxy' } });
    await log(p, { user: 'Anonymous', resource: 'by-share', metadata: { ...mine, delegated: 'share' } });
    await log(p, { user: 'admin', resource: 'by-admin', metadata: mine });
    await log(p, { user: 'ann', eventType: 'authorization-deny', result: 'deny', resource: 'refused-ann', metadata: mine });
    await p.flush();

    expect(names(await p.searchEntriesAbout('jim', { view: 'normal' }))).toEqual(['by-admin', 'by-proxy', 'by-share', 'refused-ann']);
    expect(names(await p.searchEntriesAbout('jim', { view: 'all' }))).toEqual(['by-admin', 'by-proxy', 'by-share', 'refused-ann', 'self-direct', 'self-named', 'self-refused']);
    await p.close();
  });

  test('the filter runs before the page is cut: total and hasMore count what Normal shows', async () => {
    const p = makeProvider();
    await p.initialize();
    for (let i = 0; i < 30; i++) {
      await log(p, { user: 'jim', resource: `own-${i}`, metadata: { owner: 'jim' } });
      if (i % 6 === 0) await log(p, { user: 'ann', resource: `other-${i}`, metadata: { owner: 'jim' } });
    }
    await p.flush();
    expect(await p.searchEntriesAbout('jim', { view: 'normal', limit: 2 })).toMatchObject({ total: 5, hasMore: true });
    const last = await p.searchEntriesAbout('jim', { view: 'normal', limit: 2, offset: 4 });
    expect(last).toMatchObject({ total: 5, hasMore: false });
    expect(last.results).toHaveLength(1);
    expect((await p.searchEntriesAbout('jim', { view: 'all' })).total).toBe(35);
    await p.close();
  });

  test('a person who was only the actor on someone else\'s data does not see that row, in either view', async () => {
    const p = makeProvider();
    await p.initialize();
    await log(p, { user: 'jim', actor: 'ann', resource: 'by-proxy', metadata: { owner: 'jim', delegated: 'proxy' } });
    await log(p, { user: 'ann', resource: 'ann-own', metadata: { owner: 'ann' } });
    await p.flush();
    for (const view of ['normal', 'all', undefined] as const) {
      const ann = await p.searchEntriesAbout('ann', view ? { view } : {});
      expect(names(ann)).not.toContain('by-proxy');
    }
    expect(names(await p.searchEntriesAbout('ann', { view: 'all' }))).toEqual(['ann-own']);
    // Her own rows are her own actions: Normal lists none of them for her.
    expect(names(await p.searchEntriesAbout('ann', { view: 'normal' }))).toEqual([]);
    await p.close();
  });
});

describe('FileAuditProvider.searchEntriesAbout, since (#3153)', () => {
  test('lists only rows made at or after `since`; none when `since` is unset is unchanged', async () => {
    const p = makeProvider();
    await p.initialize();
    await log(p, { user: 'jim', resource: 'old-account-row', metadata: { owner: 'jim' } });
    await p.flush();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const since = new Date().toISOString();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await log(p, { user: 'jim', resource: 'new-account-row', metadata: { owner: 'jim' } });
    await p.flush();
    expect(names(await p.searchEntriesAbout('jim', { since }))).toEqual(['new-account-row']);
    expect(await p.searchEntriesAbout('jim', { since })).toMatchObject({ total: 1, hasMore: false });
    expect(names(await p.searchEntriesAbout('jim'))).toEqual(['new-account-row', 'old-account-row']);
    await p.close();
  });
});
