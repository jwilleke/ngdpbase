/**
 * #3167 — the MCP create and update tools run the JSPWiki source steps only
 * for format: 'jspwiki'. mcp-server.ts starts on import, so its two methods
 * are compiled here on their own and run against a real PageManager conversion.
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import matter from 'gray-matter';
import ts from 'typescript';
import PageManager from '../../../managers/PageManager';
import { sourceFormatError } from '../jspwikiSource';

function setup() {
  const pm = new PageManager({ getManager: () => null });
  let saved: { content: string; metadata: Record<string, unknown> } | null = null;
  const pageManager = {
    pageExists: (_name: string, ctx: string) => ctx === 'read page' && updating,
    getPage: async () => ({
      content: saved?.content ?? 'old',
      metadata: saved?.metadata ?? { title: 'Target', uuid: 'u', importedFrom: 'jspwiki' }
    }),
    convertPageToNcm: (raw: string, options?: Parameters<PageManager['convertPageToNcm']>[1]) => pm.convertPageToNcm(raw, options),
    completeNcmConversion: async (content: string) => ({ content, warnings: [] }),
    savePage: vi.fn(async (name: string, content: string, metadata: Record<string, unknown>) => {
      saved = { content, metadata };
      return { name };
    })
  };
  let updating = false;
  const wikiEngine = {
    getPageManager: () => pageManager,
    getManager: () => ({ generateValidMetadata: (title: string) => ({ title, uuid: 'u' }) })
  };
  const source = fs.readFileSync(path.resolve(process.cwd(), 'mcp-server.ts'), 'utf8');
  const start = source.indexOf('  private async createPage(args: CreatePageArgs) {');
  const deleteAt = source.indexOf('private async deletePage(');
  expect(start).toBeGreaterThan(-1);
  expect(deleteAt).toBeGreaterThan(start);
  const methods = source.slice(start, deleteAt);
  const js = ts.transpileModule('class Server {\n' + methods + '\n}\nServer;', {
    compilerOptions: { target: ts.ScriptTarget.ES2022 }
  }).outputText;
  const Server = vm.runInNewContext(js, {
    matter,
    sourceFormatError,
    notifyNcmConversion: () => undefined,
    isStaleSave: () => false,
    versionTokenOf: () => ''
  }) as new () => {
    wikiEngine: unknown;
    mcpContext: () => string;
    createPage: (args: Record<string, unknown>) => Promise<unknown>;
    updatePage: (args: Record<string, unknown>) => Promise<unknown>;
  };
  const server = new Server();
  server.wikiEngine = wikiEngine;
  server.mcpContext = () => 'read page';
  return {
    server,
    pageManager,
    saved: () => saved,
    setUpdating: (v: boolean) => {
      updating = v;
    }
  };
}

describe('#3167 MCP create and update with a declared format', () => {
  test.each(['createPage', 'updatePage'] as const)('%s converts only when format is jspwiki', async (method) => {
    for (const format of [undefined, 'jspwiki']) {
      const t = setup();
      t.setUpdating(method === 'updatePage');
      await t.server[method]({
        title: 'Target',
        identifier: 'Target',
        content: '# first item',
        ...(format ? { format } : {})
      });
      const saved = t.saved();
      expect(saved?.content).toContain(format ? '1. first item' : '# first item');
      expect(saved?.metadata.jspwikiConverted).toBe(format ? true : undefined);
    }
  });

  test.each(['createPage', 'updatePage'] as const)('%s refuses an unknown format and saves nothing', async (method) => {
    const t = setup();
    t.setUpdating(method === 'updatePage');
    await expect(t.server[method]({ title: 'Target', identifier: 'Target', content: '# x', format: 'jira' })).rejects.toThrow(/format must be/);
    expect(t.pageManager.savePage).not.toHaveBeenCalled();
  });
});
