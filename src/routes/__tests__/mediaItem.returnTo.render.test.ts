/**
 * #3063: the media item page shows a Back button for a safe returnTo.
 *
 * Renders views/media-item.ejs the way GET /media/item/:id does, with the
 * returnTo value passed through safeReturnTo.
 */
import { describe, it, expect } from 'vitest';
import ejs from 'ejs';
import path from 'path';
import { fileURLToPath } from 'url';
import { safeReturnTo } from '../../utils/safeReturnTo.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VIEWS = path.join(__dirname, '../../../views');

async function renderItem(queryReturnTo: unknown, albumKeyword: string | null = null): Promise<string> {
  return ejs.renderFile(path.join(VIEWS, 'media-item.ejs'), {
    item: { id: 'abc123', filename: 'dog.jpg', mimeType: 'image/jpeg', year: '2024', metadata: {} },
    unplayableVideo: false,
    prevItem: null,
    nextItem: null,
    albumKeyword,
    returnTo: safeReturnTo(queryReturnTo),
    sortParam: '',
    keywordPageExists: {},
    canEdit: false,
    userKeywords: [],
    keywordPool: [],
    keywordSetSuggestions: [],
    user: null,
    csrfToken: 't',
    locals: { cspNonce: 'n' },
    // Header/footer locals, as other view tests supply them.
    pageName: '', jsonForScript: (v: unknown) => JSON.stringify(v ?? null).replace(/</g, '\\u003c'),
    pageUrl: (n: string) => '/view/' + encodeURIComponent(n),
    lockedUnless: () => '',
    currentUser: { username: 'ann', displayName: 'Ann', roles: ['reader'], isAuthenticated: true }
  }, { views: [VIEWS] });
}

function backButtons(html: string): { href: string; label: string }[] {
  return Array.from(html.matchAll(/<a href="([^"]*)" class="btn btn-sm btn-secondary">\s*<i class="fas fa-arrow-left"><\/i>\s*([^<]*?)\s*<\/a>/g))
    .map(m => ({ href: m[1], label: m[2].trim() }));
}

describe('media-item.ejs Back button (#3063)', () => {
  it('shows "Back to search" for a valid /search returnTo', async () => {
    const html = await renderItem('/search?q=dog&types=page');
    expect(backButtons(html)).toEqual([{ href: '/search?q=dog&amp;types=page', label: 'Back to search' }]);
  });

  it('shows "Back" for another same-site returnTo', async () => {
    const html = await renderItem('/media/keyword/dog');
    expect(backButtons(html)).toEqual([{ href: '/media/keyword/dog', label: 'Back' }]);
  });

  it.each([
    'https://evil.com',
    '//evil.com',
    '/\\evil.com',
    'javascript:alert(1)',
    '/search\n?q=dog',
    undefined
  ])('falls back to the default Media button for %j', async (bad) => {
    const html = await renderItem(bad);
    expect(backButtons(html)).toEqual([{ href: '/media', label: 'Media' }]);
    expect(html).not.toContain('evil.com');
    expect(html).not.toContain('javascript:');
  });

  it('falls back to the keyword album button when returnTo is rejected', async () => {
    const html = await renderItem('//evil.com', 'dog');
    expect(backButtons(html)).toEqual([{ href: '/media/keyword/dog', label: 'dog' }]);
  });
});
