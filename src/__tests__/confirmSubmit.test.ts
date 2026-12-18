/**
 * #1704 slice 1: a form asks before it submits through one delegated listener
 * (public/js/confirm-submit.js), not through an inline `onsubmit=` or
 * `onclick=` handler, which a strict script-src blocks (#1489).
 *
 * The text is the form's `data-confirm`, or the `data-confirm` of the submit
 * button that sent it. No text, no prompt.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { JSDOM } from 'jsdom';
import { inlineHandlers } from './__fixtures__/viewCspContract';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '../..');
const SCRIPT = fs.readFileSync(path.join(ROOT, 'public/js/confirm-submit.js'), 'utf8');

function page(body: string, answer: boolean) {
  const dom = new JSDOM(`<!doctype html><body>${body}</body>`, { runScripts: 'outside-only' });
  const asked: string[] = [];
  dom.window.confirm = (message?: string) => { asked.push(String(message)); return answer; };
  dom.window.eval(SCRIPT);
  return { dom, asked };
}

/** Submit as a browser does; true when the submit went ahead. */
function submit(dom: JSDOM, form: string, submitter?: string): boolean {
  const { document, SubmitEvent } = dom.window;
  const el = document.querySelector(form) as HTMLFormElement;
  const event = new SubmitEvent('submit', { bubbles: true, cancelable: true, submitter: submitter ? document.querySelector(submitter) as HTMLElement : null });
  el.dispatchEvent(event);
  return !event.defaultPrevented;
}

describe('confirm-submit.js (#1704)', () => {
  const FORM = '<form id="f" method="post" data-confirm="Revoke access for ci? It will need approving again."><button type="submit">Revoke</button></form>';

  test('asks with the form\'s text and cancels the submit on No', () => {
    const { dom, asked } = page(FORM, false);
    expect(submit(dom, '#f')).toBe(false);
    expect(asked).toEqual(['Revoke access for ci? It will need approving again.']);
  });

  test('lets the submit go ahead on Yes, after asking once', () => {
    const { dom, asked } = page(FORM, true);
    expect(submit(dom, '#f')).toBe(true);
    expect(asked).toHaveLength(1);
  });

  test('a form without data-confirm submits without asking', () => {
    const { dom, asked } = page('<form id="f" method="post"><button type="submit">Go</button></form>', false);
    expect(submit(dom, '#f')).toBe(true);
    expect(asked).toEqual([]);
  });

  test('the submit button\'s own text is asked, so one form can hold two different buttons', () => {
    const body = '<form id="f" method="post"><button id="a" type="submit" data-confirm="Disable add-on x?">Disable</button><button id="b" type="submit">Save</button></form>';
    const no = page(body, false);
    expect(submit(no.dom, '#f', '#a')).toBe(false);
    expect(no.asked).toEqual(['Disable add-on x?']);
    expect(submit(no.dom, '#f', '#b')).toBe(true);
    expect(no.asked).toHaveLength(1);
  });

  test('the text is taken as text: markup in it is never run', () => {
    const { dom, asked } = page('<form id="f" data-confirm="&lt;img src=x onerror=alert(1)&gt;"></form>', false);
    submit(dom, '#f');
    expect(asked).toEqual(['<img src=x onerror=alert(1)>']);
    expect(dom.window.document.querySelector('img')).toBeNull();
  });

  test('the script itself has no inline handler to block', () => {
    expect(inlineHandlers(SCRIPT.replace(/\.on[a-z]+\s*=/g, ''))).toEqual([]);
  });
});

describe('every page loads it (#1704)', () => {
  test('views/header.ejs loads /js/confirm-submit.js from a file, so it needs no nonce', () => {
    expect(fs.readFileSync(path.join(ROOT, 'views/header.ejs'), 'utf8')).toMatch(/<script src="\/js\/confirm-submit\.js"/);
  });

  test('my-shares.ejs has no listener of its own for it, which would ask twice', () => {
    expect(fs.readFileSync(path.join(ROOT, 'views/my-shares.ejs'), 'utf8')).not.toMatch(/data-confirm/);
  });
});
