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
  const PAGE_URL = 'https://wiki.example.com:3000/view/Welcome';
  const SIGNIN = '<div id="err" class="d-none"></div><button data-passkey-signin data-error-target="err" class="d-none">Sign in</button>';
  const REAUTH = '<div id="err" class="d-none"></div><button data-passkey-reauth data-error-target="err" class="d-none">Confirm</button>';

  /** The button pressed, the browser's prompt rejecting with `name`; what the page shows and what it posted. */
  async function refused(markup: string, name: string, rpId = 'wiki.example.com'): Promise<{ shown: string; posted: { url: string; body: unknown }[] }> {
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
    expect(shown).toContain('wiki.example.com:3000');
    expect(shown).toContain('NotAllowedError');
    expect(shown).toMatch(/emailed link or your password/);
  });

  it('sign-in, SecurityError: names the host the site\'s passkeys are for when it differs from the page\'s', async () => {
    const { shown } = await refused(SIGNIN, 'SecurityError', 'wiki.example.com');
    expect(shown).toContain('SecurityError');
    expect(shown).toContain('wiki.example.com:3000');
    expect(shown).toContain('wiki.example.com');
    expect(shown).toMatch(/emailed link or your password/);
  });

  it.each(['InvalidStateError', 'AbortError', 'UnknownError'])('sign-in, %s: named, with the next step', async (name) => {
    const { shown } = await refused(SIGNIN, name);
    expect(shown).toContain(name);
    expect(shown).toContain('wiki.example.com:3000');
    expect(shown).toMatch(/emailed link or your password/);
  });

  it('step-up, NotAllowedError: named, still says cancelled, and points at the password', async () => {
    const { shown } = await refused(REAUTH, 'NotAllowedError');
    expect(shown).toContain('ancelled');
    expect(shown).toContain('NotAllowedError');
    expect(shown).toContain('wiki.example.com:3000');
    expect(shown).toMatch(/password/);
  });

  it.each([[SIGNIN], [REAUTH]])('posts the error name and the page host, and nothing else (%#)', async (markup) => {
    const { posted } = await refused(markup, 'NotAllowedError');
    expect(posted).toEqual([{ url: '/auth/passkey/client-error', body: { name: 'NotAllowedError', host: 'wiki.example.com:3000' } }]);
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

describe('enrolling a passkey with the vault unlocked sends its PRF output for a vault copy (#1700)', () => {
  const SALT = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1));
  const CRED = Buffer.from('credential-id-bytes');
  const ENROL = '<div id="err" class="d-none"></div><input id="label" value="Phone"><button data-passkey-enrol data-label-input="label" data-error-target="err" class="d-none">Add</button>';

  /** The enrol button pressed with `atCreate` as the create() extension results; what was posted, asked and where the page went. */
  async function enrol(opts: { atCreate: Record<string, unknown>; atGet?: Record<string, unknown>; askPrf?: boolean; verifyState?: string; prfAnswer?: { ok: boolean; status: number; body?: unknown } }) {
    const dom = new JSDOM(`<!doctype html><head><meta name="csrf-token" content="t"></head><body>${ENROL}</body>`, { url: 'https://wiki.example.com/profile', runScripts: 'outside-only' });
    const win = dom.window as unknown as Record<string, unknown>;
    win.PublicKeyCredential = function PublicKeyCredential() {};
    win.Headers = Headers;
    const posted: { url: string; raw: string }[] = [];
    win.fetch = async (url: string, init?: { method?: string; body?: string }) => {
      if (init?.method === 'POST') {
        posted.push({ url, raw: init.body ?? '' });
        if (url === '/auth/passkey/register/prf' && opts.prfAnswer) return { ok: opts.prfAnswer.ok, status: opts.prfAnswer.status, json: async () => opts.prfAnswer.body ?? { error: 'locked' } };
        return { ok: true, status: 200, json: async () => ({ ok: true, id: 'row-1', ...(opts.verifyState ? { state: opts.verifyState } : {}) }) };
      }
      const options: Record<string, unknown> = { challenge: 'AAAA', user: { id: 'AAAA', name: 'jim' }, rp: { id: 'wiki.example.com', name: 'Wiki' }, excludeCredentials: [] };
      if (opts.askPrf !== false) options.extensions = { prf: { eval: { first: SALT.toString('base64url') } } };
      return { ok: true, status: 200, json: async () => options };
    };
    const created: unknown[] = [];
    const asked: Record<string, unknown>[] = [];
    const cred = (ext: Record<string, unknown>) => ({
      id: CRED.toString('base64url'), rawId: new Uint8Array(CRED).buffer, type: 'public-key',
      response: { clientDataJSON: new Uint8Array([1]).buffer, attestationObject: new Uint8Array([2]).buffer, authenticatorData: new Uint8Array([3]).buffer, signature: new Uint8Array([4]).buffer, getTransports: () => ['internal'] },
      getClientExtensionResults: () => ext
    });
    Object.defineProperty(dom.window.navigator, 'credentials', {
      value: {
        create: async (o: unknown) => { created.push(o); return cred(opts.atCreate); },
        get: async (o: { publicKey: Record<string, unknown> }) => { asked.push(o.publicKey); return cred(opts.atGet ?? {}); }
      },
      configurable: true
    });
    const caught = (code: string): string => code.replace(/window\.location\.href = /g, 'window.__went = ');
    const context = dom.getInternalVMContext();
    vm.runInContext(CSRF_CODE, context);
    vm.runInContext(caught(CODE), context);
    (dom.window.document.querySelector('[data-passkey-enrol]') as HTMLButtonElement).click();
    await new Promise(r => setTimeout(r, 30));
    return { posted, created, asked, went: win.__went as string | undefined, shown: dom.window.document.getElementById('err')!.textContent ?? '' };
  }

  const addedState = (went: string | undefined) => new URLSearchParams((went ?? '').split('?')[1] ?? '').get('passkeyAdded');
  const prfPost = (posted: { url: string; raw: string }[]) => posted.filter(p => p.url === '/auth/passkey/register/prf').map(p => JSON.parse(p.raw) as Record<string, unknown>);

  it('PRF at create: posts the output with the credential id, keeps it off the verify post, zeroes it, and goes on with the server\'s state', async () => {
    const out = Buffer.from(Array.from({ length: 32 }, (_, i) => 200 - i));
    const first = new Uint8Array(out).buffer;
    const { posted, created, asked, went } = await enrol({ atCreate: { prf: { enabled: true, results: { first } } }, prfAnswer: { ok: true, status: 200, body: { ok: true, state: 'stored' } } });
    const ext = (created[0] as { publicKey: { extensions: { prf: { eval: { first: ArrayBuffer } } } } }).publicKey.extensions;
    expect(Buffer.from(ext.prf.eval.first)).toEqual(SALT);
    expect(prfPost(posted)).toEqual([{ credentialId: CRED.toString('base64url'), prfOutput: out.toString('base64url'), prfEnabled: true }]);
    const verify = posted.find(p => p.url === '/auth/passkey/register/verify').raw;
    for (const enc of ['base64', 'base64url', 'hex'] as const) expect(verify).not.toContain(out.toString(enc));
    expect(JSON.parse(verify).response.clientExtensionResults.prf).toEqual({ enabled: true });
    expect(new Uint8Array(first).every(b => b === 0)).toBe(true);
    expect(asked).toHaveLength(0);
    expect(addedState(went)).toBe('stored');
  });

  it('PRF enabled but no output at create: asks once more with get(), this passkey and the salt, and posts that output', async () => {
    const out = Buffer.from(Array.from({ length: 32 }, (_, i) => i * 3));
    const { posted, asked, went } = await enrol({ atCreate: { prf: { enabled: true } }, atGet: { prf: { results: { first: new Uint8Array(out).buffer } } }, prfAnswer: { ok: true, status: 200, body: { ok: true, state: 'stored' } } });
    expect(asked).toHaveLength(1);
    expect(asked[0].rpId).toBe('wiki.example.com');
    expect(asked[0].userVerification).toBe('required');
    expect((asked[0].allowCredentials as { id: ArrayBuffer }[]).map(c => Buffer.from(c.id))).toEqual([CRED]);
    expect(Buffer.from((asked[0].extensions as { prf: { eval: { first: ArrayBuffer } } }).prf.eval.first)).toEqual(SALT);
    expect(prfPost(posted)).toEqual([{ credentialId: CRED.toString('base64url'), prfOutput: out.toString('base64url'), prfEnabled: true }]);
    expect(addedState(went)).toBe('stored');
  });

  it.each([[{}], [{ prf: { enabled: false } }]])('no PRF from the authenticator (%j): reports prfEnabled false with no output, asks nothing more, and goes on with the server\'s state', async (atCreate) => {
    const { posted, asked, went } = await enrol({ atCreate, prfAnswer: { ok: true, status: 200, body: { ok: true, state: 'unsupported' } } });
    expect(prfPost(posted)).toEqual([{ credentialId: CRED.toString('base64url'), prfEnabled: false }]);
    expect(asked).toHaveLength(0);
    expect(addedState(went)).toBe('unsupported');
  });

  it('no output from the second tap either (Safari without a fresh gesture): reports prfEnabled true with no output and goes on with the server\'s state', async () => {
    const { posted, asked, went } = await enrol({ atCreate: { prf: { enabled: true } }, atGet: {}, prfAnswer: { ok: true, status: 200, body: { ok: true, state: 'pending' } } });
    expect(asked).toHaveLength(1);
    expect(prfPost(posted)).toEqual([{ credentialId: CRED.toString('base64url'), prfEnabled: true }]);
    expect(addedState(went)).toBe('pending');
  });

  it.each(['vault-locked', 'added'])('no PRF asked: no get(), nothing posted but verify, and the page goes on with the state the server named on verify (%s)', async (state) => {
    const { posted, asked, went } = await enrol({ askPrf: false, atCreate: {}, verifyState: state });
    expect(posted.map(p => p.url)).toEqual(['/auth/passkey/register/verify']);
    expect(asked).toHaveLength(0);
    expect(addedState(went)).toBe(state);
  });

  it.each([[undefined], ['x&y=<b>']])('no PRF asked and the server named no usable state (%s): the page says only that it was added, never that the vault was locked', async (state) => {
    const { went } = await enrol({ askPrf: false, atCreate: {}, verifyState: state });
    expect(addedState(went)).toBe('added');
  });

  it('the server refuses the vault copy: the passkey is still added, the page is told it failed, and the output is still zeroed', async () => {
    const out = new Uint8Array(32).fill(7);
    const { went } = await enrol({ atCreate: { prf: { enabled: true, results: { first: out.buffer } } }, prfAnswer: { ok: false, status: 409 } });
    expect(addedState(went)).toBe('failed');
    expect(out.every(b => b === 0)).toBe(true);
  });

  it('a state the client does not know from the server is shown as failed, never passed on', async () => {
    const { went } = await enrol({ atCreate: {}, prfAnswer: { ok: true, status: 200, body: { ok: true, state: 'x&y=<b>' } } });
    expect(addedState(went)).toBe('failed');
  });
});

