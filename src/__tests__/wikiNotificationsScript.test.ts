/**
 * #3059 review (PR 3104): public/js/wiki-notifications.js is loaded from the page
 * layout, in <head>, before the notices exist.
 *  - Its auto-refresh must start once the page is parsed, however the layout loads it.
 *  - Clear All Active asks once: confirm-submit.js already asks for any data-confirm.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { JSDOM } from 'jsdom';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '../..');
const SCRIPT_FILE = path.join(ROOT, 'public/js/wiki-notifications.js');
const SCRIPT = fs.readFileSync(SCRIPT_FILE, 'utf8');
const CONFIRM_SCRIPT = fs.readFileSync(path.join(ROOT, 'public/js/confirm-submit.js'), 'utf8');
const HEADER = fs.readFileSync(path.join(ROOT, 'views/header.ejs'), 'utf8');

/** The tag header.ejs emits for the script, pointed at the file on disk. */
function layoutTag(): string {
  const tag = HEADER.match(/<script\b[^>]*\/js\/wiki-notifications\.js[^>]*><\/script>/);
  if (!tag) throw new Error('header.ejs does not load /js/wiki-notifications.js');
  return tag[0].replace('/js/wiki-notifications.js', pathToFileURL(SCRIPT_FILE).href);
}

describe('wiki-notifications.js auto-refresh when loaded as header.ejs loads it', () => {
  test('the 30 s refresh timer starts, though the script is in <head> before the list is parsed', async () => {
    const html = `<!doctype html><html><head>${layoutTag()}</head><body>` +
      '<div data-notifications data-refresh-seconds="30"></div></body></html>';
    const intervals: number[] = [];
    const dom = new JSDOM(html, {
      runScripts: 'dangerously',
      resources: 'usable',
      url: 'http://localhost/admin/notifications',
      beforeParse(window) {
        const real = window.setInterval.bind(window);
        (window as unknown as { setInterval: unknown }).setInterval = (fn: () => void, ms: number) => { intervals.push(ms); return real(fn, ms); };
      }
    });
    await new Promise<void>((resolve) => dom.window.addEventListener('load', () => resolve()));
    dom.window.close();
    expect(intervals).toEqual([30000]);
  });
});

describe('Clear All Active asks once', () => {
  test('a click on a data-confirm submit button raises one prompt, with both scripts on the page', () => {
    const dom = new JSDOM(
      '<!doctype html><body><div data-notifications><form id="f" method="POST">' +
      '<button id="clear" type="submit" data-confirm="Delete all 3 active notifications for everyone?">Clear All Active</button></form></div></body>',
      { runScripts: 'outside-only' }
    );
    const asked: string[] = [];
    dom.window.confirm = (message?: string) => { asked.push(String(message)); return true; };
    dom.window.eval(CONFIRM_SCRIPT);
    dom.window.eval(SCRIPT);
    // Stop the page navigating once every listener has run.
    dom.window.document.addEventListener('submit', (e) => e.preventDefault());
    (dom.window.document.querySelector('#clear') as HTMLElement).click();
    expect(asked).toEqual(['Delete all 3 active notifications for everyone?']);
  });
});
