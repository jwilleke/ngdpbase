/**
 * #3169: views/install.ejs shows each setup decision from INSTALL_DECISIONS
 * with its trade-off, shipped default and a skip. The kind of site only
 * pre-selects values in the browser; the server resolves what is posted.
 */
import ejs from 'ejs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { describeDecisions, SITE_KINDS } from '../../services/InstallService.js';

const VIEW = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../../views/install.ejs');

const CATEGORIES = {
  general: { storageLocation: { privatestore: 'pages/vaults/{user}/default/' } },
  system: { storageLocation: { defaultstore: 'pages/' } },
  journal: { storageLocation: { privatestore: 'journal/vaults/{user}/' } }
};

async function page(extra: Record<string, unknown> = {}, runScripts = false): Promise<JSDOM> {
  const html = await ejs.renderFile(VIEW, {
    formData: {},
    sessionSecret: 'secret',
    messages: { info: 'Set up' },
    partialInstallation: { isPartial: false, steps: {} },
    csrfToken: 'token',
    decisions: describeDecisions(CATEGORIES),
    siteKinds: SITE_KINDS,
    backupKeySet: false,
    cspNonce: 'n',
    ...extra
  });
  return new JSDOM(html, runScripts ? { runScripts: 'dangerously' } : {});
}

function posted(dom: JSDOM): Record<string, string> {
  const form = dom.window.document.getElementById('installForm') as HTMLFormElement;
  const out: Record<string, string> = {};
  for (const [key, value] of new dom.window.FormData(form).entries()) out[key] = String(value);
  return out;
}

describe('install form decision steps (#3169)', () => {
  test('each decision has its title, trade-off and shipped default on the page', async () => {
    const text = (await page()).window.document.body.textContent ?? '';
    for (const step of describeDecisions(CATEGORIES)) {
      expect(text).toContain(step.title);
      expect(text).toContain(step.summary);
      expect(text).toContain(step.defaultLabel);
    }
  });

  test('one input per decision, one per private-store category for encryption', async () => {
    const doc = (await page()).window.document;
    for (const id of ['passwordMinLength', 'selfRegistration', 'adminSecondFactor']) {
      expect(doc.querySelectorAll(`[name="decision[${id}]"]`)).toHaveLength(1);
    }
    expect(doc.querySelectorAll('[name^="decision[encrypt]"]')).toHaveLength(2);
    expect(doc.querySelector('[name="decision[encrypt][general]"]')).not.toBeNull();
    expect(doc.querySelector('[name="decision[encrypt][journal]"]')).not.toBeNull();
    expect(doc.querySelector('[name="decision[encrypt][system]"]')).toBeNull();
  });

  test('every decision starts on skip, so an untouched form posts no answer', async () => {
    const dom = await page();
    const answers = Object.entries(posted(dom)).filter(([key]) => key.startsWith('decision['));
    expect(answers.length).toBe(5);
    expect(answers.filter(([, value]) => value !== '')).toEqual([]);
  });

  test('every field after the administrator row is inside the form, so it is posted', async () => {
    const names = Object.keys(posted(await page()));
    expect(names).toEqual(expect.arrayContaining(['orgName', 'orgDescription', 'sessionSecret', 'decision[passwordMinLength]']));
  });

  test('a decision title and summary are escaped, never markup', async () => {
    const steps = describeDecisions(CATEGORIES).map((s, i) => i === 0
      ? { ...s, title: '<img src=x onerror=alert(1)>', summary: '<script>alert(2)</script>' }
      : s);
    const doc = (await page({ decisions: steps })).window.document;
    expect(doc.querySelector('img[src="x"]')).toBeNull();
    expect(doc.body.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(doc.body.textContent).toContain('<script>alert(2)</script>');
  });

  test('the kind of site is not a decision field, and base URL and HTTPS is text only', async () => {
    const dom = await page();
    const doc = dom.window.document;
    const kind = doc.getElementById('siteKind');
    expect(kind).not.toBeNull();
    expect(kind?.getAttribute('name') ?? '').not.toMatch(/^decision/);
    expect(doc.body.textContent).toContain('HTTPS');
    expect(doc.querySelector('[name="decision[baseURL]"]')).toBeNull();
  });

  test('backup encryption is reported, not asked: no input, and the key itself never appears', async () => {
    const unset = (await page({ backupKeySet: false })).window.document;
    expect(unset.body.textContent).toContain('NGDPBASE_BACKUP_KEY is not set');
    expect(unset.querySelector('[name*="backup" i]')).toBeNull();
    const set = (await page({ backupKeySet: true })).window.document;
    expect(set.body.textContent).toContain('NGDPBASE_BACKUP_KEY is set');
    expect(set.querySelector('[name*="backup" i]')).toBeNull();
  });

  test('choosing a kind of site pre-selects the other steps in the browser, and a skip stays a skip', async () => {
    const dom = await page({}, true);
    const doc = dom.window.document;
    const kind = doc.getElementById('siteKind') as HTMLSelectElement;
    kind.value = 'personal';
    kind.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    const answers = posted(dom);
    const steps = describeDecisions(CATEGORIES);
    const minLength = steps.find((s) => s.id === 'passwordMinLength')?.suggested.personal;
    expect(minLength).toBeDefined();
    expect(answers['decision[passwordMinLength]']).toBe(minLength);
    // Choosing no kind puts every answer back to skip.
    kind.value = '';
    kind.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    const back = Object.entries(posted(dom)).filter(([key]) => key.startsWith('decision['));
    expect(back.filter(([, value]) => value !== '')).toEqual([]);
  });
});
