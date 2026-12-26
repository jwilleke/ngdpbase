/**
 * #1825: what /profile/access shows. The words for a row come from a core
 * table keyed by event type, with a generic fallback; the view and the page
 * come from the query, never trusted as given.
 */
import { accessHref, accessOffsetOf, accessPageData, accessViewOf, describeAccess, ACCESS_PAGE_SIZE } from '../profileAccess';

const row = (extra: Record<string, unknown>) => ({
  timestamp: '2026-12-01T10:00:00.000Z', eventType: 'page-read', user: 'jim', result: 'success', resource: 'Lab results', ...extra
}) as never;

describe('accessViewOf / accessOffsetOf', () => {
  test('Normal unless the query says exactly all; the offset is a whole page count, never negative', () => {
    expect(accessViewOf(undefined)).toBe('normal');
    expect(accessViewOf('all')).toBe('all');
    expect(accessViewOf('ALL')).toBe('normal');
    expect(accessViewOf(['all', 'x'])).toBe('normal');
    expect(accessOffsetOf(undefined)).toBe(0);
    expect(accessOffsetOf('1')).toBe(0);
    expect(accessOffsetOf('3')).toBe(2 * ACCESS_PAGE_SIZE);
    expect(accessOffsetOf('-4')).toBe(0);
    expect(accessOffsetOf('abc')).toBe(0);
    expect(accessOffsetOf('99999999999')).toBe(0);
  });

  test('the links keep the view and drop page 1', () => {
    expect(accessHref('normal', 0)).toBe('/profile/access');
    expect(accessHref('all', 0)).toBe('/profile/access?view=all');
    expect(accessHref('all', ACCESS_PAGE_SIZE)).toBe('/profile/access?view=all&page=2');
    expect(accessHref('normal', 2 * ACCESS_PAGE_SIZE)).toBe('/profile/access?page=3');
  });
});

describe('describeAccess', () => {
  test('another account reading: who, what, and the plain outcome', () => {
    expect(describeAccess(row({ user: 'ann' }), 'jim')).toMatchObject({ who: 'ann', what: 'viewed Lab results', refused: false });
  });

  test('someone acting for the person under a proxy grant names the actor', () => {
    expect(describeAccess(row({ actor: 'ann', metadata: { delegated: 'proxy' } }), 'jim')).toMatchObject({ who: 'ann, acting for you', what: 'viewed Lab results' });
  });

  test('a share link is a person with a link, not the account it ran as', () => {
    expect(describeAccess(row({ user: 'Anonymous', metadata: { delegated: 'share' } }), 'jim')).toMatchObject({ who: 'Someone with a share link you made' });
  });

  test('a system job is named as one', () => {
    expect(describeAccess(row({ user: 'svc-ngdpbase', metadata: { origin: 'job', reason: 'nightly export' } }), 'jim')).toMatchObject({ who: 'svc-ngdpbase (a system job)' });
  });

  test('a refusal says the attempt was refused, with the reason', () => {
    expect(describeAccess(row({ user: 'ann', eventType: 'authorization-deny', result: 'deny', reason: 'not permitted' }), 'jim'))
      .toMatchObject({ who: 'ann', what: 'tried to open Lab results', refused: true, reason: 'not permitted' });
  });

  test('an event type the table does not know falls back to its own name, and an add-on type to its resource type', () => {
    expect(describeAccess(row({ eventType: 'phr-export', resource: '8f3a', resourceType: 'phr-record', user: 'ann' }), 'jim'))
      .toMatchObject({ what: 'phr export on phr-record 8f3a' });
  });
});

describe('accessPageData', () => {
  test('counts the rows shown and offers next and previous only where there are some', () => {
    const results = [row({ user: 'ann' }), row({ user: 'bob' })];
    const first = accessPageData('jim', { results, total: 60, limit: ACCESS_PAGE_SIZE, offset: 0, hasMore: true } as never, 'normal');
    expect(first).toMatchObject({ view: 'normal', total: 60, from: 1, to: 2, prevHref: null, nextHref: '/profile/access?page=2', otherViewHref: '/profile/access?view=all' });
    expect(first.rows).toHaveLength(2);
    const second = accessPageData('jim', { results, total: 60, limit: ACCESS_PAGE_SIZE, offset: ACCESS_PAGE_SIZE, hasMore: false } as never, 'all');
    expect(second).toMatchObject({ from: ACCESS_PAGE_SIZE + 1, prevHref: '/profile/access?view=all', nextHref: null, otherViewHref: '/profile/access' });
  });

  test('no rows is an empty page with nothing to count', () => {
    expect(accessPageData('jim', { results: [], total: 0, limit: ACCESS_PAGE_SIZE, offset: 0, hasMore: false } as never, 'normal'))
      .toMatchObject({ rows: [], total: 0, from: 0, to: 0, prevHref: null, nextHref: null });
  });
});
