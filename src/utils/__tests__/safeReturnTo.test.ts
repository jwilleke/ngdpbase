/**
 * #3063: returnTo on /media/item/<id> must be a same-site path.
 */
import { describe, it, expect } from 'vitest';
import { safeReturnTo } from '../safeReturnTo.js';

describe('safeReturnTo (#3063)', () => {
  it.each([
    ['/search?q=dog&types=page', '/search?q=dog&types=page'],
    ['/search', '/search'],
    ['/media/keyword/dog?sort=name', '/media/keyword/dog?sort=name'],
    ['/', '/']
  ])('accepts same-site path %j', (input, expected) => {
    expect(safeReturnTo(input)).toBe(expected);
  });

  it.each([
    'https://evil.com',
    'https://evil.com/search',
    '//evil.com',
    '//evil.com/search',
    '/\\evil.com',
    '/\\\\evil.com',
    'javascript:alert(1)',
    '/search\n',
    '/sea\nrch',
    '/search\r\nLocation: https://evil.com',
    '/search?q=%0a',
    '/search?q=%0d',
    'search',
    '',
    '   '
  ])('rejects %j', (input) => {
    expect(safeReturnTo(input)).toBeNull();
  });

  it('rejects non-strings, including repeated query parameters', () => {
    expect(safeReturnTo(undefined)).toBeNull();
    expect(safeReturnTo(null)).toBeNull();
    expect(safeReturnTo(['/search', '//evil.com'])).toBeNull();
    expect(safeReturnTo({ toString: () => '/search' })).toBeNull();
  });

  it('drops a fragment and never returns another origin', () => {
    expect(safeReturnTo('/search?q=dog#top')).toBe('/search?q=dog');
  });
});
