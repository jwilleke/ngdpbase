/**
 * @vitest-environment jsdom
 *
 * #3319: the Delete button on an orphan file asks the link-warning dialog
 * (#3318) first and sends the normal file delete only on Confirm. Runs the
 * shipped `public/js/orphan-files.js` in a DOM with a recording dialog and
 * fetch, and the real header view to prove the page loads the script.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import vm from 'vm';
import ejs from 'ejs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const CODE = readFileSync(path.join(ROOT, 'public/js/orphan-files.js'), 'utf8');
const ID = 'a'.repeat(64);

interface Fetch { url: string; method?: string }
let dialog: Array<Record<string, unknown>>;
let fetches: Fetch[];
let alerts: string[];

function install(opts: { confirm: boolean; status?: number }): void {
  document.body.innerHTML = `
    <ul class="app-health-list" data-orphan-files>
      <li id="row"><a href="/attachments/${ID}">report.pdf</a>
        <button type="button" class="btn orphan-file-delete" data-orphan-file-id="${ID}" data-orphan-file-name="report.pdf">Delete</button></li>
    </ul>`;
  dialog = []; fetches = []; alerts = [];
  const w = window as unknown as Record<string, unknown>;
  w.AssetDeleteDialog = { confirmDelete: async (o: Record<string, unknown>) => { dialog.push(o); return opts.confirm; } };
  w.csrfFetch = async (url: string, init?: { method?: string }) => {
    fetches.push({ url, method: init?.method });
    return { ok: (opts.status ?? 200) < 400, status: opts.status ?? 200 };
  };
  w.AssetDelete = { failureText: (s: number) => `failed ${s}` };
  w.alert = (m: string) => { alerts.push(m); };
  vm.runInNewContext(CODE, { window, document });
}

const click = async (): Promise<void> => {
  (document.querySelector('button[data-orphan-file-id]') as HTMLButtonElement).click();
  await new Promise((r) => setTimeout(r, 0));
};

describe('orphan file Delete button (#3319)', () => {
  beforeEach(() => { document.body.innerHTML = ''; });

  it('asks the link dialog about the file, then deletes it and removes the row on Confirm', async () => {
    install({ confirm: true });
    await click();
    expect(dialog).toHaveLength(1);
    expect(dialog[0]).toMatchObject({ type: 'file', id: ID, name: 'report.pdf' });
    expect(fetches).toEqual([{ url: `/attachments/${ID}`, method: 'DELETE' }]);
    expect(document.getElementById('row')).toBeNull();
  });

  it('deletes nothing and keeps the row when the dialog is cancelled', async () => {
    install({ confirm: false });
    await click();
    expect(dialog).toHaveLength(1);
    expect(fetches).toEqual([]);
    expect(document.getElementById('row')).not.toBeNull();
  });

  it('keeps the row and tells the person when the server refuses the delete', async () => {
    install({ confirm: true, status: 403 });
    await click();
    expect(fetches).toHaveLength(1);
    expect(alerts).toEqual(['failed 403']);
    expect(document.getElementById('row')).not.toBeNull();
  });

  it('ignores a click that is not on a Delete button', async () => {
    install({ confirm: true });
    (document.querySelector('a') as HTMLAnchorElement).dispatchEvent(new window.Event('click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 0));
    expect(dialog).toEqual([]);
    expect(fetches).toEqual([]);
  });
});

describe('the page loads the orphan files script (#3319)', () => {
  it('header.ejs renders a script tag for it', async () => {
    const html = await ejs.renderFile(path.join(ROOT, 'views/header.ejs'), {
      title: 'T', csrfToken: 'c', jsonForScript: (v: unknown) => JSON.stringify(v),
      pageUrl: (n: string) => `/view/${n}`, lockedUnless: () => '', cspNonce: '',
      currentUser: { username: 'root', displayName: 'Root', roles: ['admin'], isAuthenticated: true }, canViewAdmin: true
    });
    const doc = new window.DOMParser().parseFromString(html, 'text/html');
    const srcs = [...doc.querySelectorAll('script[src]')].map((s) => s.getAttribute('src'));
    expect(srcs).toContain('/js/orphan-files.js');
  });
});
