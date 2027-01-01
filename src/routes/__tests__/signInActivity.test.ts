/**
 * #1766: what /profile/sign-in-activity shows. Failed attempts are grouped by
 * address and local day before the list is paged, so a group is never split
 * across pages; a proxy row always reads "<actor> acted for you"; the query's
 * page is never trusted as given.
 */
import path from 'node:path';
import ejs from 'ejs';
import { JSDOM } from 'jsdom';
import { SIGN_IN_PAGE_SIZE, signInActivityPage, signInHref, signInOffsetOf } from '../signInActivity';

const at = (month: number, day: number, hour: number, minute = 0): string => new Date(new Date().getFullYear(), month - 1, day, hour, minute).toISOString();
const entry = (extra: Record<string, unknown>) => ({ eventType: 'authentication-success', user: 'ann', result: 'success', ipAddress: '203.0.113.5', timestamp: at(10, 11, 9), ...extra }) as never;
const found = (results: unknown[], truncated = false) => ({ results: results as never[], truncated });

describe('signInOffsetOf / signInHref', () => {
  test('a page is a whole number from 1; anything else is the first page', () => {
    expect(signInOffsetOf(undefined)).toBe(0);
    expect(signInOffsetOf('1')).toBe(0);
    expect(signInOffsetOf('3')).toBe(2 * SIGN_IN_PAGE_SIZE);
    expect(signInOffsetOf('-4')).toBe(0);
    expect(signInOffsetOf('abc')).toBe(0);
    expect(signInOffsetOf(['2', '3'])).toBe(0);
    expect(signInOffsetOf('99999999999')).toBe(0);
  });

  test('the first page is the bare address', () => {
    expect(signInHref(0)).toBe('/profile/sign-in-activity');
    expect(signInHref(SIGN_IN_PAGE_SIZE)).toBe('/profile/sign-in-activity?page=2');
  });
});

describe('signInActivityPage rows', () => {
  test('a sign-in says when, how, from where and in which browser', () => {
    const page = signInActivityPage('ann', found([entry({
      context: { loginMethod: 'passkey' },
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:120.0) Gecko/20100101 Firefox/120.0'
    })]), 0);
    expect(page.rows).toEqual([expect.objectContaining({ who: 'You', what: 'Signed in', detail: 'with passkey, from 203.0.113.5, in Firefox on Linux', failed: false })]);
  });

  test('a sign-in with no method, address or browser leaves those words out', () => {
    const page = signInActivityPage('ann', found([entry({ ipAddress: undefined })]), 0);
    expect(page.rows[0]).toMatchObject({ what: 'Signed in', detail: null });
  });

  test('failed attempts from one address on one day are one row, however many, with the newest time', () => {
    const page = signInActivityPage('ann', found([
      entry({ eventType: 'authentication-failed', result: 'failure', timestamp: at(10, 11, 15) }),
      entry({ eventType: 'authentication-failed', result: 'failure', timestamp: at(10, 11, 12) }),
      entry({ eventType: 'authentication-success', timestamp: at(10, 11, 11) }),
      entry({ eventType: 'authentication-failed', result: 'failure', timestamp: at(10, 11, 10) }),
      entry({ eventType: 'authentication-failed', result: 'failure', timestamp: at(10, 10, 10) }),
      entry({ eventType: 'authentication-failed', result: 'failure', timestamp: at(10, 11, 8), ipAddress: '198.51.100.7' })
    ]), 0);
    expect(page.rows.map((r) => r.what)).toEqual([
      '3 failed attempts from 203.0.113.5 on Oct 11',
      'Signed in',
      '1 failed attempt from 203.0.113.5 on Oct 10',
      '1 failed attempt from 198.51.100.7 on Oct 11'
    ]);
    expect(page.rows[0]).toMatchObject({ failed: true, when: at(10, 11, 15) });
  });

  test('a failed attempt with no address says so', () => {
    const page = signInActivityPage('ann', found([entry({ eventType: 'authentication-failed', result: 'failure', ipAddress: undefined })]), 0);
    expect(page.rows[0].what).toBe('1 failed attempt from an unknown address on Oct 11');
  });

  test('credential changes name the kind and the label, and who made them', () => {
    const page = signInActivityPage('ann', found([
      entry({ eventType: 'user-edit', action: 'credential-add', user: 'admin', resource: 'ann', metadata: { kind: 'passkey', label: 'Phone' } }),
      entry({ eventType: 'user-edit', action: 'credential-remove', resource: 'ann', metadata: { kind: 'totp' } }),
      entry({ eventType: 'user-edit', action: 'credential-rename', resource: 'ann', metadata: { kind: 'passkey', label: 'Laptop' } }),
      entry({ eventType: 'recovery-credential-remove', user: 'admin', resource: 'ann', metadata: { kind: 'passkey' } })
    ]), 0);
    expect(page.rows.map((r) => [r.who, r.what])).toEqual([
      ['admin', 'added a passkey credential "Phone"'],
      ['You', 'removed a totp credential'],
      ['You', 'renamed a passkey credential "Laptop"'],
      ['admin', 'removed a passkey credential during account recovery']
    ]);
  });

  test('token changes say mint, revoke or extend, with the token\'s name', () => {
    const page = signInActivityPage('ann', found([
      entry({ eventType: 'token-mint', metadata: { name: 'ci' } }),
      entry({ eventType: 'token-revoke', user: 'admin', metadata: { name: 'ci' } }),
      entry({ eventType: 'token-extend', metadata: {} })
    ]), 0);
    expect(page.rows.map((r) => [r.who, r.what])).toEqual([
      ['You', 'created an agent token "ci"'],
      ['admin', 'revoked an agent token "ci"'],
      ['You', 'extended an agent token']
    ]);
  });

  test('a proxy row is always worded as someone acting for the person, whatever it did', () => {
    const page = signInActivityPage('ann', found([
      entry({ eventType: 'proxy-switch', actor: 'jim', reason: 'chosen', resource: 'grant-1' }),
      entry({ eventType: 'page-edit', actor: 'jim', resource: 'Lab results' }),
      entry({ eventType: 'user-edit', action: 'credential-add', actor: 'jim', resource: 'ann', metadata: { kind: 'passkey' } })
    ]), 0);
    expect(page.rows.map((r) => [r.who, r.what])).toEqual([
      ['jim', 'acted for you: switched to your account'],
      ['jim', 'acted for you: changed Lab results'],
      ['jim', 'acted for you: added a passkey credential']
    ]);
  });

  test('a row nobody wrote words for still reads, by its event name', () => {
    const page = signInActivityPage('ann', found([entry({ eventType: 'some-addon-event', actor: 'jim', resourceType: 'thing', resource: 'x' })]), 0);
    expect(page.rows[0].what).toBe('acted for you: some addon event on thing x');
  });
});