describe('the notice after adding a passkey is announced once the page has loaded (#3340)', () => {
  const page = (text: string) => `<div role="status" aria-live="polite" data-passkey-enrol-status>${text}</div>`;
  function load(markup: string) {
    const dom = new JSDOM(`<!doctype html><body>${markup}</body>`, { url: 'https://wiki.example.com/profile?passkeyAdded=added', runScripts: 'outside-only' });
    (dom.window as unknown as Record<string, unknown>).PublicKeyCredential = function PublicKeyCredential() {};
    vm.runInContext(CODE, dom.getInternalVMContext());
    return dom.window.document.querySelector('[data-passkey-enrol-status]')!;
  }

  it('a message already in the region is taken out and put back, so a screen reader reads it as new', async () => {
    const el = load(page('Passkey added.'));
    expect(el.textContent).toBe('');
    await new Promise(r => setTimeout(r, 400));
    expect(el.textContent).toBe('Passkey added.');
  });

  it('an empty region stays empty', async () => {
    const el = load(page(''));
    await new Promise(r => setTimeout(r, 400));
    expect(el.textContent).toBe('');
  });
});

describe('signing in with a passkey that holds a vault copy unlocks the vault (#1700)', () => {
  const SALT = Buffer.from(Array.from({ length: 32 }, (_, i) => 100 + i));
  const CRED = Buffer.from('credential-id-bytes');
  const SIGNIN = '<div id="err" class="d-none"></div><button data-passkey-signin data-error-target="err" data-redirect="/view/Home" class="d-none">Sign in</button>';
  const VAULT = { challenge: 'BBBB', rpId: 'wiki.example.com', credentialId: CRED.toString('base64url'), prfSalt: SALT.toString('base64url'), csrfToken: 'csrf-new' };

  /** The sign-in button pressed; `vault` in the verify answer, `atGet` the second get()'s extension results. */
  async function signIn(opts: { vault?: Record<string, unknown>; atGet?: Record<string, unknown>; getFails?: boolean; prfAnswer?: { ok: boolean; status: number; body?: unknown } }) {
    const dom = new JSDOM(`<!doctype html><head><meta name="csrf-token" content="csrf-old"></head><body>${SIGNIN}</body>`, { url: 'https://wiki.example.com/login', runScripts: 'outside-only' });
    const win = dom.window as unknown as Record<string, unknown>;
    win.PublicKeyCredential = function PublicKeyCredential() {};
    win.Headers = Headers;
    const posted: { url: string; raw: string; csrf: string | null }[] = [];
    win.fetch = async (url: string, init?: { method?: string; body?: string; headers?: Headers }) => {
      if (init?.method === 'POST') {
        posted.push({ url, raw: init.body ?? '', csrf: init.headers ? new Headers(init.headers).get('X-CSRF-Token') : null });
        if (url === '/auth/passkey/authenticate/prf' && opts.prfAnswer) return { ok: opts.prfAnswer.ok, status: opts.prfAnswer.status, json: async () => opts.prfAnswer.body ?? { error: 'locked' } };
        if (url === '/auth/passkey/authenticate/prf') return { ok: true, status: 200, json: async () => ({ ok: true }) };
        return { ok: true, status: 200, json: async () => ({ ok: true, redirect: '/view/Home', ...(opts.vault ? { vault: opts.vault } : {}) }) };
      }
      return { ok: true, status: 200, json: async () => ({ challenge: 'AAAA', rpId: 'wiki.example.com', allowCredentials: [] }) };
    };
    const asked: Record<string, unknown>[] = [];
    const cred = (ext: Record<string, unknown>) => ({
      id: CRED.toString('base64url'), rawId: new Uint8Array(CRED).buffer, type: 'public-key',
      response: { clientDataJSON: new Uint8Array([1]).buffer, authenticatorData: new Uint8Array([3]).buffer, signature: new Uint8Array([4]).buffer },
      getClientExtensionResults: () => ext
    });
    Object.defineProperty(dom.window.navigator, 'credentials', {
      value: {
        get: async (o: { publicKey: Record<string, unknown> }) => {
          asked.push(o.publicKey);
          if (asked.length === 1) return cred({});
          if (opts.getFails) throw new dom.window.DOMException('not allowed', 'NotAllowedError');
          return cred(opts.atGet ?? {});
        }
      },
      configurable: true
    });
    const caught = (code: string): string => code.replace(/window\.location\.href = /g, 'window.__went = ');
    const context = dom.getInternalVMContext();
    vm.runInContext(CSRF_CODE, context);
    vm.runInContext(caught(CODE), context);
    (dom.window.document.querySelector('[data-passkey-signin]') as HTMLButtonElement).click();
    await new Promise(r => setTimeout(r, 30));
    return { posted, asked, went: win.__went as string | undefined, shown: dom.window.document.getElementById('err')!.textContent ?? '' };
  }

  const prfPost = (posted: { url: string; raw: string }[]) => posted.filter(p => p.url === '/auth/passkey/authenticate/prf');

  it('the sign-in options ask for no PRF; with a vault copy, asks this passkey once more with its salt and posts the new assertion with the output', async () => {
    const out = Buffer.from(Array.from({ length: 32 }, (_, i) => 250 - i));
    const first = new Uint8Array(out).buffer;
    const { posted, asked, went } = await signIn({ vault: VAULT, atGet: { prf: { results: { first } } } });
    expect(asked[0].extensions).toBeUndefined();
    expect(asked).toHaveLength(2);
    expect(Buffer.from(asked[1].challenge as ArrayBuffer).toString('base64url')).toBe('BBBB');
    expect(asked[1].rpId).toBe('wiki.example.com');
    expect(asked[1].userVerification).toBe('required');
    expect((asked[1].allowCredentials as { id: ArrayBuffer }[]).map(c => Buffer.from(c.id))).toEqual([CRED]);
    expect(Buffer.from((asked[1].extensions as { prf: { eval: { first: ArrayBuffer } } }).prf.eval.first)).toEqual(SALT);
    const sent = prfPost(posted);
    expect(sent).toHaveLength(1);
    const body = JSON.parse(sent[0].raw) as { response: { id: string; clientExtensionResults: Record<string, unknown> }; prfOutput: string };
    expect(body.prfOutput).toBe(out.toString('base64url'));
    expect(body.response.id).toBe(CRED.toString('base64url'));
    expect(JSON.stringify(body.response)).not.toContain(out.toString('base64url'));
    expect(JSON.stringify(body.response)).not.toContain(out.toString('base64'));
    expect(sent[0].csrf).toBe('csrf-new');
    expect(new Uint8Array(first).every(b => b === 0)).toBe(true);
    expect(went).toBe('/view/Home');
  });

  it('no vault copy: no second tap, nothing posted, on to the page', async () => {
    const { posted, asked, went } = await signIn({});
    expect(asked).toHaveLength(1);
    expect(posted.map(p => p.url)).toEqual(['/auth/passkey/authenticate/verify']);
    expect(went).toBe('/view/Home');
  });

  it.each([
    ['no PRF output from the second tap', { vault: VAULT, atGet: {} }],
    ['the second tap refused', { vault: VAULT, getFails: true }]
  ])('%s: nothing posted, still signed in and on to the page', async (_name, opts) => {
    const { posted, went, shown } = await signIn(opts);
    expect(prfPost(posted)).toEqual([]);
    expect(went).toBe('/view/Home');
    expect(shown).toBe('');
  });

  it('the server refuses the unlock: on to the page all the same, the output zeroed', async () => {
    const out = new Uint8Array(32).fill(7);
    const { went } = await signIn({ vault: VAULT, atGet: { prf: { results: { first: out.buffer } } }, prfAnswer: { ok: false, status: 409 } });
    expect(went).toBe('/view/Home');
    expect(out.every(b => b === 0)).toBe(true);
  });
});
