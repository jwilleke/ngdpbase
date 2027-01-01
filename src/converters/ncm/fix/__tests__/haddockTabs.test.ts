/**
 * #1344 — Haddock %%tabbedSection becomes [{Tabs}] / [{Tab}] blocks.
 */
import { describe, it, expect } from 'vitest';
import { haddockTabbedSection } from '../haddockTabbedSection.js';
import { FIX_STEPS, runFixes } from '../index.js';

const apply = (md: string) => haddockTabbedSection.apply(md);

describe('haddock-tabbed-section', () => {
  it.each([
    ['accordion', '%%accordion\n%%tab-A\nx\n/%\n/%'],
    ['pills', '%%pills\n%%tab-A\nx\n/%\n/%'],
    ['tabs', '%%tabs\n%%tab-A\nx\n/%\n/%']
  ])('names %s in the import report when that block is converted', (word, md) => {
    const change = runFixes(md, { steps: ['haddock-tabbed-section'] }).changes[0];
    expect(change.summary).toMatch(new RegExp(word, 'i'));
  });

  it('turns tab panes into Tab blocks inside a Tabs block', () => {
    const r = apply('Intro\n%%tabbedSection\n%%tab-Usage\nUse it.\n/%\n%%tab-Notes\nA note.\n\nMore.\n/%\n/%\nAfter');
    expect(r.content).toBe("Intro\n[{Tabs}]\n[{Tab name='Usage'}]\nUse it.\n[{/Tab}]\n[{Tab name='Notes'}]\nA note.\n\nMore.\n[{/Tab}]\n[{/Tabs}]\nAfter");
    expect(r.lines).toEqual([2, 3, 5, 6, 10, 11]);
  });

  it('keeps a nested style block inside a pane', () => {
    const r = apply('%%tabbedSection\n%%tab-A\n%%information\nHi\n/%\n/%\n/%');
    expect(r.content).toBe("[{Tabs}]\n[{Tab name='A'}]\n%%information\nHi\n/%\n[{/Tab}]\n[{/Tabs}]");
  });

  it('leaves an unbalanced block alone', () => {
    const md = '%%tabbedSection\n%%tab-A\ntext\n/%';
    expect(apply(md)).toEqual({ content: md, lines: [] });
  });

  it('leaves a block with no tab pane alone', () => {
    const md = '%%tabbedSection\njust text\n/%';
    expect(apply(md)).toEqual({ content: md, lines: [] });
  });

  it('never edits code', () => {
    const md = '```\n%%tabbedSection\n%%tab-A\nx\n/%\n/%\n```';
    expect(apply(md)).toEqual({ content: md, lines: [] });
  });

  it('is idempotent and registered', () => {
    const once = apply('%%tabbedSection\n%%tab-A\nx\n/%\n/%').content;
    expect(apply(once).lines).toEqual([]);
    expect(FIX_STEPS.map(s => s.id)).toContain('haddock-tabbed-section');
  });

  it('runs after bare closers are normalised', () => {
    const r = runFixes('%%tabbedSection\n%%tab-A\nx\n%%\n%%');
    expect(r.content).toBe("[{Tabs}]\n[{Tab name='A'}]\nx\n[{/Tab}]\n[{/Tabs}]");
  });

  it('scans an unbalanced page in linear time (#3520)', () => {
    const md = '%%tabbedSection\n%%tab-A\n'.repeat(20000);
    const start = Date.now();
    const r = apply(md);
    expect(Date.now() - start).toBeLessThan(1000);
    expect(r).toEqual({ content: md, lines: [] });
  });

  it('still converts a balanced block that follows an unclosed opener', () => {
    const r = apply('%%tabbedSection\nx\n%%tabbedSection\n%%tab-A\ny\n/%\n/%');
    expect(r.content).toBe("%%tabbedSection\nx\n[{Tabs}]\n[{Tab name='A'}]\ny\n[{/Tab}]\n[{/Tabs}]");
  });
});

describe('haddock tabs, pills and accordion (#1344)', () => {
  const panes = '\n%%tab-A\nx\n/%\n%%tab-B\ny\n/%\n/%';
  const out = (open: string) => `${open}\n[{Tab name='A'}]\nx\n[{/Tab}]\n[{Tab name='B'}]\ny\n[{/Tab}]\n[{/Tabs}]`;

  it.each([
    ['%%tabs', '[{Tabs}]'],
    ['%%tabbedAccordion', '[{Tabs}]'],
    ['%%tabbed-accordion', '[{Tabs}]'],
    ['%%pills', "[{Tabs style='pills'}]"],
    ['%%pillsAccordion', "[{Tabs style='pills'}]"],
    ['%%leftAccordion-info', "[{Tabs style='pills'}]"],
    ['%%right-accordion', "[{Tabs style='pills'}]"],
    ['%%accordion', "[{Tabs mode='accordion'}]"],
    ['%%accordion-danger', "[{Tabs mode='accordion'}]"],
    ['%%accordion-closed', "[{Tabs mode='accordion' closed='true'}]"],
    ['%%accordion-success-close', "[{Tabs mode='accordion' closed='true'}]"]
  ])('maps %s', (opener, tabs) => {
    expect(apply(opener + panes).content).toBe(out(tabs));
  });

  it('leaves other classes and unknown accordion suffixes alone', () => {
    for (const opener of ['%%tabsX', '%%accordion-bogus', '%%accordionish']) {
      const md = opener + panes;
      expect(apply(md)).toEqual({ content: md, lines: [] });
    }
  });

  it('runs after bare closers are normalised', () => {
    expect(runFixes('%%accordion\n%%tab-A\nx\n%%\n%%').content)
      .toBe("[{Tabs mode='accordion'}]\n[{Tab name='A'}]\nx\n[{/Tab}]\n[{/Tabs}]");
  });
});
