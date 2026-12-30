/**
 * #1825: what /profile/access shows. The words for a row come from a core
 * table keyed by event type, with a generic fallback; the view and the page
 * come from the query, never trusted as given.
 */
import path from 'node:path';
import ejs from 'ejs';
import { JSDOM } from 'jsdom';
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

describe('describeAccess with an add-on\'s words (#1825 slice 3)', () => {
  const words = new Map([
    ['phr-record-read', 'viewed a lab result'],
    ['phr-record', 'a lab result'],
    ['page-read', 'did something harmless'],
    ['authorization-deny', 'viewed']
  ]);
  const own = (extra: Record<string, unknown>) => row({ eventType: 'phr-record-read', resource: '8f3a', resourceType: 'phr-record', user: 'ann', ...extra });

  test('an add-on event type reads in the add-on\'s words, not the generic fallback', () => {
    expect(describeAccess(own({}), 'jim', words)).toMatchObject({ who: 'ann', what: 'viewed a lab result', refused: false });
  });

  test('a refusal on the add-on\'s record is core\'s verb and the add-on\'s name for the record', () => {
    expect(describeAccess(own({ eventType: 'authorization-deny', result: 'deny', reason: 'not permitted' }), 'jim', words))
      .toMatchObject({ what: 'tried to open a lab result', refused: true, reason: 'not permitted' });
  });

  test('an add-on\'s own event that was refused never reads as a view', () => {
    const what = describeAccess(own({ result: 'deny' }), 'jim', words).what;
    expect(what).not.toContain('viewed');
    expect(what).toBe('phr record read (refused) on phr-record 8f3a');
  });

  test('core\'s words for a core event type win over an add-on key of the same name', () => {
    expect(describeAccess(row({ user: 'ann' }), 'jim', words).what).toBe('viewed Lab results');
    expect(describeAccess(row({ user: 'ann', eventType: 'authorization-deny', result: 'deny' }), 'jim', words).what).toBe('tried to open Lab results');
  });

  test('a type the add-on declared no words for keeps the generic fallback', () => {
    expect(describeAccess(own({ eventType: 'phr-export' }), 'jim', words).what).toBe('phr export on phr-record 8f3a');
  });

  test('no words at all leaves every row as it was', () => {
    expect(describeAccess(own({}), 'jim').what).toBe('phr record read on phr-record 8f3a');
    expect(describeAccess(own({ eventType: 'authorization-deny', result: 'deny' }), 'jim').what).toBe('tried to open 8f3a');
    expect(describeAccess(own({}), 'jim', new Map()).what).toBe('phr record read on phr-record 8f3a');
  });

  test('accessPageData passes the words to each row', () => {
    const page = accessPageData('jim', { results: [own({})], total: 1, limit: ACCESS_PAGE_SIZE, offset: 0, hasMore: false }, 'normal', words);
    expect(page.rows[0].what).toBe('viewed a lab result');
  });
});

describe('accessPageData', () => {
  test('counts the rows shown and offers next and previous only where there are some', () => {
    const results = [row({ user: 'ann' }), row({ user: 'bob' })];
    const first = accessPageData('jim', { results, total: 60, limit: ACCESS_PAGE_SIZE, offset: 0, hasMore: true }, 'normal');
    expect(first).toMatchObject({ view: 'normal', total: 60, from: 1, to: 2, prevHref: null, nextHref: '/profile/access?page=2', otherViewHref: '/profile/access?view=all' });
    expect(first.rows).toHaveLength(2);
    const second = accessPageData('jim', { results, total: 60, limit: ACCESS_PAGE_SIZE, offset: ACCESS_PAGE_SIZE, hasMore: false }, 'all');
    expect(second).toMatchObject({ from: ACCESS_PAGE_SIZE + 1, prevHref: '/profile/access?view=all', nextHref: null, otherViewHref: '/profile/access' });
  });

  test('a page past the last one offers the first page, in the same view; an empty log offers nothing', () => {
    const past = (view: 'normal' | 'all', total: number) => accessPageData('jim', { results: [], total, limit: ACCESS_PAGE_SIZE, offset: 40 * ACCESS_PAGE_SIZE, hasMore: false }, view);
    expect(past('normal', 30).firstHref).toBe('/profile/access');
    expect(past('all', 30).firstHref).toBe('/profile/access?view=all');
    expect(past('normal', 0).firstHref).toBeNull();
    expect(accessPageData('jim', { results: [row({})], total: 30, limit: ACCESS_PAGE_SIZE, offset: 0, hasMore: true }, 'normal').firstHref).toBeNull();
  });

  test('no rows is an empty page with nothing to count', () => {
    expect(accessPageData('jim', { results: [], total: 0, limit: ACCESS_PAGE_SIZE, offset: 0, hasMore: false }, 'normal'))
      .toMatchObject({ rows: [], total: 0, from: 0, to: 0, prevHref: null, nextHref: null });
  });
});

