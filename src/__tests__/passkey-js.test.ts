/**
 * @vitest-environment jsdom
 *
 * #448 — `public/js/passkey.js` binds each button once, however many times the
 * page includes it. The step-down banner (header.ejs) and the profile both
 * load it; with two handlers, one click fetched two sign-in challenges, the
 * second replaced the first in the session, and the passkey's answer failed
 * with "Unexpected authentication response challenge" on jimstest.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import vm from 'vm';
import { JSDOM } from 'jsdom';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CODE = readFileSync(path.resolve(__dirname, '../../public/js/passkey.js'), 'utf8');
const CSRF_CODE = readFileSync(path.resolve(__dirname, '../../public/js/csrf.js'), 'utf8');

function page(markup: string, loads: number, userAgent?: string): { dom: JSDOM; fetched: string[] } {
  const dom = new JSDOM(`<!doctype html><body>${markup}</body>`, { runScripts: 'outside-only' });
  if (userAgent) Object.defineProperty(dom.window.navigator, 'userAgent', { value: userAgent, configurable: true });
  const fetched: string[] = [];
  const win = dom.window as unknown as Record<string, unknown>;
  win.PublicKeyCredential = function PublicKeyCredential() {};
  // Never resolves: the test counts requests, it does not complete a ceremony.
  win.fetch = (url: string) => {
    fetched.push(url);
    return new Promise(() => {});
  };
  const context = dom.getInternalVMContext();
  for (let i = 0; i < loads; i++) vm.runInContext(CODE, context);
  return { dom, fetched };
}

describe('passkey.js binds once (#448)', () => {
  it('one click on a sign-in button fetches one challenge, even when the script is loaded twice', () => {
    const { dom, fetched } = page('<button data-passkey-signin class="d-none">Sign in</button>', 2);
    (dom.window.document.querySelector('[data-passkey-signin]') as HTMLButtonElement).click();
    expect(fetched).toEqual(['/auth/passkey/authenticate/options']);
  });

  it('one click on the enrol button fetches one challenge, even when the script is loaded twice', () => {
    const { dom, fetched } = page('<button data-passkey-enrol class="d-none">Add</button>', 2);
    (dom.window.document.querySelector('[data-passkey-enrol]') as HTMLButtonElement).click();
    expect(fetched).toEqual(['/auth/passkey/register/options']);
  });

  it('still shows and binds every button on the page on the first load', () => {
    const { dom, fetched } = page(
      '<button id="a" data-passkey-signin class="d-none"></button><button id="b" data-passkey-signin class="d-none"></button>',
      1
    );
    const doc = dom.window.document;
    expect(doc.getElementById('a')!.classList.contains('d-none')).toBe(false);
    expect(doc.getElementById('b')!.classList.contains('d-none')).toBe(false);
    (doc.getElementById('b') as HTMLButtonElement).click();
    expect(fetched).toHaveLength(1);
  });
});

describe('the login page\'s passkey section (#1781)', () => {
  it('shows with its button where passkeys work, so its heading and "or" never show alone', () => {
    const doc = page('<section id="s" class="d-none" data-passkey-section><p>or</p><button data-passkey-signin class="d-none"></button></section>', 1).dom.window.document;
    expect(doc.getElementById('s')!.classList.contains('d-none')).toBe(false);
  });
});

const MAC_CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Safari/537.36';
const ANDROID_CHROME = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Mobile Safari/537.36';
const ENROL = '<input id="label"><div id="err" class="d-none"></div><button data-passkey-enrol data-label-input="label" data-error-target="err" class="d-none">Add</button>';

describe('passkey names (operator, 2026-10-04)', () => {
  it('pre-fills the name from the browser and device', () => {
    expect((page(ENROL, 1, MAC_CHROME).dom.window.document.getElementById('label') as HTMLInputElement).value).toBe('Chrome on Mac');
    expect((page(ENROL, 1, ANDROID_CHROME).dom.window.document.getElementById('label') as HTMLInputElement).value).toBe('Chrome on Android phone');
  });

  it('never overwrites a name already typed', () => {
    const doc = page(ENROL.replace('<input id="label">', '<input id="label" value="Work laptop">'), 1, MAC_CHROME).dom.window.document;
    expect((doc.getElementById('label') as HTMLInputElement).value).toBe('Work laptop');
  });

  it('refuses an empty name before asking the server for anything', () => {
    const { dom, fetched } = page(ENROL, 1, MAC_CHROME);
    const doc = dom.window.document;
    (doc.getElementById('label') as HTMLInputElement).value = '  ';
    (doc.querySelector('[data-passkey-enrol]') as HTMLButtonElement).click();
    expect(fetched).toEqual([]);
    expect(doc.getElementById('err')!.textContent).toMatch(/Give this passkey a name/);
  });
});


describe('passkey.js follows a step-up answer only to a path it accepts (#2445)', () => {
  /** The enrol button pressed, the server answering 403 with `reauth`; where the page ended up. */
  async function answeredWith(reauth: unknown, withCsrf = true): Promise<string> {
    const dom = new JSDOM('<!doctype html><body><button data-passkey-enrol class="d-none">Add</button></body>', { url: 'http://localhost/', runScripts: 'outside-only' });
    const win = dom.window as unknown as Record<string, unknown>;
    win.PublicKeyCredential = function PublicKeyCredential() {};
    win.fetch = async () => ({ ok: false, status: 403, json: async () => ({ error: 'A fresh sign-in is needed', reauth }) });
    const context = dom.getInternalVMContext();
    // jsdom does not navigate: where the page sends the browser is caught as `__went`.
    const caught = (code: string): string => code.replace(/window\.location\.href = /g, 'window.__went = ');
    if (withCsrf) vm.runInContext(caught(CSRF_CODE), context);
    vm.runInContext(caught(CODE), context);
    (dom.window.document.querySelector('[data-passkey-enrol]') as HTMLButtonElement).click();
    await new Promise(r => setTimeout(r, 20));
    return (win.__went as string | undefined) ?? 'stayed';
  }

  it('goes to the prompt for a path on this site', async () => {
    expect(await answeredWith('/auth/reauth?next=%2Fprofile')).toBe('/auth/reauth?next=%2Fprofile');
  });

  it.each(['//evil.example/x', '/\\evil.example/x', '/\t/x', '/x\ny', 'https://evil.example/', 5])('stays put for %j', async (reauth) => {
    expect(await answeredWith(reauth)).toBe('stayed');
  });

  it('stays put when the shared check is not on the page', async () => {
    expect(await answeredWith('/auth/reauth?next=%2Fprofile', false)).toBe('stayed');
  });
});

