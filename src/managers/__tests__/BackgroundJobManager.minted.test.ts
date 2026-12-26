/**
 * #2738: a job context is one core made. A literal an add-on writes by hand
 * ({ username: 'alice', origin: 'request', requestedAt }) is refused by
 * `enqueue`, and a context read back from disk is core's own again, so a run
 * cut off by a restart is still restarted as the person who asked.
 */
vi.unmock('../BackgroundJobManager');

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import BackgroundJobManager, { type JobDefinition, type JobRunContext } from '../BackgroundJobManager';
import FileJobStateProvider from '../../providers/FileJobStateProvider';
import { isJobContext } from '../../context/ActorContext';
import { jobContextFromRequest } from '../../context/JobContext';

let dir: string;
const clock = Date.parse('2026-10-09T09:30:00Z');

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ngdpbase-2738-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const provider = () => new FileJobStateProvider(path.join(dir, 'jobs'), { now: () => clock });

function manager(state = provider()): BackgroundJobManager {
  const engine = {
    getManager: (name: string) => {
      if (name === 'ConfigurationManager') return { getProperty: (_k: string, fallback: unknown) => fallback };
      if (name === 'PolicyDecisionPoint') return { holds: () => Promise.resolve(true) };
      return null;
    }
  } as never;
  return new BackgroundJobManager(engine, { stateProvider: state, now: () => new Date(clock) });
}

function handJob() {
  const contexts: JobRunContext[] = [];
  const def: JobDefinition = {
    id: 'test.rebuild',
    displayName: 'Rebuild',
    persist: true,
    permission: 'admin-system',
    run: (_progress, ctx) => { contexts.push(ctx); return Promise.resolve({ success: true }); }
  };
  return { def, contexts };
}

describe('#2738 enqueue takes a context core made', () => {
  const forged = { username: 'alice', origin: 'request' as const, requestedAt: '2026-10-09T09:00:00.000Z' };

  test('a literal naming alice is refused: the job does not run', async () => {
    const t = handJob();
    const m = manager();
    m.registerJob(t.def);
    const runId = await m.enqueue('test.rebuild', forged);
    await m.whenIdle();
    expect(m.getStatus(runId)?.status).toBe('failed');
    expect(t.contexts).toHaveLength(0);
  });

  test('a copy of a real context is refused too: the copy loses what core stamped', async () => {
    const t = handJob();
    const m = manager();
    m.registerJob(t.def);
    const real = jobContextFromRequest({ username: 'jim', isAuthenticated: true });
    const runId = await m.enqueue('test.rebuild', { ...real, username: 'alice' });
    await m.whenIdle();
    expect(m.getStatus(runId)?.status).toBe('failed');
    expect(t.contexts).toHaveLength(0);
  });

  test('a context from jobContextFromRequest runs, and the job is handed a context core made', async () => {
    const t = handJob();
    const m = manager();
    m.registerJob(t.def);
    const runId = await m.enqueue('test.rebuild', jobContextFromRequest({ username: 'jim', isAuthenticated: true }));
    await m.whenIdle();
    expect(m.getStatus(runId)?.status).toBe('completed');
    expect(t.contexts).toHaveLength(1);
    expect(isJobContext(t.contexts[0])).toBe(true);
  });
});

describe('#2738 a run cut off by a restart is read back from disk and restarted', () => {
  test('the stored context is core\'s own again, so the job runs as the person who asked', async () => {
    const state = provider();
    // As the file holds it: plain JSON, no mark.
    const stored = JSON.parse(JSON.stringify({ username: 'jim', origin: 'request', requestedAt: '2026-10-09T09:00:00.000Z' }));
    await state.recordRun('test.rebuild', { runId: 'run-x', slot: null, startedAt: '2026-10-09T09:20:00.000Z', attempt: 1, status: 'running', requestedBy: stored });
    const t = handJob();
    const m = manager(state);
    m.registerJob(t.def);
    await m.tick();
    await m.whenIdle();
    expect(m.getStatus('run-x')?.status).toBe('completed');
    expect(t.contexts).toHaveLength(1);
    expect(t.contexts[0]).toMatchObject({ username: 'jim' });
    expect(isJobContext(t.contexts[0])).toBe(true);
  });
});