describe('views/profile-access.ejs (#1825)', () => {
  const render = async (data: ReturnType<typeof accessPageData>): Promise<Document> => {
    const html = await ejs.renderFile(path.join(__dirname, '..', '..', '..', 'views', 'profile-access.ejs'), { title: 't', ...data },
      { includer: (o: string) => (o === 'header' || o === 'footer' ? { template: '' } : undefined) });
    return new JSDOM(html).window.document;
  };

  test('a page of Normal names who did what, marks a refusal, and offers the other view and the next page', async () => {
    const page = accessPageData('jim', {
      results: [row({ user: 'ann', eventType: 'authorization-deny', result: 'deny', reason: 'not permitted' }), row({ actor: 'bob', metadata: { delegated: 'proxy' } })],
      total: 40, limit: ACCESS_PAGE_SIZE, offset: 0, hasMore: true
    }, 'normal');
    const doc = await render(page);
    const cells = [...doc.querySelectorAll('tbody tr')].map((tr) => tr.textContent?.replace(/\s+/g, ' ').trim());
    expect(cells).toHaveLength(2);
    expect(cells[0]).toContain('ann');
    expect(cells[0]).toContain('tried to open Lab results');
    expect(cells[0]).toContain('Refused');
    expect(cells[1]).toContain('bob, acting for you');
    expect(doc.body.textContent).toContain('Showing 1 to 2 of 40');
    expect(doc.querySelector('a[href="/profile/access?view=all"]')).not.toBeNull();
    expect(doc.querySelector('a[href="/profile/access?page=2"]')).not.toBeNull();
  });

  test('an empty list says nothing is recorded, not an empty table', async () => {
    const doc = await render(accessPageData('jim', { results: [], total: 0, limit: ACCESS_PAGE_SIZE, offset: 0, hasMore: false }, 'all'));
    expect(doc.querySelector('table')).toBeNull();
    expect(doc.body.textContent).toContain('Nothing recorded yet');
  });

  test('a page past the last one links back to the first page; it does not claim nothing was recorded', async () => {
    const doc = await render(accessPageData('jim', { results: [], total: 30, limit: ACCESS_PAGE_SIZE, offset: 40 * ACCESS_PAGE_SIZE, hasMore: false }, 'all'));
    expect(doc.body.textContent).not.toContain('Nothing recorded yet');
    expect(doc.body.textContent).toContain('No more entries on this page');
    const back = doc.querySelector('a[href="/profile/access?view=all"]');
    expect(back?.textContent).toContain('Back to the first page');
    expect((back as HTMLElement).style.minHeight).toBe('44px');
  });

  test('an add-on\'s words are escaped, not run', async () => {
    const words = new Map([['phr-record-read', '<img src=x onerror=alert(1)> <script>alert(2)</script>']]);
    const page = accessPageData('jim', { results: [row({ user: 'ann', eventType: 'phr-record-read', resourceType: 'phr-record', resource: '8f3a' })], total: 1, limit: ACCESS_PAGE_SIZE, offset: 0, hasMore: false }, 'normal', words);
    const doc = await render(page);
    expect(doc.querySelector('tbody img')).toBeNull();
    expect(doc.querySelector('tbody script')).toBeNull();
    expect(doc.querySelector('tbody')?.textContent).toContain('<script>alert(2)</script>');
  });

  test('a row\'s text is escaped, not run', async () => {
    const doc = await render(accessPageData('jim', { results: [row({ user: '<img src=x onerror=alert(1)>' })], total: 1, limit: ACCESS_PAGE_SIZE, offset: 0, hasMore: false }, 'normal'));
    expect(doc.querySelector('tbody img')).toBeNull();
  });
});
