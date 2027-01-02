/**
 * The link graph reads links with the parser's own pattern (#3544).
 *
 * Referring Pages and App Health read the graph. A private copy of the link
 * pattern left out the comma, so `[2,582,024 BCE]` was never recorded and the
 * page it names looked unlinked. Every test runs twice: a full rebuild
 * (`buildLinkGraph`, run at start) and a save (`updatePageInLinkGraph`), which
 * must record the same links.
 */

import RenderingManager from '../RenderingManager';

// The global setup swaps in a simple matcher; the comma-free spelling needs the real one.
vi.unmock('../../utils/PageNameMatcher');

type Pages = Record<string, string>;
type Graph = Record<string, string[]>;

function engineWith(pages: Pages) {
  const pageManager = {
    isSharedIndexable: vi.fn(() => true),
    getAllPages: vi.fn(async () => Object.keys(pages)),
    getPage: vi.fn(async (name: string) => (name in pages ? { title: name, content: pages[name] } : null))
  };
  return {
    log: vi.fn(),
    getManager: vi.fn((name: string) => {
      if (name === 'PageManager') return pageManager;
      if (name === 'ConfigurationManager') {
        // The shipped default for camel-case-links is on; a name written without punctuation finds its page.
        return {
          getProperty: vi.fn((key: string, d: unknown) => (key === 'ngdpbase.translator-reader.camel-case-links' ? true : d)),
          getBaseURL: () => 'http://localhost:3000'
        };
      }
      return null;
    }),
    getConfig: vi.fn().mockReturnValue({ get: vi.fn().mockReturnValue({ wiki: { pagesDir: './pages' } }) })
  };
}

/** The graph after a full rebuild of `pages`. */
async function graphByRebuild(pages: Pages): Promise<Graph> {
  const manager = new RenderingManager(engineWith(pages));
  await manager.initialize();
  return manager.getLinkGraph();
}

/** The graph after the same pages are each saved, on a wiki that knows their names. */
async function graphBySave(pages: Pages): Promise<Graph> {
  const blank: Pages = Object.fromEntries(Object.keys(pages).map((name) => [name, '']));
  const manager = new RenderingManager(engineWith(blank));
  await manager.initialize();
  for (const [name, content] of Object.entries(pages)) {
    manager.updatePageInLinkGraph(name, content);
  }
  return manager.getLinkGraph();
}

describe.each([
  ['a full rebuild', graphByRebuild],
  ['a save', graphBySave]
])('link graph after %s (#3544)', (_label, graphOf) => {
  test('a link to a page with commas in its name lists the linking page', async () => {
    const graph = await graphOf({
      'Pleistocene': 'See [2,582,024 BCE] and [the start|2,582,024 BCE].',
      '2,582,024 BCE': ''
    });
    expect(graph['2,582,024 BCE']).toEqual(['Pleistocene']);
  });

  test('a comma in the display text does not change the target', async () => {
    const graph = await graphOf({
      Holocene: 'See [label, with comma|9,701 BCE].',
      '9,701 BCE': ''
    });
    expect(graph['9,701 BCE']).toEqual(['Holocene']);
    expect(Object.keys(graph)).not.toContain('label, with comma');
  });

  test('a broken link to a missing page with a comma is recorded under that name', async () => {
    const graph = await graphOf({ Author: 'See [Missing, Page].' });
    expect(graph['Missing, Page']).toEqual(['Author']);
  });

  test('two pages that link to each other both list the other, one name with a comma', async () => {
    const graph = await graphOf({
      '9,701 BCE': 'Part of the [10th Millennium BCE].',
      '10th Millennium BCE': 'Includes [9701 BCE|9,701 BCE].'
    });
    expect(graph['10th Millennium BCE']).toContain('9,701 BCE');
    expect(graph['9,701 BCE']).toContain('10th Millennium BCE');
    expect(Object.keys(graph)).not.toContain('9701 BCE');
  });

  test('the comma-free spelling still finds the page with the comma', async () => {
    const graph = await graphOf({
      '2026 trip west': 'Stopped in [Ketchum ID].',
      'Sun Valley, ID': 'Next to [Ketchum, ID].',
      'Ketchum, ID': ''
    });
    expect(graph['Ketchum, ID']).toEqual(expect.arrayContaining(['2026 trip west', 'Sun Valley, ID']));
    expect(Object.keys(graph)).not.toContain('Ketchum ID');
  });

  test('a section fragment is not part of the page name, and the target is trimmed', async () => {
    const graph = await graphOf({
      Author: 'See [Page#slug], [Page#section=Some Heading] and [ Spaced ].',
      Page: '',
      Spaced: ''
    });
    expect(graph['Page']).toEqual(['Author']);
    expect(graph['Spaced']).toEqual(['Author']);
    expect(Object.keys(graph).filter((k) => k.includes('#') || k !== k.trim())).toEqual([]);
  });

  test('targets that are not shared pages stay out of the graph', async () => {
    const graph = await graphOf({
      Author: [
        '[{ATTACH src=\'a.pdf\'}]',
        '[{Image src=\'a|b\'}]',
        'Footnote[^1] and [^note]',
        '[mailto:someone@example.com]',
        '[#top]',
        '[Wikipedia:Comma]',
        '[label|Wikipedia:Comma]',
        '[default/Private title]',
        '[note|default/Private title]',
        '[ ]'
      ].join('\n')
    });
    const keys = Object.keys(graph).filter((k) => k !== 'Author');
    expect(keys).toEqual([]);
  });

  test('a shared page named like a vault link or a site reference is still a link to it', async () => {
    const graph = await graphOf({
      Author: 'See [default/Shared title] and [Note: Topic].',
      'default/Shared title': '',
      'Note: Topic': ''
    });
    expect(graph['default/Shared title']).toEqual(['Author']);
    expect(graph['Note: Topic']).toEqual(['Author']);
  });
});

describe('the save and the rebuild agree (#3544)', () => {
  test('both paths record the same links for the same content', async () => {
    const pages: Pages = {
      Author: [
        'See [2,582,024 BCE], [Missing, Page], [Page#slug], [label|Ketchum ID], [Docs](Other Page),',
        '[{ATTACH}], [^1], [#top], [Wikipedia:X], [default/Vault title] and [ ].'
      ].join('\n'),
      '2,582,024 BCE': '',
      'Ketchum, ID': '',
      Page: '',
      'Other Page': ''
    };
    const sorted = (g: Graph) => Object.fromEntries(Object.entries(g).map(([k, v]) => [k, [...v].sort()]));
    expect(sorted(await graphBySave(pages))).toEqual(sorted(await graphByRebuild(pages)));
  });
});
