/**
 * @vitest-environment jsdom
 *
 * #1494: App Health compliance select-all, preview dialog, and bulk Convert to NCM.
 * Runs the shipped `public/js/app-health-compliance.js` in a DOM with a
 * recording csrfFetch, and checks `views/header.ejs` loads the script.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import vm from 'vm';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const CODE = readFileSync(path.join(ROOT, 'public/js/app-health-compliance.js'), 'utf8');

interface FetchCall { url: string; method?: string; body?: unknown }

function setupDom(fetches: FetchCall[]) {
  document.body.innerHTML = `
    <div class="app-health-section app-health-compliance" data-app-health-compliance>
      <div class="app-health-compliance-toolbar">
        <label><input type="checkbox" data-compliance-select-all> Select all</label>
        <button type="button" data-compliance-convert disabled>Convert to NCM</button>
      </div>
      <ul>
        <li><label><input type="checkbox" data-compliance-page="PageA"> PageA</label></li>
        <li><label><input type="checkbox" data-compliance-page="PageB"> PageB</label></li>
      </ul>
      <dialog data-compliance-dialog>
        <div data-compliance-preview-body></div>
        <button type="button" data-compliance-cancel>Cancel</button>
        <button type="button" data-compliance-apply>Apply</button>
      </dialog>
    </div>`;
  delete (document as unknown as Record<string, unknown>).appHealthComplianceBound;
  const w = window as unknown as Record<string, unknown>;
  w.csrfFetch = async (url: string, init?: { method?: string; body?: string }) => {
    const body = init?.body ? JSON.parse(init.body) : undefined;
    fetches.push({ url, method: init?.method, body });
    if (url === '/admin/convert/bulk/preview') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          dryRun: true,
          results: (body.pages as string[]).map((page: string) => ({
            page,
            status: 'would-change',
            changed: true,
            fixes: [{ step: 'jspwiki-headings', summary: 'JSPWiki ! headings became # headings' }],
            warnings: []
          }))
        })
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        dryRun: false,
        results: (body.pages as string[]).map((page: string) => ({
          page,
          status: 'converted',
          changed: true,
          fixes: [],
          warnings: []
        }))
      })
    };
  };
  w.alert = () => {};
  vm.runInNewContext(CODE, { window, document });
}

describe('App Health compliance client UI (#1494)', () => {
  it('select-all toggles all rows, previews via POST /admin/convert/bulk/preview, and applies on confirm', async () => {
    const fetches: FetchCall[] = [];
    setupDom(fetches);

    const selectAll = document.querySelector('input[data-compliance-select-all]') as HTMLInputElement;
    const convertBtn = document.querySelector('button[data-compliance-convert]') as HTMLButtonElement;
    const dialog = document.querySelector('dialog[data-compliance-dialog]') as HTMLDialogElement;
    const applyBtn = document.querySelector('button[data-compliance-apply]') as HTMLButtonElement;

    expect(convertBtn.disabled).toBe(true);
    selectAll.checked = true;
    selectAll.dispatchEvent(new Event('change', { bubbles: true }));
    expect(convertBtn.disabled).toBe(false);

    convertBtn.click();
    await new Promise((r) => setTimeout(r, 10));

    expect(fetches).toHaveLength(1);
    expect(fetches[0].url).toBe('/admin/convert/bulk/preview');
    expect(fetches[0].body).toEqual({ pages: ['PageA', 'PageB'] });
    expect(dialog.hasAttribute('open')).toBe(true);
    expect(dialog.textContent).toContain('JSPWiki ! headings became # headings');

    applyBtn.click();
    await new Promise((r) => setTimeout(r, 10));

    expect(fetches).toHaveLength(2);
    expect(fetches[1].url).toBe('/admin/convert/bulk/execute');
    expect(fetches[1].body).toEqual({ pages: ['PageA', 'PageB'] });
    expect(dialog.hasAttribute('open')).toBe(false);
  });

  it('header.ejs loads /js/app-health-compliance.js with defer', () => {
    const header = readFileSync(path.join(ROOT, 'views/header.ejs'), 'utf8');
    expect(header).toContain('<script src="/js/app-health-compliance.js" defer></script>');
  });
});
