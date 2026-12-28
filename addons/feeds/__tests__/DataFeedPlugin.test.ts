/**
 * Unit tests for the [DataFeed] plugin (#685 slice 7).
 *
 * @jest-environment node
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { createDataFeedPlugin } from '../src/DataFeedPlugin';
import logger from '../../../dist/src/utils/logger.js';
import { asExecuted } from '../../../dist/src/test-support/plugins.js';
import type { NormalizedRecord } from '../src/types';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mapScript = (): string => fs.readFileSync(path.join(__dirname, '../public/js/datafeed-map.js'), 'utf8');

// #1813: the plugin reports through the logger register() hands it.
const DataFeedPlugin = asExecuted(createDataFeedPlugin(logger));

const recs: NormalizedRecord[] = [
  { sourceRecordId: 'a', fetchedAt: 'x', properties: { place: 'Ridgecrest', magnitude: 5.2 } },
  { sourceRecordId: 'b', fetchedAt: 'x', properties: { place: 'Aleutians', magnitude: 4.8 } },
  { sourceRecordId: 'c', fetchedAt: 'x', properties: { place: 'Hawaii', magnitude: 6.1 } }
];

const ctxWith = (records: NormalizedRecord[]) => ({
  engine: { getManager: (n: string) => (n === 'FeedManager' ? { getRecords: async () => records } : undefined) }
}) as never;

const exec = (params: Record<string, unknown>, records = recs) =>
  DataFeedPlugin.execute!(ctxWith(records), params) as Promise<string>;

describe('[DataFeed] plugin (#685)', () => {
  it('errors when source is missing', async () => {
    expect(await exec({})).toContain('source parameter is required');
  });

  it('errors when the feeds addon / FeedManager is absent', async () => {
    const ctx = { engine: { getManager: () => undefined } } as never;
    const out = await DataFeedPlugin.execute!(ctx, { source: 'x' });
    expect(out).toContain('feeds addon is not enabled');
  });

  it('reports an empty source', async () => {
    expect(await exec({ source: 'q' }, [])).toContain('No records are currently available');
  });

  it('renders a table with default columns (union of property keys)', async () => {
    const out = await exec({ source: 'q' });
    expect(out).toContain('<table');
    expect(out).toContain('<th>place</th>');
    expect(out).toContain('<th>magnitude</th>');
    expect(out).toContain('Ridgecrest');
    expect(out).toContain('6.1');
  });

  it('honours an explicit columns list', async () => {
    const out = await exec({ source: 'q', columns: 'place' });
    expect(out).toContain('<th>place</th>');
    expect(out).not.toContain('<th>magnitude</th>');
  });

  it('sorts by a column descending', async () => {
    const out = await exec({ source: 'q', columns: 'place,magnitude', sort: 'magnitude-desc' });
    expect(out.indexOf('Hawaii')).toBeLessThan(out.indexOf('Ridgecrest')); // 6.1 before 5.2
    expect(out.indexOf('Ridgecrest')).toBeLessThan(out.indexOf('Aleutians')); // 5.2 before 4.8
  });

  it('applies max', async () => {
    const out = await exec({ source: 'q', columns: 'place,magnitude', sort: 'magnitude-desc', max: '1' });
    expect(out).toContain('Hawaii');
    expect(out).not.toContain('Aleutians');
  });

  it('renders a list when format=list (name via recordName)', async () => {
    const out = await exec({ source: 'q', format: 'list' });
    expect(out).toContain('<ul class="feed-list">');
    expect(out).toContain('<li>Ridgecrest</li>');
  });

  it('escapes cell values (no raw HTML injection)', async () => {
    const out = await exec({ source: 'q', columns: 'place' }, [
      { sourceRecordId: 'x', fetchedAt: 'x', properties: { place: '<b>xss</b>' } }
    ]);
    expect(out).toContain('&lt;b&gt;xss&lt;/b&gt;');
    expect(out).not.toContain('<b>xss</b>');
  });

  const vona: NormalizedRecord[] = [
    { sourceRecordId: 'v1', fetchedAt: 'x', properties: { volcano: 'Kilauea', color: 'YELLOW', gvp: '332010' } },
    { sourceRecordId: 'v2', fetchedAt: 'x', properties: { volcano: 'Great Sitkin', color: 'ORANGE', gvp: '311120' } }
  ];

  it('badge= wraps listed columns in value-classed pills', async () => {
    const out = await exec({ source: 'q', columns: 'volcano,color', badge: 'color' }, vona);
    expect(out).toContain('<span class="feed-badge feed-badge--yellow">YELLOW</span>');
    expect(out).toContain('<span class="feed-badge feed-badge--orange">ORANGE</span>');
    expect(out).not.toContain('feed-badge feed-badge--kilauea'); // unlisted column untouched
  });

  it('badge= slugs multi-word values and escapes the text', async () => {
    const out = await exec({ source: 'q', columns: 'color', badge: 'color' }, [
      { sourceRecordId: 'x', fetchedAt: 'x', properties: { color: 'NOT <SET>' } }
    ]);
    expect(out).toContain('feed-badge--not-set');
    expect(out).toContain('NOT &lt;SET&gt;');
  });

  it('link= renders the column as an anchor from a :prop template (token-safe, no braces)', async () => {
    const out = await exec(
      { source: 'q', columns: 'volcano,color', link: 'volcano=https://volcano.si.edu/volcano.cfm?vn=:gvp' },
      vona
    );
    expect(out).toContain('<a href="https://volcano.si.edu/volcano.cfm?vn=332010" target="_blank" rel="noopener noreferrer">Kilauea</a>');
    expect(out).toContain('vn=311120');
  });

  it('link= does not treat the URL scheme colon as a placeholder', async () => {
    const out = await exec(
      { source: 'q', columns: 'volcano', link: 'volcano=https://x.test/v/:gvp' },
      vona
    );
    expect(out).toContain('href="https://x.test/v/332010"');
  });

  it('link= leaves the cell plain when a placeholder is unresolvable', async () => {
    const out = await exec(
      { source: 'q', columns: 'volcano', link: 'volcano=https://x.test/:missing' },
      vona
    );
    expect(out).not.toContain('<a ');
    expect(out).toContain('Kilauea');
  });

  it('#922: a bare :prop template uses a full-URL property verbatim (no double-encode)', async () => {
    const r = [{ sourceRecordId: 'a', fetchedAt: 'x', properties: { title: 'Etna', link: 'https://www.volcanodiscovery.com/volcanoes/today.html' } }];
    const out = await exec({ source: 'q', columns: 'title', link: 'title=:link' }, r);
    expect(out).toContain('<a href="https://www.volcanodiscovery.com/volcanoes/today.html" target="_blank" rel="noopener noreferrer">Etna</a>');
    expect(out).not.toContain('https%3A%2F%2F'); // not percent-encoded into a relative path
  });

  it('#922: an embedded :prop is still segment-encoded', async () => {
    const r = [{ sourceRecordId: 'a', fetchedAt: 'x', properties: { gvp: '123 456' } }];
    const out = await exec({ source: 'q', columns: 'gvp', link: 'gvp=https://x.test/v?vn=:gvp' }, r);
    expect(out).toContain('vn=123%20456');
  });

  it('#922: a bare :prop rejects an unsafe scheme (no javascript: href)', async () => {
    const r = [{ sourceRecordId: 'a', fetchedAt: 'x', properties: { title: 'X', link: 'javascript:alert(1)' } }];
    const out = await exec({ source: 'q', columns: 'title', link: 'title=:link' }, r);
    expect(out).not.toContain('javascript:');
    expect(out).not.toContain('<a '); // no link emitted at all
  });

  it('#922: a bare :prop with a missing value stays plain text', async () => {
    const r = [{ sourceRecordId: 'a', fetchedAt: 'x', properties: { title: 'X' } }];
    const out = await exec({ source: 'q', columns: 'title', link: 'title=:link' }, r);
    expect(out).not.toContain('<a ');
    expect(out).toContain('X');
  });

  it('badge and link compose (linked pill)', async () => {
    const out = await exec(
      { source: 'q', columns: 'color', badge: 'color', link: 'color=https://x.test/:gvp' },
      vona
    );
    expect(out).toContain('<a href="https://x.test/332010" target="_blank" rel="noopener noreferrer"><span class="feed-badge feed-badge--yellow">YELLOW</span></a>');
  });

  const hotspots: NormalizedRecord[] = [
    { sourceRecordId: 'h1', fetchedAt: 'x', properties: { latitude: 44.789, longitude: -1.225, frp: 65.2, confidence: 'h' } },
    { sourceRecordId: 'h2', fetchedAt: 'x', properties: { latitude: 68.615, longitude: 156.989, frp: 12.1, confidence: 'n' } },
    { sourceRecordId: 'h3', fetchedAt: 'x', properties: { latitude: 'not-a-number', longitude: -1.0, frp: 5, confidence: 'l' } }
  ];

  it('format=map renders a Leaflet container, vendored assets, and one point per valid record (geohazardwatch#162)', async () => {
    const out = await exec({ source: 'q', format: 'map', columns: 'frp,confidence' }, hotspots);
    expect(out).toContain('<div id="datafeed-map-');
    expect(out).toContain('/addons/feeds/vendor/leaflet/leaflet.css');
    expect(out).toContain('/addons/feeds/vendor/leaflet/leaflet.js');
    expect(out).toContain('"lat":44.789');
    expect(out).toContain('"lat":68.615');
  });

  it('format=map skips records with a non-numeric or missing lat/lon', async () => {
    const out = await exec({ source: 'q', format: 'map' }, hotspots);
    // h3 (invalid latitude) must be dropped — only h1 and h2 are mappable.
    expect(out.match(/"radius":/g)).toHaveLength(2);
  });

  it('format=map reports no mappable records rather than an empty map when all lat/lon are invalid', async () => {
    const out = await exec(
      { source: 'q', format: 'map' },
      [{ sourceRecordId: 'x', fetchedAt: 'x', properties: { latitude: 'nope', longitude: 'nope' } }]
    );
    expect(out).toContain('No mappable records are currently available');
  });

  it('format=map defaults lat/lon column names to latitude/longitude', async () => {
    const out = await exec({ source: 'q', format: 'map' }, hotspots);
    expect(out).toContain('"lat":44.789,"lon":-1.225');
  });

  it('format=map honours custom lat/lon column names', async () => {
    const custom = [{ sourceRecordId: 'x', fetchedAt: 'x', properties: { y: 10, x: 20 } }];
    const out = await exec({ source: 'q', format: 'map', lat: 'y', lon: 'x' }, custom);
    expect(out).toContain('"lat":10,"lon":20');
  });

  it('format=map sizeBy scales marker radius between records, largest FRP gets the largest radius', async () => {
    const out = await exec({ source: 'q', format: 'map', sizeBy: 'frp' }, hotspots);
    // h1 (frp 65.2, the max among valid points) should get max radius (20);
    // h2 (frp 12.1, the min among valid points) should get min radius (4).
    expect(out).toMatch(/"lat":44\.789,"lon":-1\.225,"radius":20/);
    expect(out).toMatch(/"lat":68\.615,"lon":156\.989,"radius":4/);
  });

  it('format=map without sizeBy uses a fixed radius for every point', async () => {
    const out = await exec({ source: 'q', format: 'map' }, hotspots);
    expect(out).toMatch(/"radius":6.*"radius":6/s);
  });

  it('format=map popup content is drawn from columns= and HTML-escaped', async () => {
    const xss = [{ sourceRecordId: 'x', fetchedAt: 'x', properties: { latitude: 1, longitude: 2, note: '<script>alert(1)</script>' } }];
    const out = await exec({ source: 'q', format: 'map', columns: 'note' }, xss);
    expect(out).toContain('&lt;script&gt;alert(1)&lt;/script');
    expect(out).not.toContain('<script>alert(1)</script>');
  });

  it('format=map defaults max to 500 (higher than table/list default of 20)', async () => {
    const many = Array.from({ length: 30 }, (_, i) => (
      { sourceRecordId: `p${i}`, fetchedAt: 'x', properties: { latitude: i, longitude: i } }
    ));
    const out = await exec({ source: 'q', format: 'map' }, many);
    expect(out).toContain('"lat":29,"lon":29'); // the 30th point survived — table/list's max=20 would have dropped it
  });

  it('format=map respects an explicit max override', async () => {
    const many = Array.from({ length: 30 }, (_, i) => (
      { sourceRecordId: `p${i}`, fetchedAt: 'x', properties: { latitude: i, longitude: i } }
    ));
    const out = await exec({ source: 'q', format: 'map', max: '5', sort: 'latitude-asc' }, many);
    expect(out).toContain('"lat":4,"lon":4');
    expect(out).not.toContain('"lat":5,"lon":5');
  });

  const activity: NormalizedRecord[] = [
    { sourceRecordId: 'p1', fetchedAt: 'x', properties: { title: 'Popocatépetl Volcano Volcanic Ash Advisory', summary: 'VAAC: WASHINGTON ... DTG: 20260724/1321Z' } },
    { sourceRecordId: 'p2', fetchedAt: 'x', properties: { title: 'Volcanoes Today, 24 Jul 2026', summary: 'Etna volcano, Fuego, Krakatau...' } },
    { sourceRecordId: 'p3', fetchedAt: 'x', properties: { title: 'Sheveluch Volcano Volcanic Ash Advisory', summary: 'VA ADVISORY\nVOLCANO: SHEVELUCH 300270' } }
  ];

  it('exclude= drops records whose column matches the pattern (geohazardwatch#159)', async () => {
    const out = await exec(
      { source: 'q', columns: 'title', exclude: 'summary~VAAC:|VA ADVISORY|DTG:' },
      activity
    );
    expect(out).not.toContain('Popocatépetl');
    expect(out).not.toContain('Sheveluch');
    expect(out).toContain('Volcanoes Today');
  });

  it('exclude= match is case-insensitive', async () => {
    const out = await exec(
      { source: 'q', columns: 'title', exclude: 'summary~vaac:' },
      activity
    );
    expect(out).not.toContain('Popocatépetl');
  });

  it('exclude= with no `~` separator is ignored (no filtering)', async () => {
    const out = await exec({ source: 'q', columns: 'title', exclude: 'summary VAAC' }, activity);
    expect(out).toContain('Popocatépetl');
    expect(out).toContain('Sheveluch');
    expect(out).toContain('Volcanoes Today');
  });

  it('exclude= with an invalid regex is ignored (no filtering, no throw)', async () => {
    const out = await exec({ source: 'q', columns: 'title', exclude: 'summary~(unclosed' }, activity);
    expect(out).toContain('Popocatépetl');
  });

  it('exclude= that matches every record still reports "no records"', async () => {
    const out = await exec({ source: 'q', exclude: 'summary~.' }, activity);
    expect(out).toContain('No records are currently available');
  });

  it('exclude= referencing a column absent from the record is a no-op match (record kept)', async () => {
    const out = await exec({ source: 'q', columns: 'title', exclude: 'nonexistent~anything' }, activity);
    expect(out).toContain('Popocatépetl');
    expect(out).toContain('Sheveluch');
    expect(out).toContain('Volcanoes Today');
  });

  // ── #963: empty-state copy ────────────────────────────────────────────────

  describe('empty-state copy (#963)', () => {
    it('never leaks the internal source id or bracket-debug style to a visitor', async () => {
      // The original read `[DataFeed: no records for feed 'tsunami-alerts']` on
      // a live public page. Both the brackets and the feed id were the defect.
      const out = await exec({ source: 'tsunami-alerts' }, []);
      expect(out).not.toContain('tsunami-alerts');
      expect(out).not.toContain('[DataFeed');
    });

    it('empty= replaces the default copy for a feed with no records', async () => {
      const out = await exec(
        { source: 'tsunami-alerts', empty: 'No tsunami messages are currently active for the US.' },
        []
      );
      expect(out).toContain('No tsunami messages are currently active for the US.');
      expect(out).not.toContain('No records are currently available');
    });

    it('empty= also covers format=map with nothing mappable', async () => {
      const out = await exec(
        { source: 'q', format: 'map', empty: 'Nothing to plot right now.' },
        [{ sourceRecordId: 'x', fetchedAt: 'x', properties: { latitude: 'nope', longitude: 'nope' } }]
      );
      expect(out).toContain('Nothing to plot right now.');
    });

    it('empty= is HTML-escaped like any other author-supplied value', async () => {
      const out = await exec({ source: 'q', empty: '<script>alert(1)</script>' }, []);
      expect(out).not.toContain('<script>');
      expect(out).toContain('&lt;script&gt;');
    });

    it('a blank or whitespace-only empty= falls back to the default copy', async () => {
      expect(await exec({ source: 'q', empty: '   ' }, [])).toContain('No records are currently available');
      expect(await exec({ source: 'q', empty: '' }, [])).toContain('No records are currently available');
    });

    // The two branches below are broken configuration, NOT empty states. If
    // empty= applied to them, a page could answer "No tsunami messages are
    // currently active" while the feeds addon was switched off entirely —
    // reading as a confirmed all-clear when nothing was ever checked.
    it('empty= does NOT mask a missing source param', async () => {
      const out = await exec({ empty: 'All clear.' }, []);
      expect(out).not.toContain('All clear.');
      expect(out).toContain('source parameter is required');
    });

    it('empty= does NOT mask a disabled feeds addon', async () => {
      const ctx = { engine: { getManager: () => undefined } } as never;
      const out = await DataFeedPlugin.execute!(ctx, { source: 'x', empty: 'All clear.' });
      expect(out).not.toContain('All clear.');
      expect(out).toContain('feeds addon is not enabled');
    });
  });
});

describe('[DataFeed] format=map writes no inline script (#3266, step 6 of #1733)', () => {
  const pts: NormalizedRecord[] = [
    { sourceRecordId: 'p1', fetchedAt: 'x', properties: { latitude: 44.789, longitude: -1.225, title: 'One' } },
    { sourceRecordId: 'p2', fetchedAt: 'x', properties: { latitude: 68.615, longitude: 156.989, title: 'Two' } }
  ];
  const hostile: NormalizedRecord[] = [
    {
      sourceRecordId: 'x', fetchedAt: 'x',
      properties: {
        latitude: 1, longitude: 2,
        title: '<img src=x onerror=alert(1)>',
        description: '</script><img src=x onerror=alert(2)>'
      }
    }
  ];
  const renderMap = (params: Record<string, unknown> = {}, records = pts) =>
    exec({ source: 'q', format: 'map', ...params }, records);
  const doc = (html: string) => new JSDOM(`<!doctype html><body>${html}</body>`).window.document;

  interface Call { fn: string; args: unknown[] }
  /** A page holding `html` with a Leaflet stub recording its calls; `lReady=false` leaves `L` undefined. */
  function openPage(html: string, { runs = 1, lReady = true } = {}) {
    const dom = new JSDOM(`<!doctype html><body>${html}</body>`, { runScripts: 'outside-only', url: 'http://localhost/' });
    const w = dom.window as unknown as Record<string, unknown>;
    const calls: Call[] = [];
    const timers: Array<() => void> = [];
    w.setTimeout = (fn: () => void) => { timers.push(fn); return timers.length; };
    const stub = {
      map: (id: string) => {
        calls.push({ fn: 'map', args: [id] });
        const m = { setView: (...a: unknown[]) => { calls.push({ fn: 'setView', args: a }); return m; } };
        return m;
      },
      tileLayer: (...a: unknown[]) => { calls.push({ fn: 'tileLayer', args: a }); return { addTo: () => undefined }; },
      circleMarker: (...a: unknown[]) => {
        calls.push({ fn: 'circleMarker', args: a });
        const mk = {
          bindPopup: (...b: unknown[]) => { calls.push({ fn: 'bindPopup', args: b }); return mk; },
          addTo: () => mk
        };
        return mk;
      }
    };
    if (lReady) w.L = stub;
    for (let i = 0; i < runs; i++) dom.window.eval(mapScript());
    return { dom, calls, timers, give: () => { w.L = stub; } };
  }
  const of = (calls: Call[], fn: string) => calls.filter(c => c.fn === fn);

  it('(a) has no inline script body, one data block and one datafeed-map.js tag', async () => {
    const scripts = [...doc(await renderMap()).querySelectorAll('script')];
    const inline = scripts.filter(t => !t.hasAttribute('src') && t.getAttribute('type') !== 'application/json');
    expect(inline).toEqual([]);
    expect(scripts.filter(t => t.getAttribute('type') === 'application/json' && t.classList.contains('datafeed-map-data'))).toHaveLength(1);
    expect(scripts.filter(t => /datafeed-map\.js$/i.test(t.getAttribute('src') ?? ''))).toHaveLength(1);
    const srcs = scripts.map(t => t.getAttribute('src')).filter(Boolean) as string[];
    expect(srcs[0]).toMatch(/leaflet\.js$/);
    expect(srcs[1]).toMatch(/datafeed-map\.js$/);
  });

  it('(b) the data block parses as the points, and record text cannot close it early', async () => {
    const d = doc(await renderMap({ columns: 'title,description' }, hostile));
    const blocks = d.querySelectorAll('script.datafeed-map-data');
    expect(blocks).toHaveLength(1);
    const data = JSON.parse(blocks[0].textContent ?? '') as Array<{ lat: number; lon: number; radius: number; popup: string }>;
    expect(data).toHaveLength(1);
    expect(data[0].lat).toBe(1);
    expect(data[0].lon).toBe(2);
    expect(data[0].popup).toContain('&lt;/script&gt;');
    expect(d.querySelectorAll('img')).toHaveLength(0);
    const plain = JSON.parse(doc(await renderMap()).querySelector('script.datafeed-map-data')!.textContent ?? '') as unknown[];
    expect(plain).toHaveLength(2);
  });

  it('(c) writes centre and zoom as numbers in the attributes', async () => {
    const el = doc(await renderMap({ lat0: '12.5', lon0: '-45', zoom: '6' })).querySelector('[data-datafeed-map]')!;
    expect(el.getAttribute('data-center-lat')).toBe('12.5');
    expect(el.getAttribute('data-center-lon')).toBe('-45');
    expect(el.getAttribute('data-zoom')).toBe('6');
    const dflt = doc(await renderMap()).querySelector('[data-datafeed-map]')!;
    expect(dflt.getAttribute('data-center-lat')).toBe('20');
    expect(dflt.getAttribute('data-center-lon')).toBe('0');
    expect(dflt.getAttribute('data-zoom')).toBe('2');
    const bad = doc(await renderMap({ lat0: '"><b>' })).querySelector('[data-datafeed-map]')!;
    expect(bad.getAttribute('data-center-lat')).toBe('20');
  });

  it('(d) draws the map: setView gets centre and zoom, one marker per point with radius and popup', async () => {
    const { calls, dom } = openPage(await renderMap({ lat0: '12.5', lon0: '-45', zoom: '6', sizeBy: 'none' }));
    const id = dom.window.document.querySelector('[data-datafeed-map]')!.id;
    expect(of(calls, 'map')[0].args).toEqual([id]);
    expect(of(calls, 'setView')[0].args).toEqual([[12.5, -45], 6]);
    expect(of(calls, 'tileLayer')).toHaveLength(1);
    const markers = of(calls, 'circleMarker');
    expect(markers).toHaveLength(2);
    expect(markers.map(m => m.args[0])).toEqual(expect.arrayContaining([[44.789, -1.225], [68.615, 156.989]]));
    expect(markers.every(m => (m.args[1] as { radius: number }).radius === 6)).toBe(true);
    const popups = of(calls, 'bindPopup');
    expect(popups).toHaveLength(2);
    expect(popups.map(p => String(p.args[0])).join()).toContain('One');
  });

  it('(d) waits for L when it is not there yet, then draws', async () => {
    const { calls, timers, give } = openPage(await renderMap(), { lReady: false });
    expect(calls).toEqual([]);
    expect(timers.length).toBeGreaterThan(0);
    timers.shift()();
    expect(calls).toEqual([]);
    expect(timers.length).toBeGreaterThan(0);
    give();
    timers.shift()();
    expect(of(calls, 'circleMarker')).toHaveLength(2);
  });

  it('popups stay safe: an <img onerror> in a title or description does not become an element', async () => {
    const html = await renderMap({ columns: 'title,description' }, hostile);
    expect(html).not.toContain('<img');
    const { calls, dom } = openPage(html);
    const popup = String(of(calls, 'bindPopup')[0].args[0]);
    const host = dom.window.document.createElement('div');
    host.innerHTML = popup;
    expect(host.querySelectorAll('img')).toHaveLength(0);
    expect(host.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(dom.window.document.querySelectorAll('img')).toHaveLength(0);
  });

  it('(e) running the file twice binds once', async () => {
    const { calls } = openPage(await renderMap(), { runs: 2 });
    expect(of(calls, 'map')).toHaveLength(1);
    expect(of(calls, 'circleMarker')).toHaveLength(2);
  });

  it('(e) two maps on one page each get their own points', async () => {
    const a = await renderMap({}, pts);
    const b = await renderMap({}, [pts[0]]);
    const { calls } = openPage(a + b);
    expect(of(calls, 'map')).toHaveLength(2);
    expect(of(calls, 'map')[0].args[0]).not.toEqual(of(calls, 'map')[1].args[0]);
    expect(of(calls, 'circleMarker')).toHaveLength(3);
  });
});
