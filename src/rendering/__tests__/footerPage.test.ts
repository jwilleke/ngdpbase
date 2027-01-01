/**
 * #2383 — the footer required page wraps its name and version in an HTML
 * block, where Markdown is not parsed, so `**` must not be used there.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { createMarkdownConverter } from '../markdownConverter.js';
import { shippedHtmlPolicy } from './__fixtures__/shippedHtmlPolicy.js';

const FOOTER = new URL('../../../required-pages/5baf3934-91c6-43e3-a095-8051c6b52dea.md', import.meta.url);
const page = createMarkdownConverter('page', () => shippedHtmlPolicy);

describe('footer required page', () => {
  it('renders the name and version in bold with no literal asterisks', () => {
    const body = readFileSync(FOOTER, 'utf8').replace(/^---[\s\S]*?\n---\n/, '');
    const out = page.makeHtml(body);
    expect(out).toContain('<strong>');
    expect(out).not.toContain('**');
  });
});
