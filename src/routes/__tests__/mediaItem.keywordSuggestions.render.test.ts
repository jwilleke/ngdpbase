/**
 * #3102: the media item Details / Edit dialog suggests individual keywords
 * from media items and pages, under a label that says so. Page editors keep
 * the original "Suggested from your recent pages:" label.
 */
import { describe, it, expect } from 'vitest';
import ejs from 'ejs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VIEWS = path.join(__dirname, '../../../views');

const common = {
  user: null,
  csrfToken: 't',
  locals: { cspNonce: 'n' },
  pageName: '', jsonForScript: (v: unknown) => JSON.stringify(v ?? null).replace(/</g, '\\u003c'),
  pageUrl: (n: string) => '/view/' + encodeURIComponent(n),
  lockedUnless: () => '',
  currentUser: { username: 'ann', displayName: 'Ann', roles: ['reader'], isAuthenticated: true }
};

const suggestions = [
  { keywords: ['garden'], source: 'media items', score: 5 },
  { keywords: ['travel'], source: 'Trip', score: 2 }
];

describe('media edit dialog keyword suggestions (#3102)', () => {
  it('labels the chips as coming from media and pages and shows one keyword per chip', async () => {
    const html = await ejs.renderFile(path.join(VIEWS, 'media-item.ejs'), {
      ...common,
      item: { id: 'abc123', filename: 'dog.jpg', mimeType: 'image/jpeg', year: '2024', metadata: {} },
      unplayableVideo: false,
      prevItem: null,
      nextItem: null,
      albumKeyword: null,
      returnTo: null,
      sortParam: '',
      keywordPageExists: {},
      canEdit: true,
      userKeywords: [],
      keywordPool: [],
      keywordSetSuggestions: suggestions
    }, { views: [VIEWS] });
    expect(html).toContain('Suggested from your media and pages:');
    expect(html).not.toContain('Suggested from your recent pages:');
    const chips = Array.from(html.matchAll(/data-keywords="([^"]*)"/g)).map(m => m[1]);
    expect(chips).toEqual(['garden', 'travel']);
  });

  it('keeps the recent-pages label on the shared partial by default', async () => {
    const html = await ejs.renderFile(path.join(VIEWS, '_suggested-keywords.ejs'), {
      ...common,
      keywordSetSuggestions: [{ keywords: ['travel', 'beach'], source: 'Trip', score: 2 }]
    }, { views: [VIEWS] });
    expect(html).toContain('Suggested from your recent pages:');
    expect(html).toContain('data-keywords="travel,beach"');
  });
});
