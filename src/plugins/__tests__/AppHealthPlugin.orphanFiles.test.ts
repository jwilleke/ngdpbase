/**
 * #3319: the App Health page lists orphan files beside orphan pages.
 *
 * The plugin asks AttachmentManager.orphanFilesFor for the files the viewer may
 * read that no page links, and shows them in their own "Orphan files" section so
 * a file is never mistaken for a page. Delete is a button only where the manager
 * said the viewer may delete; the plugin deletes nothing itself.
 */

import { describe, it, expect } from 'vitest';
import AppHealthPluginModule from '../../plugins/AppHealthPlugin';
import { asExecuted } from '../../test-support/plugins';
import { ANONYMOUS_SUBJECT } from '../../managers/UserManager';

const AppHealthPlugin = asExecuted(AppHealthPluginModule);

type OrphanFile = { id: string; name: string; url: string; canDelete: boolean };

const ID_A = 'a'.repeat(64);
const ID_B = 'b'.repeat(64);

function makeContext(files: OrphanFile[] | Error | null) {
  const asked: unknown[] = [];
  const pages = ['Alone', 'Linked'];
  return {
    asked,
    engine: {
      getManager: (name: string) => {
        if (name === 'PageManager') {
          return {
            getAllPages: async () => pages,
            getRecentChanges: async () => pages.map((title) => ({ title, lastModified: new Date().toISOString() }))
          };
        }
        if (name === 'AttachmentManager' && files !== null) {
          return {
            orphanFilesFor: async (who: unknown) => {
              asked.push(who);
              if (files instanceof Error) throw files;
              return files;
            }
          };
        }
        return null;
      }
    },
    pageName: 'App Health',
    userContext: ANONYMOUS_SUBJECT,
    linkGraph: { Linked: ['Alone'] }
  };
}

describe('AppHealthPlugin orphan files (#3319)', () => {
  it('lists orphan files in a section of their own, apart from orphan pages', async () => {
    const ctx = makeContext([{ id: ID_A, name: 'lonely.pdf', url: `/attachments/${ID_A}`, canDelete: true }]);
    const html = await AppHealthPlugin.execute!(ctx, {});
    expect(html).toContain('Orphan pages (1)');
    expect(html).toContain('Orphan files (1)');
    expect(html.indexOf('Orphan pages')).toBeLessThan(html.indexOf('Orphan files'));
    // The page link goes to a page, the file link to the file.
    expect(html).toContain('href="/view/Alone"');
    expect(html).toContain(`href="/attachments/${ID_A}"`);
    expect(html).toContain('>lonely.pdf</a>');
    // The file name is not inside the pages section.
    const pagesSection = html.slice(html.indexOf('Orphan pages'), html.indexOf('Orphan files'));
    expect(pagesSection).not.toContain('lonely.pdf');
  });

  it('asks the manager as the viewer', async () => {
    const ctx = makeContext([]);
    await AppHealthPlugin.execute!(ctx, {});
    expect(ctx.asked).toEqual([ANONYMOUS_SUBJECT]);
  });

  it('offers Delete only on a file the viewer may delete, as a native button without inline handlers', async () => {
    const ctx = makeContext([
      { id: ID_A, name: 'mine.pdf', url: `/attachments/${ID_A}`, canDelete: true },
      { id: ID_B, name: 'theirs.pdf', url: `/attachments/${ID_B}`, canDelete: false }
    ]);
    const html = await AppHealthPlugin.execute!(ctx, {});
    const buttons = html.match(/<button[^>]*>/g) ?? [];
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toContain('type="button"');
    expect(buttons[0]).toContain(`data-orphan-file-id="${ID_A}"`);
    expect(buttons[0]).toContain('data-orphan-file-name="mine.pdf"');
    expect(html).not.toMatch(/\son[a-z]+=/i);
    expect(html).not.toContain(ID_B + '"><');
  });

  it('escapes a file name that holds markup', async () => {
    const ctx = makeContext([{ id: ID_A, name: '<img src=x onerror=alert(1)>.pdf', url: `/attachments/${ID_A}`, canDelete: true }]);
    const html = await AppHealthPlugin.execute!(ctx, {});
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img');
  });

  it('says there are none when every file is linked', async () => {
    const html = await AppHealthPlugin.execute!(makeContext([]), {});
    expect(html).toContain('Orphan files (0)');
    expect(html).toContain('None.');
  });

  it('shows an error, not an empty list, when the file lookup fails', async () => {
    const html = await AppHealthPlugin.execute!(makeContext(new Error('provider down')), {});
    expect(html).toContain('Orphan files');
    expect(html).toContain('Could not list orphan files');
    expect(html).not.toContain('Orphan files (0)');
    // The page checks still show.
    expect(html).toContain('Orphan pages (1)');
  });

  it('leaves the files section out when there is no attachment manager', async () => {
    const html = await AppHealthPlugin.execute!(makeContext(null), {});
    expect(html).not.toContain('Orphan files');
    expect(html).toContain('Orphan pages (1)');
  });

  it('checks=orphans keeps the pages-only view, and checks=files shows only files', async () => {
    const files = [{ id: ID_A, name: 'lonely.pdf', url: `/attachments/${ID_A}`, canDelete: false }];
    const pagesOnly = await AppHealthPlugin.execute!(makeContext(files), { checks: 'orphans' });
    expect(pagesOnly).toContain('Orphan pages');
    expect(pagesOnly).not.toContain('Orphan files');
    const filesOnly = await AppHealthPlugin.execute!(makeContext(files), { checks: 'files' });
    expect(filesOnly).toContain('Orphan files (1)');
    expect(filesOnly).not.toContain('Orphan pages');
  });

  it('the one-line count includes files', async () => {
    const ctx = makeContext([{ id: ID_A, name: 'lonely.pdf', url: `/attachments/${ID_A}`, canDelete: false }]);
    const html = await AppHealthPlugin.execute!(ctx, { format: 'count' });
    expect(html).toContain('Orphan files: 1');
  });

  it('max caps the files list and says how many more', async () => {
    const files = [ID_A, ID_B, 'c'.repeat(64)].map((id, i) => ({ id, name: `f${i}.pdf`, url: `/attachments/${id}`, canDelete: false }));
    const html = await AppHealthPlugin.execute!(makeContext(files), { checks: 'files', max: '2' });
    expect(html).toContain('Orphan files (3)');
    expect(html).toContain('… and 1 more');
  });
});
