/**
 * #1333 slice 1 - a save says where its time went.
 *
 * Saves were reported slow with nothing to say which step is slow: the route
 * times the whole request and no more. `PageManager.savePage` is the one door
 * every save passes through, so it times its own phases and reports them to
 * MetricsManager, and one slow save writes one log line with the breakdown,
 * so the answer exists with telemetry off too. Behaviour of the save itself
 * does not change.
 */
vi.unmock('../PageManager');

import PageManager from '../PageManager';
import logger from '../../utils/logger';
import { withWriteDoorAllowing } from '../../__tests__/__fixtures__/pageWriteDoor';

const JIM = { username: 'jim' };
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function makeManager(managers: Record<string, unknown> = {}) {
  const phases: Array<[string, number]> = [];
  const metrics = { recordPageSavePhase: vi.fn((phase: string, ms: number) => { phases.push([phase, ms]); }) };
  const provider = {
    getPage: vi.fn(async () => null),
    getPageMetadata: vi.fn(async () => null),
    savePage: vi.fn(async (name: string) => ({ name, uuid: 'uuid-1' }))
  };
  const manager = new PageManager({
    getManager: vi.fn(withWriteDoorAllowing((name: string) => (name === 'MetricsManager' ? metrics : (managers[name] ?? null))))
  }) as unknown as {
    provider: unknown;
    slowSaveMs: number;
    savePage: (name: string, content: string, meta?: unknown, ctx?: unknown, opts?: unknown) => Promise<unknown>;
  };
  manager.__setProviderForTest(provider);
  return { manager, provider, metrics, phases };
}

describe('PageManager.savePage() phase timing (#1333)', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  test('a save reports how long each of its phases took, once each', async () => {
    const { manager, phases } = makeManager();
    await manager.savePage('Timed', 'body', { title: 'Timed' }, JIM);

    const names = phases.map(([phase]) => phase);
    expect(names).toEqual(expect.arrayContaining(['checks', 'write', 'indexes', 'after']));
    expect(new Set(names).size).toBe(names.length);
    for (const [, ms] of phases) expect(ms).toBeGreaterThanOrEqual(0);
  });

  test('the provider write is timed on its own, so a slow disk is told apart from slow indexes', async () => {
    const { manager, provider, phases } = makeManager();
    provider.savePage.mockImplementationOnce(async (name: string) => { await sleep(40); return { name, uuid: 'uuid-1' }; });
    await manager.savePage('Timed', 'body', { title: 'Timed' }, JIM);

    expect(Object.fromEntries(phases).write).toBeGreaterThanOrEqual(35);
    expect(Object.fromEntries(phases).indexes).toBeLessThan(35);
  });

  test('each shared index step is timed under its own name', async () => {
    const search = { updatePageInIndex: vi.fn(async () => { await sleep(40); }) };
    const { manager, phases } = makeManager({ SearchManager: search });
    await manager.savePage('Timed', 'body', { title: 'Timed' }, JIM);

    expect(Object.fromEntries(phases)['index:search']).toBeGreaterThanOrEqual(35);
    expect(phases.map(([phase]) => phase)).toContain('index:link graph');
  });

  test('a step that fails is still timed, and the save still succeeds', async () => {
    const search = { updatePageInIndex: vi.fn(async () => { throw new Error('index down'); }) };
    const { manager, phases } = makeManager({ SearchManager: search });
    vi.spyOn(logger, 'error').mockImplementation(() => logger);

    await expect(manager.savePage('Timed', 'body', { title: 'Timed' }, JIM)).resolves.toBeDefined();
    expect(phases.map(([phase]) => phase)).toContain('index:search');
  });

  test('a save with no MetricsManager still succeeds', async () => {
    const provider = { getPage: vi.fn(async () => null), getPageMetadata: vi.fn(async () => null), savePage: vi.fn(async (n: string) => ({ name: n, uuid: 'u' })) };
    const manager = new PageManager({ getManager: vi.fn(withWriteDoorAllowing(() => null)) }) as unknown as {
      provider: unknown; savePage: (n: string, c: string, m?: unknown, x?: unknown) => Promise<unknown>;
    };
    manager.__setProviderForTest(provider);
    await expect(manager.savePage('Timed', 'body', { title: 'Timed' }, JIM)).resolves.toBeDefined();
  });

  test('a slow save logs one warning naming the page and each phase', async () => {
    const { manager } = makeManager();
    manager.slowSaveMs = 0;
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => logger);
    await manager.savePage('Timed', 'body', { title: 'Timed' }, JIM);

    const lines = warn.mock.calls.map(c => String(c[0])).filter(l => l.includes('slow save'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('Timed');
    expect(lines[0]).toMatch(/checks=\d+ms/);
    expect(lines[0]).toMatch(/write=\d+ms/);
    expect(lines[0]).toMatch(/indexes=\d+ms/);
  });

  test('a save under the threshold logs no warning', async () => {
    const { manager } = makeManager();
    manager.slowSaveMs = 60_000;
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => logger);
    await manager.savePage('Timed', 'body', { title: 'Timed' }, JIM);

    expect(warn.mock.calls.map(c => String(c[0])).filter(l => l.includes('slow save'))).toHaveLength(0);
  });

  test('a private page is named in the slow-save line by its vault name only (#2178)', async () => {
    const { manager } = makeManager();
    manager.slowSaveMs = 0;
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => logger);
    await manager.savePage('Secret Diary', 'body', { title: 'Secret Diary', private: true }, { ...JIM, isAuthenticated: true });

    const line = warn.mock.calls.map(c => String(c[0])).find(l => l.includes('slow save')) ?? '';
    expect(line).not.toContain('Secret Diary');
  });
});
