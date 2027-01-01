/**
 * #3495: the build records its commit, and the variable, /api/version,
 * footer and admin pages show it. Existing Footer pages need no edit.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import express from 'express';
import request from 'supertest';
import ejs from 'ejs';
import { JSDOM } from 'jsdom';
import WikiRoutes from '../WikiRoutes';
import VariableManager from '../../managers/VariableManager';
import MarkupParser from '../../parsers/MarkupParser';
import RenderingManager from '../../managers/RenderingManager';
import { ANONYMOUS_SUBJECT } from '../../managers/UserManager';
// @ts-expect-error plain .mjs script with no type declarations
import { writeBuildInfo } from '../../../scripts/write-build-info.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../..');

describe('build commit beside the version (#3495)', () => {
  let dir: string;
  let managers: Record<string, any>;
  let app: express.Application;
  let routes: any;
  let footer: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ngdpbase-3495-'));
    const shipped = fs.readFileSync(path.join(ROOT, 'required-pages/5baf3934-91c6-43e3-a095-8051c6b52dea.md'), 'utf8');
    footer = shipped.split('\n---\n').slice(1).join('\n---\n');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function setup(commit: string | null): Promise<void> {
    if (commit !== null) {
      writeBuildInfo({ root: dir, git: () => commit, env: { BUILD_DATE: '2026-12-31' } });
    }
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    const config: Record<string, unknown> = { 'ngdpbase.version': '5.70.32', 'ngdpbase.markup.use-advanced-parser': true, 'ngdpbase.application-name': 'ngdpbase' };
    managers = {
      ConfigurationManager: {
        getProperty: (key: string, fallback?: unknown) => key in config ? config[key] : fallback,
        getBaseURL: () => 'http://localhost:3000',
        getCustomProperty: () => null,
        getAllProperties: () => config,
        getResolvedDataPath: (_key: string, fallback?: unknown) => fallback
      },
      PolicyDecisionPoint: { permits: async () => false },
      PolicyInformationPoint: { currentSubject: async () => ANONYMOUS_SUBJECT }
    };
    managers.PageManager = {
      isSharedIndexable: () => true,
      getAllPages: async () => [],
      getPage: async () => null,
      getPageMetadata: async () => null,
      pageExists: () => false,
      readChromePage: async (slot: string) => slot === 'footer' ? { content: footer, metadata: {} } : null
    };
    const engine: any = {
      getManager: (name: string) => managers[name] ?? null,
      getConfig: () => ({}),
      config: {},
      log: () => {},
      getCapabilities: () => ({})
    };
    managers.VariableManager = new VariableManager(engine);
    await managers.VariableManager.initialize();
    const rendering = new RenderingManager(engine);
    await rendering.initialize();
    managers.RenderingManager = rendering;
    const parser = new MarkupParser(engine);
    managers.MarkupParser = parser;
    await parser.initialize?.();
    routes = new WikiRoutes(engine);
    app = express();
    routes.registerRoutes(app);
  }

  function adminHtml(view: string, data: Record<string, unknown>): string {
    const file = path.join(ROOT, 'views', view);
    const source = fs.readFileSync(file, 'utf8')
      .replace(/<%-\s*include\('header'[^\n]*/, '')
      .replace(/<%-\s*include\('footer'\)\s*%>/, '');
    return ejs.render(source, data, { filename: file });
  }

  test('a build writes the commit, and the variable and /api/version show it', async () => {
    await setup('023638a');
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'dist/build-info.json'), 'utf8')).commit).toBe('023638a');
    expect(managers.VariableManager.expandVariables('[{$commit}]')).toBe('023638a');
    expect(managers.VariableManager.expandVariables('[{$version}]')).toBe('5.70.32');
    const res = await request(app).get('/api/version');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ version: '5.70.32', commit: '023638a' });
  });

  test('the existing footer links the commit to GitHub beside the version', async () => {
    await setup('023638a');
    const data = await routes.getCommonTemplateData({ session: {}, userContext: ANONYMOUS_SUBJECT, query: {}, headers: {} });
    expect(data.footer).toBeTruthy();
    const doc = new JSDOM(data.footer).window.document;
    const link = doc.querySelector('a[href="https://github.com/jwilleke/ngdpbase/commit/023638a"]');
    expect(link?.textContent).toBe('023638a');
    expect(doc.body.textContent?.replace(/\s+/g, ' ')).toContain('v5.70.32 (023638a)');

    const settings = new JSDOM(adminHtml('admin-settings.ejs', {
      ...data,
      settings: { systemName: 'ngdpbase', version: '5.70.32', themes: [], availableThemes: [] },
      successMessage: null, errorMessage: null, restartRequired: false
    })).window.document;
    expect(settings.querySelector('a[href="https://github.com/jwilleke/ngdpbase/commit/023638a"]')?.textContent).toBe('023638a');
  });

  test('an unknown commit leaves the variable empty and shows only the version', async () => {
    await setup(null);
    expect(managers.VariableManager.expandVariables('[x][{$commit}]')).toBe('[x]');
    const res = await request(app).get('/api/version');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ version: '5.70.32', commit: '' });
    const data = await routes.getCommonTemplateData({ session: {}, userContext: ANONYMOUS_SUBJECT, query: {}, headers: {} });
    const doc = new JSDOM(data.footer).window.document;
    expect(doc.body.textContent).toContain('v5.70.32');
    expect(doc.querySelector('a[href*="/commit/"]')).toBeNull();
  });

  test.each([
    ['has no getVariable', (original: VariableManager): any => new Proxy(original, {
      get(target, key) {
        if (key === 'getVariable') return undefined;
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    })],
    ['throws when reading the commit', (original: VariableManager): any => {
      vi.spyOn(original, 'getVariable').mockImplementation(() => { throw new Error('unavailable'); });
      return original;
    }]
  ])('page chrome still renders when VariableManager %s', async (_name, make) => {
    await setup('023638a');
    managers.VariableManager = make(managers.VariableManager);
    const res = await request(app).get('/api/version');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ version: '5.70.32', commit: '' });
    const data = await routes.getCommonTemplateData({ session: {}, userContext: ANONYMOUS_SUBJECT, query: {}, headers: {} });
    expect(data.buildVersion).toEqual({ version: '5.70.32', commit: '', commitUrl: '' });
    const doc = new JSDOM(data.footer).window.document;
    expect(doc.body.textContent).toContain('v5.70.32');
    expect(doc.querySelector('a[href*="/commit/"]')).toBeNull();
  });
});
