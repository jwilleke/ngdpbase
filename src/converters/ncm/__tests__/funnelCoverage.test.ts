/**
 * #1126 — every ingestion path goes through NCM, provably.
 *
 * The spec's central claim — "any path that produces page content emits NCM"
 * — was prose until now. Same shape as the #1120 audit-emitter and #1000
 * showdown-guard scans: enumerate the content-producing entry points and
 * fail the build when one of them stops referencing the normalizer, or when
 * a transfer adopter drops the footnote funnel.
 *
 * The enumeration is DELIBERATE, not discovered: a brand-new ingestion path
 * will not appear here by itself — adding one means adding it to this list,
 * which is exactly the review moment the funnel needs. The editor /save path
 * is deliberately absent from the NCM conversion: an ordinary save runs only
 * the #1332 steps safe on save, at PageManager's door, and tells the author.
 *
 * #1332: the convert paths reach NCM through PageManager.convertPageToNcm,
 * never by calling the normalizer or the fix module themselves.
 */
import { readFileSync } from 'fs';
import path from 'path';

const ROOT = process.cwd();
const read = (rel: string) => readFileSync(path.join(ROOT, rel), 'utf8');

/** Extract the body of one method/function from a source string, crudely but stably. */
function region(source: string, startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  expect(start, `marker not found: ${startMarker}`).toBeGreaterThan(-1);
  const end = source.indexOf(endMarker, start);
  expect(end, `end marker not found after ${startMarker}: ${endMarker}`).toBeGreaterThan(start);
  return source.slice(start, end);
}