describe('signInActivityPage paging', () => {
  const failures = (n: number, ip: string, day: number) => Array.from({ length: n }, (_, i) => entry({ eventType: 'authentication-failed', result: 'failure', ipAddress: ip, timestamp: at(10, day, 8, i) }));

  test('groups are made before the list is cut, so a group is never split across pages', () => {
    const results = [
      ...Array.from({ length: SIGN_IN_PAGE_SIZE - 1 }, (_, i) => entry({ timestamp: at(11, 20, 12, i) })).reverse(),
      ...failures(40, '203.0.113.5', 11)
    ];
    const one = signInActivityPage('ann', found(results), 0);
    expect(one.total).toBe(SIGN_IN_PAGE_SIZE);
    expect(one.rows).toHaveLength(SIGN_IN_PAGE_SIZE);
    expect(one.rows[SIGN_IN_PAGE_SIZE - 1].what).toBe('40 failed attempts from 203.0.113.5 on Oct 11');
    expect(one).toMatchObject({ from: 1, to: SIGN_IN_PAGE_SIZE, prevHref: null, nextHref: null });
  });

  test('the second page holds the rest, with links both ways', () => {
    const results = Array.from({ length: 30 }, (_, i) => entry({ timestamp: at(11, 1, 0, 59 - i) }));
    const two = signInActivityPage('ann', found(results), SIGN_IN_PAGE_SIZE);
    expect(two).toMatchObject({ total: 30, from: 26, to: 30, prevHref: '/profile/sign-in-activity', nextHref: null });
    expect(two.rows).toHaveLength(5);
    const one = signInActivityPage('ann', found(results), 0);
    expect(one.nextHref).toBe('/profile/sign-in-activity?page=2');
  });

  test('an empty list is an empty page, and a truncated read says so', () => {
    expect(signInActivityPage('ann', found([]), 0)).toMatchObject({ rows: [], total: 0, from: 0, to: 0, truncated: false });
    expect(signInActivityPage('ann', found([], true), 0).truncated).toBe(true);
  });
});

describe('views/profile-sign-in-activity.ejs', () => {
  const render = (data: object): Promise<string> => ejs.renderFile(path.join(__dirname, '..', '..', '..', 'views', 'profile-sign-in-activity.ejs'), data,
    { includer: (o: string) => (o === 'header' || o === 'footer' ? { template: '' } : undefined) });

  test('shows each row, escapes what the log holds, and says when the list may be short', async () => {
    const page = signInActivityPage('ann', found([entry({ eventType: 'token-mint', metadata: { name: '<script>x</script>' } })], true), 0);
    const html = await render({ ...page, title: 'Recent sign-in activity' });
    const doc = new JSDOM(html).window.document;
    expect(doc.querySelectorAll('tbody tr')).toHaveLength(1);
    expect(doc.querySelector('script')).toBeNull();
    expect(doc.body.textContent).toContain('created an agent token');
    expect(doc.querySelector('[data-truncated]')).not.toBeNull();
  });
});
