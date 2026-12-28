/**
 * [{FormClose}] loads a static validation script (#1733, step 4).
 *
 * WikiFormHandler used to write an inline script after every form, which a
 * strict script-src (#1705) blocks and a nonce cannot cover because the page
 * HTML is cached. The script is now public/js/wiki-form-validate.js. The jsdom
 * tests run that file against the handler's real output.
 *
 * @jest-environment node
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { JSDOM } from 'jsdom';
import WikiFormHandler from '../WikiFormHandler';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.join(__dirname, '../../../../public/js/wiki-form-validate.js');
const SCRIPT = fs.existsSync(SCRIPT_PATH) ? fs.readFileSync(SCRIPT_PATH, 'utf8') : '';

const ctx = { pageName: 'TestPage', engine: { getManager: vi.fn(() => null) } };

async function render(content: string): Promise<string> {
  return new WikiFormHandler().process(content, ctx);
}

const FORM = "[{FormOpen}][{FormInput name='x' required='true'}][{FormClose}]";

/** The page as parsed, then the file run at its tag, before the document has loaded. */
function openPage(html: string) {
  const dom = new JSDOM(`<!doctype html><body>${html}</body>`, { runScripts: 'outside-only', url: 'http://localhost/' });
  dom.window.eval(SCRIPT);
  return dom;
}

const loaded = (dom: JSDOM) => new Promise<void>(resolve => {
  if (dom.window.document.readyState === 'complete') resolve();
  else dom.window.addEventListener('load', () => resolve());
});

function submit(dom: JSDOM, index = 0) {
  const form = dom.window.document.querySelectorAll('form')[index];
  const event = new dom.window.Event('submit', { bubbles: true, cancelable: true });
  form.dispatchEvent(event);
  return { form, event };
}

describe('[{FormClose}] output (#1733)', () => {
  test('(a) it writes one script tag with a src and no script body', async () => {
    const html = await render(FORM);
    const scripts = Array.from(new JSDOM(html).window.document.querySelectorAll('script'));
    expect(scripts).toHaveLength(1);
    expect(scripts[0].getAttribute('src')).toBe('/js/wiki-form-validate.js');
    expect(scripts[0].textContent).toBe('');
    expect(html).toContain('<script src="/js/wiki-form-validate.js"></script>');
    expect(html).not.toContain('checkValidity');
    expect(html.trimEnd().endsWith('</form>')).toBe(true);
  });

  test("(b) validation='false' writes no script tag", async () => {
    const html = await render("[{FormOpen}][{FormInput name='x'}][{FormClose validation='false'}]");
    expect(html).not.toContain('<script');
    expect(html.trimEnd().endsWith('</form>')).toBe(true);
  });

  test('a form with a custom class still carries the wiki-form marker', async () => {
    const html = await render("[{FormOpen class='my-form'}]");
    expect(html).toContain('class="my-form"');
    expect(html).toContain('data-wiki-form');
  });
});

describe('public/js/wiki-form-validate.js (#1733)', () => {
  test('(c) an invalid form is blocked and marked was-validated, a valid one is not blocked', async () => {
    const dom = openPage(await render(FORM));
    await loaded(dom);
    const input = dom.window.document.querySelector('input[name="x"]') as HTMLInputElement;
    input.required = true;
    const bad = submit(dom);
    expect(bad.event.defaultPrevented).toBe(true);
    expect(bad.form.classList.contains('was-validated')).toBe(true);
    input.value = 'filled';
    const good = submit(dom);
    expect(good.event.defaultPrevented).toBe(false);
    expect(good.form.classList.contains('was-validated')).toBe(true);
  });

  test('(c) it stops propagation of an invalid submit', async () => {
    const dom = openPage(await render(FORM));
    await loaded(dom);
    (dom.window.document.querySelector('input[name="x"]') as HTMLInputElement).required = true;
    const outer = vi.fn();
    dom.window.document.body.addEventListener('submit', outer);
    submit(dom);
    expect(outer).not.toHaveBeenCalled();
  });

  test('(d) two forms on one page each check validity once per submit', async () => {
    const html = (await render(FORM)) + (await render(FORM));
    const dom = openPage(html);
    await loaded(dom);
    const forms = Array.from(dom.window.document.querySelectorAll('form'));
    expect(forms).toHaveLength(2);
    const spies = forms.map(f => vi.spyOn(f, 'checkValidity'));
    submit(dom, 0);
    submit(dom, 1);
    expect(spies[0]).toHaveBeenCalledTimes(1);
    expect(spies[1]).toHaveBeenCalledTimes(1);
    expect(forms.every(f => f.hasAttribute('data-wiki-form-bound'))).toBe(true);
  });

  test('(e) running the file twice binds once', async () => {
    const dom = openPage(await render(FORM));
    dom.window.eval(SCRIPT);
    await loaded(dom);
    dom.window.eval(SCRIPT);
    const form = dom.window.document.querySelector('form') as HTMLFormElement;
    const spy = vi.spyOn(form, 'checkValidity');
    submit(dom);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  test('(f) a document that has already loaded is bound at once', async () => {
    const dom = new JSDOM(`<!doctype html><body>${await render(FORM)}</body>`, { runScripts: 'outside-only', url: 'http://localhost/' });
    await loaded(dom);
    expect(dom.window.document.readyState).toBe('complete');
    dom.window.eval(SCRIPT);
    const form = dom.window.document.querySelector('form') as HTMLFormElement;
    expect(form.hasAttribute('data-wiki-form-bound')).toBe(true);
  });

  test('a form with a custom class is still validated', async () => {
    const dom = openPage(await render("[{FormOpen class='my-form'}][{FormInput name='x' required='true'}][{FormClose}]"));
    await loaded(dom);
    (dom.window.document.querySelector('input[name="x"]') as HTMLInputElement).required = true;
    const { form, event } = submit(dom);
    expect(form.classList.contains('my-form')).toBe(true);
    expect(event.defaultPrevented).toBe(true);
    expect(form.classList.contains('was-validated')).toBe(true);
  });
});
