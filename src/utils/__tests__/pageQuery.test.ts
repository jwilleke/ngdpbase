/**
 * pageQuery tests (#3001): the no-code page queries behind [{Stat}], [{List}]
 * and [{DataTable}]. Every query starts from what the viewer may open
 * (PageManager.listPagesFor, the door IndexPlugin uses) and filters that.
 */
import { hasPageQuery, isWithheldField, queryPages, sortPages } from '../pageQuery';
import { build, VIEWER } from '../../test-support/pageDataContext';
import { TEST_FORMATTERS } from '../../test-support/plugins';

const names = async (params: Record<string, string>, options = {}) => {
  const { context } = build(options);
  const result = await queryPages(context, params);
  if (!result.ok) throw new Error(result.error);
  return result.pages.map((p) => p.name);
};

describe('hasPageQuery', () => {
  test('true for tag, category or where; false for anything else', () => {
    expect(hasPageQuery({ tag: 'ops' })).toBe(true);
    expect(hasPageQuery({ category: 'Notes' })).toBe(true);
    expect(hasPageQuery({ where: 'status=open' })).toBe(true);
    expect(hasPageQuery({ label: 'x', sort: 'title' })).toBe(false);
    expect(hasPageQuery({ tag: '' })).toBe(false);
  });
});

describe('queryPages: what the viewer may open', () => {
  test('lists through listPagesFor for the viewer with the view action', async () => {
    const { context, calls } = build();
    await queryPages(context, { tag: 'ops' });
    expect(calls.listed).toEqual([{ subject: VIEWER, action: 'view' }]);
  });

  test('a page the viewer may not open is never returned, and its metadata is never read', async () => {
    const { context, calls } = build();
    const result = await queryPages(context, { tag: 'ops' });
    expect(result.ok && result.pages.map((p) => p.name)).toEqual(['Alpha', 'Gamma']);
    expect(calls.metadataFor).not.toContain('Secret');
  });

  test('with no filter every page the viewer may open is returned, and no metadata is read', async () => {
    const { context, calls } = build();
    const result = await queryPages(context, {});
    expect(result.ok && result.pages.map((p) => p.name)).toEqual(['Alpha', 'Beta', 'Gamma']);
    expect(calls.metadataFor).toEqual([]);
  });

  test('withMetadata reads the metadata of the pages even with no filter', async () => {
    const { context } = build();
    const result = await queryPages(context, {}, { withMetadata: true });
    expect(result.ok && result.pages[0]?.metadata?.['author']).toBe('jim');
  });

  test('a page carries its title from the metadata, else its name', async () => {
    const { context } = build({ wiki: { 'vaults/jim/default/Diary': { title: 'Diary' }, Bare: {} } });
    const result = await queryPages(context, {}, { withMetadata: true });
    expect(result.ok && result.pages.map((p) => [p.name, p.title])).toEqual([['Bare', 'Bare'], ['vaults/jim/default/Diary', 'Diary']]);
  });
});

describe('queryPages: tag', () => {
  test('matches user-keywords, case-insensitively', async () => {
    expect(await names({ tag: 'WEEKLY' })).toEqual(['Alpha']);
  });

  test('matches system-keywords', async () => {
    expect(await names({ tag: 'capture' })).toEqual(['Beta']);
  });

  test('a comma list matches a page that has any of them', async () => {
    expect(await names({ tag: 'weekly, capture' })).toEqual(['Alpha', 'Beta']);
  });

  test('a tag no page has gives an empty list, not an error', async () => {
    expect(await names({ tag: 'nothing-has-this' })).toEqual([]);
  });
});

describe('queryPages: category', () => {
  test('matches category and system-category, case-insensitively', async () => {
    expect(await names({ category: 'notes' })).toEqual(['Alpha', 'Gamma']);
    expect(await names({ category: 'GENERAL' })).toEqual(['Beta']);
  });
});