describe('#1126 the NCM funnel covers every ingestion path', () => {
  const wikiRoutes = read('src/routes/WikiRoutes.ts');
  const importManager = read('src/managers/ImportManager.ts');
  const mcpServer = read('mcp-server.ts');
  const pageManager = read('src/managers/PageManager.ts');

  // #1979: the converters run as ICE shims; the folder import runs the shim,
  // and the shim calls the normalizer.
  test('ImportManager.importPages normalizes registered text formats, through the converter shims', () => {
    expect(region(importManager, 'async importSinglePage(', '\n  async ')).toContain('convertChain(');
    expect(read('src/ice/converterShim.ts')).toMatch(/normalizeToNcm\(text, formatId/);
  });

  test('the ICE pages receiver runs the fix steps and saves through PageManager (#1979)', () => {
    const pages = region(importManager, 'private pagesReceiver(', '\n  private ');
    expect(pages).toContain('this.applyFixSteps(');
    expect(pages).toContain('this.createPageThroughPipeline(');
    expect(pages).not.toContain('fs.writeFile');
  });

  test('URL import normalizes and saves through PageManager, never a raw file write (#1337)', () => {
    const url = region(importManager, 'async importFromUrl(', '\n  async ');
    expect(url).toMatch(/normalizeToNcm\(html, 'html'/);
    expect(url).toContain('this.createPageThroughPipeline(');
    expect(url).not.toContain('fs.writeFile');
  });

  test('both import paths run the fix steps through PageManager (#1332)', () => {
    const file = region(importManager, 'async importSinglePage(', '\n  async ');
    const url = region(importManager, 'async importFromUrl(', '\n  async ');
    expect(file).toContain('this.applyFixSteps(');
    expect(url).toContain('this.applyFixSteps(');
    expect(region(importManager, 'private applyFixSteps(', '\n  }\n')).toContain('normalizePageContent(body)');
    expect(importManager).not.toContain('converters/ncm/fix');
  });

  test('agent ingest (POST /api/page/ingest) normalizes', () => {
    const ingest = region(wikiRoutes, 'async ingestPageMarkdown(', '\n  async ');
    expect(ingest).toContain('convertPageToNcm(');
  });

  test('the convert endpoints normalize', () => {
    const preview = region(wikiRoutes, 'async adminConvertPreview(', '\n  async ');
    const execute = region(wikiRoutes, 'async adminConvertExecute(', '\n  async ');
    expect(preview).toContain('convertPageToNcm(');
    expect(execute).toContain('convertPageToNcm(');
  });

  test('the MCP server normalizes create and update', () => {
    expect(mcpServer.match(/pageManager\.convertPageToNcm\(/g)).toHaveLength(2);
  });

  test('PageManager.convertPageToNcm runs the fix steps and the normalizer', () => {
    const convert = region(pageManager, '  convertPageToNcm(raw: string, options: PageConvertOptions = {})', '\n  }\n');
    expect(convert).toContain('this.normalizePageContent(parsed.content)');
    expect(convert).toContain('normalizeExistingPageToNcm(');
  });

  // 2026-09-12 decision: conversion lives in the NCM funnel only. An ordinary
  // save writes what was typed — no fix steps, no normalizer (#1333: saves stay fast).
  test('a save never converts page text (#1332)', () => {
    const save = region(pageManager, '  async savePage(', '\n  }\n');
    expect(save).not.toContain('normalizePageContent(');
    expect(save).not.toContain('runFixes(');
    expect(save).not.toContain('normalizeExistingPageToNcm(');
  });

  test('no route or MCP tool calls the normalizer or the fix module directly (#1332)', () => {
    for (const source of [wikiRoutes, mcpServer]) {
      expect(source).not.toMatch(/normalizeExistingPageToNcm\(/);
      expect(source).not.toContain('converters/ncm/fix');
    }
  });
});

describe('#1486 one NCM door: every path takes the same writing half', () => {
  const wikiRoutes = read('src/routes/WikiRoutes.ts');
  const importManager = read('src/managers/ImportManager.ts');
  const mcpServer = read('mcp-server.ts');
  const pageManager = read('src/managers/PageManager.ts');
  const footnoteManager = read('src/managers/FootnoteManager.ts');
  const attachmentManager = read('src/managers/AttachmentManager.ts');

  test('FootnoteManager owns the footnote transfer, AttachmentManager the image localization', () => {
    expect(footnoteManager).toContain('async transferFromContent(');
    expect(attachmentManager).toContain('async localizeRemoteImages(');
  });

  test('PageManager.completeNcmConversion reaches both', () => {
    const door = region(pageManager, '  async completeNcmConversion(', '\n  }\n');
    expect(door).toContain('.transferFromContent(');
    expect(door).toContain('.localizeRemoteImages(');
  });

  test('convert preview and apply, ingest, both MCP writes and import all go through it', () => {
    expect(region(wikiRoutes, 'async adminConvertPreview(', '\n  async ')).toContain('completeNcmConversion(');
    expect(region(wikiRoutes, 'async adminConvertExecute(', '\n  async ')).toContain('completeNcmConversion(');
    expect(region(wikiRoutes, 'async ingestPageMarkdown(', '\n  async ')).toContain('completeNcmConversion(');
    expect(mcpServer.match(/pageManager\.completeNcmConversion\(/g)).toHaveLength(2);
    expect(region(importManager, 'async importSinglePage(', '\n  async ')).toContain('completeNcmConversion(');
    expect(region(importManager, 'private pagesReceiver(', '\n  private ')).toContain('completeNcmConversion(');
  });

  test('no path reaches around the door to a side effect', () => {
    for (const source of [wikiRoutes, mcpServer, importManager]) {
      expect(source).not.toContain('transferFromContent(');
      expect(source).not.toContain('localizeNcmImages(');
      expect(source).not.toContain('localizeRemoteImages(');
    }
  });

  test('no second extraction loop grew outside the manager', () => {
    // extractFootnoteDefs may be called by FootnoteManager and by tests —
    // a route or import path calling it directly would be a second owner.
    expect(wikiRoutes).not.toContain('extractFootnoteDefs');
    expect(importManager).not.toContain('extractFootnoteDefs');
  });
});
