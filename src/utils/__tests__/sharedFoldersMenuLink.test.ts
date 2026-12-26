/**
 * Whether the menu offers the link to /shared (#3075, approach approved by
 * @guswillecke on #3075): the site uses shared folders
 * (`ngdpbase.shared-folders.enabled`, asked first), the reader is signed in,
 * and the reader may open at least one folder. A failure to answer hides the
 * link and never breaks the page it decorates.
 */
import { showSharedFoldersLink } from '../sharedFoldersMenuLink';

const ann = { username: 'ann', roles: ['reader'], isAuthenticated: true } as never;
const anonymous = { username: 'Anonymous', roles: ['anonymous'], isAuthenticated: false } as never;

const engineWith = (opts: { enabled?: unknown; readable?: string[] | Error; noManager?: boolean }) => {
  const foldersReadableBy = vi.fn(async () => {
    if (opts.readable instanceof Error) throw opts.readable;
    return opts.readable ?? [];
  });
  const engine = {
    getManager: (n: string) => {
      if (n === 'ConfigurationManager') return { getProperty: (k: string, d: unknown) => (k === 'ngdpbase.shared-folders.enabled' && 'enabled' in opts ? opts.enabled : d) };
      if (n === 'SharedFolderManager') return opts.noManager ? null : { foldersReadableBy };
      return null;
    }
  };
  return { engine, foldersReadableBy };
};

describe('showSharedFoldersLink (#3075)', () => {
  test('shown when the site uses shared folders and the reader may open one', async () => {
    const { engine } = engineWith({ readable: ['default'] });
    expect(await showSharedFoldersLink(engine, ann)).toBe(true);
  });

  test('hidden when the reader may open none', async () => {
    const { engine } = engineWith({ readable: [] });
    expect(await showSharedFoldersLink(engine, ann)).toBe(false);
  });

  test('hidden when the setting is off, even though folders stay on disk, and the folders are not asked about', async () => {
    const { engine, foldersReadableBy } = engineWith({ enabled: false, readable: ['default'] });
    expect(await showSharedFoldersLink(engine, ann)).toBe(false);
    expect(foldersReadableBy).not.toHaveBeenCalled();
  });

  test('hidden when the setting is the text "false"', async () => {
    const { engine } = engineWith({ enabled: 'false', readable: ['default'] });
    expect(await showSharedFoldersLink(engine, ann)).toBe(false);
  });

  test('hidden for a visitor who is not signed in, and for no reader at all', async () => {
    const { engine } = engineWith({ readable: ['default'] });
    expect(await showSharedFoldersLink(engine, anonymous)).toBe(false);
    expect(await showSharedFoldersLink(engine, null)).toBe(false);
  });

  test('hidden when there is no shared folders manager', async () => {
    const { engine } = engineWith({ noManager: true });
    expect(await showSharedFoldersLink(engine, ann)).toBe(false);
  });

  test('hidden, not thrown, when asking which folders the reader may open fails', async () => {
    const { engine } = engineWith({ readable: new Error('keys.json unreadable') });
    expect(await showSharedFoldersLink(engine, ann)).toBe(false);
  });
});