describe('queryPages: where', () => {
  test('key=value matches a frontmatter field, case-insensitively', async () => {
    expect(await names({ where: 'status=OPEN' })).toEqual(['Alpha', 'Gamma']);
  });

  test('every clause must match', async () => {
    expect(await names({ where: 'status=open, author=jim, priority=2' })).toEqual(['Alpha']);
  });

  test('a list field matches when one of its elements does', async () => {
    expect(await names({ where: 'owner=gus' })).toEqual(['Beta']);
  });

  test('a page without the field does not match', async () => {
    expect(await names({ where: 'owner=nobody' })).toEqual([]);
  });

  test('tag, category and where together all apply', async () => {
    expect(await names({ tag: 'ops', category: 'Notes', where: 'status=open' })).toEqual(['Alpha', 'Gamma']);
    expect(await names({ tag: 'weekly', where: 'status=closed' })).toEqual([]);
  });

  test('a clause with no = is an error that says how to write it', async () => {
    const { context } = build();
    const result = await queryPages(context, { where: 'status' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("'status'");
      expect(result.error).toContain('key=value');
    }
  });
});

describe('queryPages: where never reads a withheld field', () => {
  test.each(['acl', 'audience', 'secret', 'password', 'api-token', 'ACL'])('where=%s=... is refused, not matched', async (key) => {
    const { context, calls } = build();
    const result = await queryPages(context, { where: `${key}=secret-acl-text` });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('cannot be used');
      expect(result.error).toContain('access rules or secrets');
    }
    expect(calls.metadataFor).toEqual([]);
  });

  test('a withheld clause among good ones refuses the whole query, so no page counts leak', async () => {
    const { context } = build();
    const result = await queryPages(context, { where: 'status=open, acl=secret-acl-text' });
    expect(result.ok).toBe(false);
  });

  test('the key in the error is escaped', async () => {
    const { context } = build();
    const result = await queryPages(context, { where: 'secret<img src=x onerror=alert(1)>=1' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).not.toContain('<img');
      expect(result.error).toContain('&lt;img');
    }
  });

  test('isWithheldField is true for access and secret names, false for ordinary ones', () => {
    expect(['acl', 'Audience', 'client-secret', 'accessLevel'].every(isWithheldField)).toBe(true);
    expect(['status', 'owner', 'title', 'tags'].some(isWithheldField)).toBe(false);
  });

  test('a key that is on the object prototype matches nothing, not every page', async () => {
    expect(await names({ where: 'toString=x' })).toEqual([]);
    expect(await names({ where: 'constructor=x' })).toEqual([]);
  });
});

describe('queryPages: failures', () => {
  test('without a PageManager it says so and what to do', async () => {
    const { context } = build({ noPageManager: true });
    const result = await queryPages(context, { tag: 'ops' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('PageManager');
  });

  test('without a requester it refuses rather than listing for nobody', async () => {
    const { context, calls } = build({ userContext: undefined });
    const result = await queryPages(context, { tag: 'ops' });
    expect(result.ok).toBe(false);
    expect(calls.listed).toEqual([]);
  });

  test('a page whose metadata cannot be read is left out, the others stay', async () => {
    const { context } = build({ failMetadataFor: ['Alpha'] });
    const result = await queryPages(context, { tag: 'ops' });
    expect(result.ok && result.pages.map((p) => p.name)).toEqual(['Gamma']);
  });
});

describe('sortPages', () => {
  const pages = async () => {
    const { context } = build();
    const result = await queryPages(context, {}, { withMetadata: true });
    if (!result.ok) throw new Error(result.error);
    return result.pages;
  };

  test('title is the default, ascending, case-insensitive', async () => {
    expect(sortPages(TEST_FORMATTERS, await pages(), undefined).map((p) => p.name)).toEqual(['Alpha', 'Beta', 'Gamma']);
  });

  test('title-desc reverses it', async () => {
    expect(sortPages(TEST_FORMATTERS, await pages(), 'title-desc').map((p) => p.name)).toEqual(['Gamma', 'Beta', 'Alpha']);
  });

  test('modified-desc puts the most recent first, modified-asc the oldest', async () => {
    expect(sortPages(TEST_FORMATTERS, await pages(), 'modified-desc').map((p) => p.name)).toEqual(['Beta', 'Gamma', 'Alpha']);
    expect(sortPages(TEST_FORMATTERS, await pages(), 'modified-asc').map((p) => p.name)).toEqual(['Alpha', 'Gamma', 'Beta']);
  });

  test('created-desc sorts on the creation time', async () => {
    expect(sortPages(TEST_FORMATTERS, await pages(), 'created-desc').map((p) => p.name)).toEqual(['Gamma', 'Beta', 'Alpha']);
  });

  test('desc keeps pages with equal or missing times in A to Z order', async () => {
    const { context } = build({ wiki: { Zed: { title: 'Zed' }, Amy: { title: 'Amy' }, Mia: { title: 'Mia', lastModified: '2026-01-01T00:00:00.000Z' } } });
    const result = await queryPages(context, {}, { withMetadata: true });
    if (!result.ok) throw new Error(result.error);
    expect(sortPages(TEST_FORMATTERS, result.pages, 'modified-desc').map((p) => p.name)).toEqual(['Mia', 'Amy', 'Zed']);
    expect(sortPages(TEST_FORMATTERS, result.pages, 'modified-asc').map((p) => p.name)).toEqual(['Amy', 'Zed', 'Mia']);
    expect(sortPages(TEST_FORMATTERS, result.pages, 'created-desc').map((p) => p.name)).toEqual(['Amy', 'Mia', 'Zed']);
  });

  test('an unknown sort falls back to title', async () => {
    expect(sortPages(TEST_FORMATTERS, await pages(), 'bogus').map((p) => p.name)).toEqual(['Alpha', 'Beta', 'Gamma']);
  });

  test('does not change the array it was given', async () => {
    const input = await pages();
    const before = input.map((p) => p.name);
    sortPages(TEST_FORMATTERS, input, 'title-desc');
    expect(input.map((p) => p.name)).toEqual(before);
  });
});