describe('a passkey prompt the browser refused says why, and tells the server (#2779)', () => {
  const PAGE_URL = 'https://jminim4.nerdsbythehour.com:3000/view/Welcome';
  const SIGNIN = '<div id="err" class="d-none"></div><button data-passkey-signin data-error-target="err" class="d-none">Sign in</button>';
  const REAUTH = '<div id="err" class="d-none"></div><button data-passkey-reauth data-error-target="err" class="d-none">Confirm</button>';

  /** The button pressed, the browser's prompt rejecting with `name`; what the page shows and what it posted. */
  async function refused(markup: string, name: string, rpId = 'jminim4.nerdsbythehour.com'): Promise<{ shown: string; posted: { url: string; body: unknown }[] }> {
    const dom = new JSDOM(`<!doctype html><head><meta name="csrf-token" content="t"></head><body>${markup}</body>`, { url: PAGE_URL, runScripts: 'outside-only' });
    const win = dom.window as unknown as Record<string, unknown>;
    win.PublicKeyCredential = function PublicKeyCredential() {};
    win.Headers = Headers;
    const posted: { url: string; body: unknown }[] = [];
    win.fetch = async (url: string, init?: { method?: string; body?: string }) => {
      if (init?.method === 'POST') {
        posted.push({ url, body: JSON.parse(init.body ?? 'null') });
        return { ok: true, status: 204, json: async () => null };
      }
      return { ok: true, status: 200, json: async () => ({ challenge: 'AAAA', rpId, allowCredentials: [] }) };
    };
    const DOMEx = dom.window.DOMException;
    Object.defineProperty(dom.window.navigator, 'credentials', {
      value: { get: async () => { throw new DOMEx('The operation either timed out or was not allowed.', name); } },
      configurable: true
    });
    const context = dom.getInternalVMContext();
    vm.runInContext(CSRF_CODE, context);
    vm.runInContext(CODE, context);
    (dom.window.document.querySelector('button') as HTMLButtonElement).click();
    await new Promise(r => setTimeout(r, 20));
    return { shown: dom.window.document.getElementById('err')!.textContent ?? '', posted };
  }

  it('sign-in, NotAllowedError: names the host and the error, keeps "cancelled", and points at the email link or password', async () => {
    const { shown } = await refused(SIGNIN, 'NotAllowedError');
    expect(shown).toContain('cancelled');
    expect(shown).toContain('jminim4.nerdsbythehour.com:3000');
    expect(shown).toContain('NotAllowedError');
    expect(shown).toMatch(/emailed link or your password/);
  });

  it('sign-in, SecurityError: names the host the site\'s passkeys are for when it differs from the page\'s', async () => {
    const { shown } = await refused(SIGNIN, 'SecurityError', 'wiki.example.com');
    expect(shown).toContain('SecurityError');
    expect(shown).toContain('jminim4.nerdsbythehour.com:3000');
    expect(shown).toContain('wiki.example.com');
    expect(shown).toMatch(/emailed link or your password/);
  });

  it.each(['InvalidStateError', 'AbortError', 'UnknownError'])('sign-in, %s: named, with the next step', async (name) => {
    const { shown } = await refused(SIGNIN, name);
    expect(shown).toContain(name);
    expect(shown).toContain('jminim4.nerdsbythehour.com:3000');
    expect(shown).toMatch(/emailed link or your password/);
  });

  it('step-up, NotAllowedError: named, still says cancelled, and points at the password', async () => {
    const { shown } = await refused(REAUTH, 'NotAllowedError');
    expect(shown).toContain('ancelled');
    expect(shown).toContain('NotAllowedError');
    expect(shown).toContain('jminim4.nerdsbythehour.com:3000');
    expect(shown).toMatch(/password/);
  });

  it.each([[SIGNIN], [REAUTH]])('posts the error name and the page host, and nothing else (%#)', async (markup) => {
    const { posted } = await refused(markup, 'NotAllowedError');
    expect(posted).toEqual([{ url: '/auth/passkey/client-error', body: { name: 'NotAllowedError', host: 'jminim4.nerdsbythehour.com:3000' } }]);
  });

  it('a failure from the server (not the browser\'s prompt) is shown as before and not reported', async () => {
    const dom = new JSDOM(`<!doctype html><body>${SIGNIN}</body>`, { url: PAGE_URL, runScripts: 'outside-only' });
    const win = dom.window as unknown as Record<string, unknown>;
    win.PublicKeyCredential = function PublicKeyCredential() {};
    const urls: string[] = [];
    win.fetch = async (url: string) => { urls.push(url); return { ok: false, status: 404, json: async () => ({ error: 'Passkeys are not available on this site' }) }; };
    vm.runInContext(CODE, dom.getInternalVMContext());
    (dom.window.document.querySelector('button') as HTMLButtonElement).click();
    await new Promise(r => setTimeout(r, 20));
    expect(dom.window.document.getElementById('err')!.textContent).toBe('Passkeys are not available on this site');
    expect(urls).toEqual(['/auth/passkey/authenticate/options']);
  });
});
