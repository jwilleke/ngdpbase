/**
 * #1813 — no add-on runtime file value-imports core's compiled `dist/`.
 *
 * The guard is `scripts/check-addon-boundary.ts` (`npm run lint:addons`, on
 * the pre-commit hook). Run here over this repository, it must report
 * nothing; run over a planted tree, it must name every value import of
 * `dist/` and nothing else: a type import is erased, and a test may build
 * core's own values.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scan } from '../check-addon-boundary';

describe('#1813 lint:addons — add-ons reach core through the host, not ../../dist', () => {
  test('this repository has no finding', () => {
    expect(scan().findings.map((f) => `${f.file}:${f.line} ${f.detail}`)).toEqual([]);
  });

  describe('a planted add-on', () => {
    let root: string;

    const plant = (rel: string, text: string): void => {
      const file = path.join(root, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    };

    beforeEach(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'addon-boundary-'));
      plant('src/utils/logger.ts', 'export default {};\n');
      plant('dist/src/utils/logger.js', 'export default {};\n');
      plant('addons/planted/index.ts', [
        "import type { WikiEngine } from '../../dist/src/types/WikiEngine.js';",
        "import logger from '../../dist/src/utils/logger.js';",
        'export default { name: "planted", register(_e: WikiEngine) { logger; } };',
        ''
      ].join('\n'));
      plant('addons/planted/routes/api.ts', [
        'import {',
        '  ApiContext,',
        '  type ApiError',
        "} from '../../../dist/src/context/ApiContext.js';",
        "export const later = () => import('../../../dist/src/http/guardedFetch.js');",
        "export const old = () => require('../../../dist/src/utils/version.js');",
        'export { ApiContext };',
        ''
      ].join('\n'));
      plant('addons/planted/__tests__/index.test.ts', "import { buildAddonHost } from '../../../dist/src/utils/addonHost.js';\n");
      plant('addons/planted/thing.test.ts', "import logger from '../../dist/src/utils/logger.js';\n");
    });

    // Only this test's own temporary folder; never a data/ directory.
    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

    test('every runtime value import of dist/ is a finding; type imports and tests are not', () => {
      const found = scan(root).findings.map((f) => `${f.file}:${f.line}`).sort();
      expect(found).toEqual([
        'addons/planted/index.ts:2',
        'addons/planted/routes/api.ts:1',
        'addons/planted/routes/api.ts:5',
        'addons/planted/routes/api.ts:6'
      ]);
    });

    test('the finding sends the author to the host', () => {
      const [first] = scan(root).findings;
      expect(first.detail).toMatch(/#1813/);
      expect(first.detail).toMatch(/host/);
      expect(first.detail).toMatch(/import type/);
    });
  });
});

describe('#2259 lint:addons: an add-on never takes the page provider', () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'addon-provider-'));
    const plant = (rel: string, text: string): void => {
      const file = path.join(root, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    };
    plant('src/placeholder.ts', 'export {};\n');
    plant('addons/planted/index.ts', [
      'export default { register(engine: any) {',
      "  const provider = engine.getManager('PageManager').getCurrentPageProvider();",
      '  return provider;',
      '} };',
      ''
    ].join('\n'));
    plant('addons/planted/__tests__/index.test.ts', 'export const t = (pm: any) => pm.getCurrentPageProvider();\n');
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test('a runtime call is a finding that says to use the page door; a test is not', () => {
    const found = scan(root).findings;
    expect(found.map((f) => `${f.file}:${f.line}`)).toEqual(['addons/planted/index.ts:2']);
    expect(found[0].detail).toMatch(/savePage/);
    expect(found[0].detail).toMatch(/#2259/);
  });
});

describe('#2737 lint:addons: an add-on registers its jobs through the host', () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'addon-jobs-'));
    const plant = (rel: string, text: string): void => {
      const file = path.join(root, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    };
    plant('src/placeholder.ts', 'export {};\n');
    plant('addons/planted/index.ts', [
      'export default { register(engine: any, _config: any, host: any) {',
      "  const jobs = engine.getManager('BackgroundJobManager');",
      "  jobs.registerJob({ id: 'planted.a', displayName: 'A', run: async () => ({ success: true }) });",
      "  jobs?.registerMaintenance({ id: 'planted.b', displayName: 'B', everyMs: 60_000, run: async () => {} });",
      "  host.registerJob({ id: 'planted.c', displayName: 'C', run: async () => ({ success: true }) });",
      "  host.registerMaintenance({ id: 'planted.d', displayName: 'D', everyMs: 60_000, run: async () => {} });",
      '} };',
      ''
    ].join('\n'));
    plant('addons/planted/__tests__/index.test.ts', 'export const t = (jobs: any) => jobs.registerJob({});\n');
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test('a call on the manager is a finding that names the host member; a call on host and a test are not', () => {
    const found = scan(root).findings;
    expect(found.map((f) => `${f.file}:${f.line}`)).toEqual(['addons/planted/index.ts:3', 'addons/planted/index.ts:4']);
    expect(found[0].detail).toMatch(/host\.registerJob/);
    expect(found[1].detail).toMatch(/host\.registerMaintenance/);
    expect(found[0].detail).toMatch(/#2737/);
  });

  // Security review M1: the spellings a text match on `.registerJob(` missed, one per line.
  test('the bracket, destructured, call, bind, Reflect.apply and next-line forms are findings too; host! is not', () => {
    fs.writeFileSync(path.join(root, 'addons/planted/forms.ts'), [
      'export function forms(engine: any, host: any): void {',
      "  const jobs = engine.getManager('BackgroundJobManager');",
      "  jobs['registerJob']({ id: 'planted.e' });",
      '  const { registerMaintenance } = jobs;',
      "  jobs.registerJob.call(jobs, { id: 'planted.f' });",
      '  const bound = jobs.registerMaintenance.bind(jobs);',
      "  Reflect.apply(jobs.registerJob, jobs, [{ id: 'planted.g' }]);",
      '  jobs.registerMaintenance',
      "    ({ id: 'planted.h' });",
      "  host!.registerMaintenance({ id: 'planted.i' });",
      '  host',
      "    .registerJob({ id: 'planted.j' });",
      '  void registerMaintenance; void bound;',
      '}',
      ''
    ].join('\n'));
    const found = scan(root).findings.filter((f) => f.file === 'addons/planted/forms.ts');
    expect(found.map((f) => f.line)).toEqual([3, 4, 5, 6, 7, 8]);
  });
});
