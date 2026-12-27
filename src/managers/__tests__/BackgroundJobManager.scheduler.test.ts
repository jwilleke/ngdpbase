/**
 * The scheduler in BackgroundJobManager (#1715, epic #1611): slots, catch-up,
 * overlap, timeout, configuration overrides, locks; and (#1716) resuming a
 * run the server did not finish, retries with backoff, and checkpoints.
 *
 * State lives in a real FileJobStateProvider in a temporary directory, so a
 * "restart" is a second manager over the same directory. Each test removes
 * only its own directory.
 */
vi.unmock('../BackgroundJobManager');

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import BackgroundJobManager, { type JobDefinition, type JobRunContext } from '../BackgroundJobManager';
import FileJobStateProvider from '../../providers/FileJobStateProvider';
import { CATCH_UP_ALL_CAP } from '../../utils/jobSlots';
import { markJobContext } from '../../context/coreMint';

const HOUR = 60 * 60 * 1000;

let dir: string;
let clock: number;
let settings: Record<string, unknown>;
let events: Record<string, unknown>[];
let notes: Array<{ level: string; title: string; message: string }>;
/** Who still holds which permission, for the PDP double (#1746). */
let held: Record<string, string[]>;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ngdpbase-1715-'));
  clock = Date.parse('2026-10-09T09:30:00Z');
  settings = { 'ngdpbase.default.timezone': 'UTC' };
  events = [];
  notes = [];
  held = {};
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function provider(): FileJobStateProvider {
  return new FileJobStateProvider(path.join(dir, 'jobs'), { now: () => clock });
}

/** A manager over the shared state directory; a second one is a restart. */
function manager(state = provider(), options: { checkpointThrottleMs?: number } = {}): BackgroundJobManager {
  const engine = {
    getManager: (name: string) => {
      if (name === 'AuditManager') return { logAuditEvent: (e: Record<string, unknown>) => { events.push(e); return Promise.resolve('id'); } };
      if (name === 'ConfigurationManager') return { getProperty: (key: string, fallback: unknown) => (key in settings ? settings[key] : fallback) };
      if (name === 'NotificationManager') return { notifyAdmins: (n: { level: string; title: string; message: string }) => { notes.push(n); return Promise.resolve('n'); } };
      if (name === 'PolicyDecisionPoint') return { holds: (subject: { username: string }, action: string) => Promise.resolve((held[subject.username] ?? []).includes(action)) };
      return null;
    }
  } as never;
  return new BackgroundJobManager(engine, { stateProvider: state, now: () => new Date(clock), ...options });
}

/** A job that records each slot it ran, and can be held open. */
function job(overrides: Partial<JobDefinition> = {}) {
  const slots: string[] = [];
  const contexts: JobRunContext[] = [];
  let release: (() => void) | null = null;
  let hold = false;
  const def: JobDefinition = {
    id: 'test.hourly',
    displayName: 'Test hourly',
    schedule: 'hourly',
    run: async (_progress, ctx) => {
      slots.push(ctx.slot ?? 'none');
      contexts.push(ctx);
      if (hold) await new Promise<void>((r) => { release = r; });
      return { success: true };
    },
    ...overrides
  };
  return {
    def, slots, contexts,
    holdNext: () => { hold = true; },
    release: () => { hold = false; release?.(); }
  };
}

/** Let the scheduled runs a look started finish. */
const settle = (m: BackgroundJobManager): Promise<void> => m.whenIdle();

const named = (type: string) => events.filter((e) => e.eventType === type);

describe('registration', () => {
  test('a schedule that does not compile is refused, naming the job', () => {
    expect(() => manager().registerJob(job({ schedule: 'fortnightly' }).def)).toThrow(/Scheduled job 'test.hourly': Unknown schedule/);
  });

  test('an unknown catch-up or overlap rule is refused', () => {
    expect(() => manager().registerJob(job({ catchUp: 'most' as never }).def)).toThrow(/catchUp 'most'/);
    expect(() => manager().registerJob(job({ overlap: 'both' as never }).def)).toThrow(/overlap 'both'/);
  });

  test('a persisted job needs state to be open', () => {
    const m = new BackgroundJobManager({ getManager: () => null });
    expect(() => m.registerJob(job().def)).toThrow(/no scheduled-job state is open/);
    expect(() => m.registerJob(job({ persist: false }).def)).not.toThrow();
  });
});

describe('slots', () => {
  test('a job seen for the first time starts from now and runs nothing yet', async () => {
    const t = job();
    const m = manager();
    m.registerJob(t.def);
    await m.tick();
    expect(t.slots).toEqual([]);
    expect((await provider().getState('test.hourly'))?.nextSlot).toBe('2026-10-09T10:00:00.000Z');
  });

  test('a slot that comes due runs once, as the system principal from the schedule', async () => {
    const t = job();
    const m = manager();
    m.registerJob(t.def);
    await m.tick();
    clock = Date.parse('2026-10-09T10:00:05Z');
    await m.tick();
    await settle(m);
    await m.tick();
    await settle(m);
    expect(t.slots).toEqual(['2026-10-09T10:00:00.000Z']);
    expect(t.contexts[0].origin).toBe('schedule');
    const state = await provider().getState('test.hourly');
    expect(state).toMatchObject({ lastSlotDone: '2026-10-09T10:00:00.000Z', nextSlot: '2026-10-09T11:00:00.000Z', current: null });
    expect((await provider().listRuns('test.hourly'))[0]).toMatchObject({ slot: '2026-10-09T10:00:00.000Z', status: 'completed' });
  });

  test('switched off by configuration, it runs nothing', async () => {
    const t = job();
    const m = manager();
    m.registerJob(t.def);
    await m.tick();
    settings['ngdpbase.jobs.test.hourly.enabled'] = false;
    clock = Date.parse('2026-10-09T10:00:05Z');
    await m.tick();
    await settle(m);
    expect(t.slots).toEqual([]);
  });
});

describe("an add-on job's own ngdpbase.addons.<slug>.jobs.<job>.* keys (#1747)", () => {
  const id = 'myaddon.nightly';
  const addon = (field: string) => `ngdpbase.addons.myaddon.jobs.nightly.${field}`;
  const core = (field: string) => `ngdpbase.jobs.${id}.${field}`;

  async function started(overrides: Partial<JobDefinition> = {}) {
    const t = job({ id, schedule: 'hourly', ...overrides });
    const m = manager();
    m.registerJob(t.def);
    await m.tick();
    return { t, m };
  }

  test('its schedule key replaces the registered schedule', async () => {
    const { m } = await started();
    clock = Date.parse('2026-10-09T09:40:00Z');
    settings[addon('schedule')] = 'daily 06:00';
    await m.tick();
    expect((await provider().getState(id))?.nextSlot).toBe('2026-10-10T06:00:00.000Z');
    expect(named('job-schedule-change')).toHaveLength(1);
  });

  test('its enabled key false pauses the job', async () => {
    const { t, m } = await started();
    settings[addon('enabled')] = false;
    clock = Date.parse('2026-10-09T10:00:05Z');
    await m.tick();
    await settle(m);
    expect(t.slots).toEqual([]);
  });

  test('the ngdpbase.jobs key wins over it for the schedule', async () => {
    const { m } = await started();
    settings[addon('schedule')] = 'daily 06:00';
    settings[core('schedule')] = 'daily 07:00';
    clock = Date.parse('2026-10-09T09:40:00Z');
    await m.tick();
    expect((await provider().getState(id))?.nextSlot).toBe('2026-10-10T07:00:00.000Z');
  });

  test('the ngdpbase.jobs key wins over it for enabled', async () => {
    const { t, m } = await started();
    settings[addon('enabled')] = true;
    settings[core('enabled')] = false;
    clock = Date.parse('2026-10-09T10:00:05Z');
    await m.tick();
    await settle(m);
    expect(t.slots).toEqual([]);
  });

  test('Resume writes ngdpbase.jobs.<id>.enabled true, and beats the add-on key false', async () => {
    const { t, m } = await started();
    settings[addon('enabled')] = false;
    clock = Date.parse('2026-10-09T10:00:05Z');
    await m.tick();
    await settle(m);
    expect(t.slots).toEqual([]);
    settings[core('enabled')] = true;
    clock = Date.parse('2026-10-09T11:00:05Z');
    await m.tick();
    await settle(m);
    expect(t.slots).toHaveLength(1);
  });

  test('removing its key returns to the registered schedule', async () => {
    const { m } = await started();
    settings[addon('schedule')] = 'daily 06:00';
    clock = Date.parse('2026-10-09T09:40:00Z');
    await m.tick();
    delete settings[addon('schedule')];
    await m.tick();
    expect((await provider().getState(id))?.nextSlot).toBe('2026-10-09T10:00:00.000Z');
  });

  test('a schedule that does not compile is refused and the schedule in force stays', async () => {
    const { t, m } = await started();
    settings[addon('schedule')] = 'whenever';
    clock = Date.parse('2026-10-09T10:00:05Z');
    await m.tick();
    await settle(m);
    expect(t.slots).toEqual(['2026-10-09T10:00:00.000Z']);
  });

  test('a key set when the job registers applies at once', async () => {
    settings[addon('schedule')] = 'daily 06:00';
    const { m } = await started();
    expect(m).toBeDefined();
    expect((await provider().getState(id))?.nextSlot).toBe('2026-10-10T06:00:00.000Z');
  });

  test('a job name with dots is the text after the slug', async () => {
    const dotted = 'myaddon.reports.monthly';
    const t = job({ id: dotted, schedule: 'hourly' });
    const m = manager();
    m.registerJob(t.def);
    settings['ngdpbase.addons.myaddon.jobs.reports.monthly.schedule'] = 'daily 06:00';
    await m.tick();
    expect((await provider().getState(dotted))?.nextSlot).toBe('2026-10-10T06:00:00.000Z');
  });
});

describe('catch-up across a restart: N missed slots give 0 / 1 / min(N, 12) runs', () => {
  async function missed(n: number, catchUp: 'none' | 'latest' | 'all') {
    const state = provider();
    const before = manager(state);
    before.registerJob(job({ catchUp }).def);
    await before.tick();
    // Down from 09:30 until n slots have passed, and back a while after the last.
    clock = Date.parse('2026-10-09T10:00:00Z') + (n - 1) * HOUR + 10 * 60_000;
    const t = job({ catchUp });
    const after = manager(state);
    after.registerJob(t.def);
    await after.tick();
    await settle(after);
    return t;
  }

  test('none: no run, all skipped and audited', async () => {
    const t = await missed(5, 'none');
    expect(t.slots).toEqual([]);
    expect(named('job-skipped')).toHaveLength(1);
    expect((named('job-skipped')[0].metadata as Record<string, unknown>).count).toBe(5);
  });

  test('latest: the newest runs, the rest are skipped', async () => {
    const t = await missed(5, 'latest');
    expect(t.slots).toEqual(['2026-10-09T14:00:00.000Z']);
    expect((named('job-skipped')[0].metadata as Record<string, unknown>).count).toBe(4);
  });

  test('all: each runs, oldest first', async () => {
    const t = await missed(5, 'all');
    expect(t.slots).toEqual(['10', '11', '12', '13', '14'].map((h) => `2026-10-09T${h}:00:00.000Z`));
    expect(named('job-skipped')).toHaveLength(0);
  });

  test(`all: no more than ${CATCH_UP_ALL_CAP}; the older ones are skipped and kept in history`, async () => {
    const t = await missed(20, 'all');
    expect(t.slots).toHaveLength(CATCH_UP_ALL_CAP);
    // Slots 10:00 … 05:00 the next day; the newest twelve begin at 18:00.
    expect(t.slots[0]).toBe('2026-10-09T18:00:00.000Z');
    expect((named('job-skipped')[0].metadata as Record<string, unknown>).count).toBe(20 - CATCH_UP_ALL_CAP);
    expect((await provider().listRuns('test.hourly')).filter((r) => r.status === 'skipped')).toHaveLength(20 - CATCH_UP_ALL_CAP);
  });

  test('one slot missed over a restart is caught up exactly once, and audited as from the schedule', async () => {
    const t = await missed(1, 'latest');
    expect(t.slots).toEqual(['2026-10-09T10:00:00.000Z']);
    const started = named('job-started');
    expect(started).toHaveLength(1);
    expect((started[0].metadata as Record<string, unknown>).origin).toBe('schedule');
  });
});

describe('overlap: slots that come due while the job runs', () => {
  async function overlapping(overlap: 'queue' | 'skip') {
    const t = job({ overlap, schedule: 'every 15m', catchUp: 'none' });
    const m = manager();
    m.registerJob(t.def);
    await m.tick();
    clock = Date.parse('2026-10-09T09:45:05Z');
    t.holdNext();
    await m.tick();
    await vi.waitFor(() => { expect(t.slots).toHaveLength(1); });
    // Three more slots come due while it runs; looks meanwhile start nothing.
    clock = Date.parse('2026-10-09T10:30:10Z');
    await m.tick();
    expect(t.slots).toHaveLength(1);
    t.release();
    await settle(m);
    await m.tick();
    await settle(m);
    return t;
  }

  test('queue: one waits, the newest, and runs after', async () => {
    const t = await overlapping('queue');
    expect(t.slots).toEqual(['2026-10-09T09:45:00.000Z', '2026-10-09T10:30:00.000Z']);
    expect((named('job-skipped')[0].metadata as Record<string, unknown>).count).toBe(2);
  });

  test('skip: none of them runs', async () => {
    const t = await overlapping('skip');
    expect(t.slots).toEqual(['2026-10-09T09:45:00.000Z']);
    expect((named('job-skipped')[0].metadata as Record<string, unknown>).count).toBe(3);
  });
});

describe('timeout', () => {
  test('a run past its timeout is aborted and failed as timed out', async () => {
    let aborted = false;
    const m = manager();
    m.registerJob({
      id: 'test.slow',
      displayName: 'Slow',
      schedule: 'hourly',
      timeout: 30,
      run: (_progress, ctx) => new Promise((resolve) => {
        ctx.signal.addEventListener('abort', () => { aborted = true; resolve({ success: true }); });
      })
    });
    await m.tick();
    clock = Date.parse('2026-10-09T10:00:05Z');
    await m.tick();
    await settle(m);
    expect(aborted).toBe(true);
    expect((await provider().listRuns('test.slow'))[0]).toMatchObject({ status: 'failed', error: 'timed out after 30 ms' });
    expect(named('job-failed')).toHaveLength(1);
  });

  test('ngdpbase.jobs.max-timeout-ms caps a job that asked for no limit', async () => {
    settings['ngdpbase.jobs.max-timeout-ms'] = 30;
    let aborted = false;
    const m = manager();
    m.registerJob({
      id: 'test.unbounded',
      displayName: 'Unbounded',
      schedule: 'hourly',
      timeout: 0,
      run: (_progress, ctx) => new Promise((resolve) => {
        ctx.signal.addEventListener('abort', () => { aborted = true; resolve({ success: true }); });
      })
    });
    await m.tick();
    clock = Date.parse('2026-10-09T10:00:05Z');
    await m.tick();
    await settle(m);
    expect(aborted).toBe(true);
  });
});

describe('configuration overrides', () => {
  test('a changed rule counts from now, catches nothing up for the old one, and is audited', async () => {
    const t = job({ catchUp: 'all' });
    const m = manager();
    m.registerJob(t.def);
    await m.tick();
    clock = Date.parse('2026-10-09T13:10:00Z');
    settings['ngdpbase.jobs.test.hourly.schedule'] = 'daily 06:00';
    await m.tick();
    await settle(m);
    expect(t.slots).toEqual([]);
    expect((await provider().getState('test.hourly'))?.nextSlot).toBe('2026-10-10T06:00:00.000Z');
    expect(named('job-schedule-change')).toHaveLength(1);
  });

  test('an override that does not compile is refused and the schedule in force stays', async () => {
    const t = job();
    const m = manager();
    m.registerJob(t.def);
    await m.tick();
    settings['ngdpbase.jobs.test.hourly.schedule'] = 'whenever';
    clock = Date.parse('2026-10-09T10:00:05Z');
    await m.tick();
    await settle(m);
    expect(t.slots).toEqual(['2026-10-09T10:00:00.000Z']);
  });

  test('a rule changed while the server was down is seen at the next start', async () => {
    const state = provider();
    const before = manager(state);
    before.registerJob(job({ catchUp: 'all' }).def);
    await before.tick();
    clock = Date.parse('2026-10-09T13:10:00Z');
    const t = job({ catchUp: 'all', schedule: 'daily 06:00' });
    const after = manager(state);
    after.registerJob(t.def);
    await after.tick();
    await settle(after);
    expect(t.slots).toEqual([]);
    expect(named('job-schedule-change')).toHaveLength(1);
  });
});

describe('locks', () => {
  test('a slot another server holds is left to it', async () => {
    const state = provider();
    const t = job();
    const m = manager(state);
    m.registerJob(t.def);
    await m.tick();
    clock = Date.parse('2026-10-09T10:00:05Z');
    await state.takeLock('test.hourly', '2026-10-09T10:00:00.000Z', 'other-host:1:boot', 60_000);
    await m.tick();
    await settle(m);
    expect(t.slots).toEqual([]);
  });

  test('a lock its holder let expire is taken over', async () => {
    const state = provider();
    const t = job();
    const m = manager(state);
    m.registerJob(t.def);
    await m.tick();
    await state.takeLock('test.hourly', '2026-10-09T10:00:00.000Z', 'other-host:1:boot', 60_000);
    clock = Date.parse('2026-10-09T10:00:05Z');
    await m.tick();
    await settle(m);
    expect(t.slots).toEqual(['2026-10-09T10:00:00.000Z']);
  });
});

describe('persist: false', () => {
  test('runs from memory, with no state written', async () => {
    const t = job({ persist: false });
    const m = manager();
    m.registerJob(t.def);
    await m.tick();
    clock = Date.parse('2026-10-09T10:00:05Z');
    await m.tick();
    await settle(m);
    expect(t.slots).toEqual(['2026-10-09T10:00:00.000Z']);
    expect(await provider().getState('test.hourly')).toBeNull();
  });
});

describe('attempts and resume (#1716)', () => {
  const SLOT = '2026-10-09T10:00:00.000Z';
  const MINUTE = 60_000;

  test('maxAttempts must be a whole number, 1 or more', () => {
    expect(() => manager().registerJob(job({ maxAttempts: 0 }).def)).toThrow(/maxAttempts/);
  });

  test('a slot that keeps failing is tried 3 times, after 1 then 5 minutes, then failed for good; the next slot still runs', async () => {
    const tries: number[] = [];
    const m = manager();
    m.registerJob({
      id: 'test.flaky',
      displayName: 'Flaky',
      schedule: 'hourly',
      run: (_progress, ctx) => {
        tries.push(ctx.resume?.attempt ?? 1);
        return Promise.resolve(ctx.slot === SLOT ? { success: false, error: 'ledger locked' } : { success: true });
      }
    });
    await m.tick();
    clock = Date.parse('2026-10-09T10:00:05Z');
    await m.tick();
    await settle(m);
    expect(tries).toEqual([1]);
    expect((await provider().getState('test.flaky'))?.current).toMatchObject({ status: 'failed', attempt: 1, retryAt: '2026-10-09T10:01:05.000Z' });

    // Not before its backoff.
    clock += 30_000;
    await m.tick();
    await settle(m);
    expect(tries).toEqual([1]);

    clock += MINUTE;
    await m.tick();
    await settle(m);
    expect(tries).toEqual([1, 2]);
    expect((await provider().getState('test.flaky'))?.current?.retryAt).toBe(new Date(clock + 5 * MINUTE).toISOString());

    clock += 5 * MINUTE + 1;
    await m.tick();
    await settle(m);
    expect(tries).toEqual([1, 2, 3]);
    const state = await provider().getState('test.flaky');
    expect(state?.current).toBeNull();
    expect(state?.lastSlotDone).toBeNull();
    expect((await provider().listRuns('test.flaky'))[0].error).toMatch(/ledger locked \(attempt 3 of 3; not tried again\)/);
    expect(named('job-failed').some((e) => String((e.metadata as Record<string, unknown>).detail).includes('not tried again'))).toBe(true);

    clock = Date.parse('2026-10-09T11:00:05Z');
    await m.tick();
    await settle(m);
    expect(tries).toEqual([1, 2, 3, 1]);
    expect((await provider().getState('test.flaky'))?.lastSlotDone).toBe('2026-10-09T11:00:00.000Z');
  });

  test('a run the server stopped in the middle of is resumed with the same run id, the next attempt and its checkpoint', async () => {
    const state = provider();
    const crashed = manager(state);
    crashed.registerJob(job().def);
    await crashed.tick();
    // The server died during the 10:00 slot: the run is still "running", its
    // lock is held by the dead process, and it had saved a checkpoint.
    clock = Date.parse('2026-10-09T10:00:05Z');
    await state.putState({ ...(await state.getState('test.hourly'))!, nextSlot: SLOT, current: { runId: 'run-a', slot: SLOT, startedAt: SLOT, attempt: 1, status: 'running' } });
    await state.takeLock('test.hourly', SLOT, 'dead-host:1:boot', 60_000);
    await state.saveCheckpoint('test.hourly', 'run-a', { doneThrough: 311 });

    const t = job();
    const restarted = manager(state);
    restarted.registerJob(t.def);
    // While the dead process's lock lasts, the run is left alone.
    await restarted.tick();
    await settle(restarted);
    expect(t.slots).toEqual([]);
    expect((await state.getState('test.hourly'))?.current?.status).toBe('running');

    // Lock expired: counted as a failed attempt, retried after its backoff.
    clock += 61_000;
    await restarted.tick();
    await settle(restarted);
    expect(t.slots).toEqual([]);
    expect((await state.getState('test.hourly'))?.current).toMatchObject({ status: 'failed', error: 'the server stopped during the run' });

    clock += 61_000;
    await restarted.tick();
    await settle(restarted);
    expect(t.slots).toEqual([SLOT]);
    expect(t.contexts[0].resume).toEqual({ attempt: 2, checkpoint: { doneThrough: 311 }, reason: 'the server stopped during the run' });
    const after = await state.getState('test.hourly');
    expect(after).toMatchObject({ current: null, lastSlotDone: SLOT, nextSlot: '2026-10-09T11:00:00.000Z' });
    expect((await state.listRuns('test.hourly')).find((r) => r.status === 'completed')?.runId).toBe('run-a');
    // Succeeded: its checkpoint is gone.
    expect(await state.loadCheckpoint('test.hourly', 'run-a')).toBeNull();
    const started = named('job-started').at(-1)?.metadata as Record<string, unknown>;
    expect(started).toMatchObject({ runId: 'run-a', attempt: 2, resumed: 'the server stopped during the run' });
  });

  test('a run handed off as interrupted is picked up at once, without counting as an attempt', async () => {
    const state = provider();
    const before = manager(state);
    before.registerJob(job().def);
    await before.tick();
    clock = Date.parse('2026-10-09T10:00:05Z');
    await state.putState({ ...(await state.getState('test.hourly'))!, nextSlot: SLOT, current: { runId: 'run-b', slot: SLOT, startedAt: SLOT, attempt: 1, status: 'interrupted' } });
    const t = job();
    const after = manager(state);
    after.registerJob(t.def);
    await after.tick();
    await settle(after);
    expect(t.contexts[0].resume).toMatchObject({ attempt: 1, reason: 'interrupted' });
  });

  test('a failed attempt keeps its checkpoint for the next one', async () => {
    const state = provider();
    const seen: unknown[] = [];
    const m = manager(state);
    m.registerJob({
      id: 'test.close',
      displayName: 'Close',
      schedule: 'hourly',
      run: (_progress, ctx) => {
        seen.push(ctx.resume?.checkpoint ?? null);
        if (!ctx.resume) {
          ctx.checkpoint({ doneThrough: 120 });
          return Promise.resolve({ success: false, error: 'interrupted by the bank' });
        }
        return Promise.resolve({ success: true });
      }
    });
    await m.tick();
    clock = Date.parse('2026-10-09T10:00:05Z');
    await m.tick();
    await settle(m);
    clock += 2 * MINUTE;
    await m.tick();
    await settle(m);
    expect(seen).toEqual([null, { doneThrough: 120 }]);
  });
});

describe('checkpoints (#1716)', () => {
  function checkpointing(steps: (ctx: JobRunContext) => Promise<void>) {
    const errors: string[] = [];
    const def: JobDefinition = {
      id: 'test.cp',
      displayName: 'Checkpointing',
      schedule: 'hourly',
      maxAttempts: 1,
      run: async (_progress, ctx) => {
        try {
          await steps(ctx);
        } catch (err) {
          errors.push((err as Error).message);
        }
        return { success: false, error: 'stop here so the checkpoint is kept' };
      }
    };
    return { def, errors };
  }

  test('a checkpoint larger than ngdpbase.jobs.max-checkpoint-bytes throws to the job', async () => {
    settings['ngdpbase.jobs.max-checkpoint-bytes'] = 16;
    const t = checkpointing((ctx) => { ctx.checkpoint({ note: 'far more than sixteen bytes' }); return Promise.resolve(); });
    const m = manager();
    m.registerJob(t.def);
    await m.tick();
    clock = Date.parse('2026-10-09T10:00:05Z');
    await m.tick();
    await settle(m);
    expect(t.errors[0]).toMatch(/Checkpoint is \d+ bytes; the limit is 16/);
  });

  test('writes are throttled, the latest winning, and the last one is written when the run ends', async () => {
    const state = provider();
    const save = vi.spyOn(state, 'saveCheckpoint');
    const t = checkpointing(async (ctx) => {
      ctx.checkpoint({ n: 1 });
      ctx.checkpoint({ n: 2 });
      ctx.checkpoint({ n: 3 });
      await new Promise((r) => setTimeout(r, 80));
      ctx.checkpoint({ n: 4 });
      ctx.checkpoint({ n: 5 });
    });
    const m = manager(state, { checkpointThrottleMs: 50 });
    m.registerJob(t.def);
    await m.tick();
    clock = Date.parse('2026-10-09T10:00:05Z');
    await m.tick();
    await settle(m);
    expect(save.mock.calls.map((c) => c[2])).toEqual([{ n: 1 }, { n: 3 }, { n: 5 }]);
    const runId = (await state.listRuns('test.cp'))[0].runId;
    expect(await state.loadCheckpoint('test.cp', runId)).toEqual({ n: 5 });
  });
});

describe('what an administrator does (#1718)', () => {
  const admin = markJobContext({ username: 'jim', origin: 'request' as const, requestedAt: '2026-10-09T12:00:00.000Z', reason: 'admin' });

  test('the list shows each job, its slots and its history', async () => {
    const t = job();
    const m = manager();
    m.registerJob(t.def);
    await m.tick();
    clock = Date.parse('2026-10-09T10:00:05Z');
    await m.tick();
    await settle(m);
    const [view] = await m.listScheduledJobs();
    expect(view).toMatchObject({
      id: 'test.hourly', schedule: 'hourly', rrule: 'FREQ=HOURLY;BYMINUTE=0', timeZone: 'UTC', enabled: true, running: false,
      nextSlot: '2026-10-09T11:00:00.000Z', lastSlotDone: '2026-10-09T10:00:00.000Z', current: null
    });
    expect(view.runs[0]).toMatchObject({ slot: '2026-10-09T10:00:00.000Z', status: 'completed' });
    // #1563: one job's view, the same without its history; null for a job that is not scheduled.
    expect(await m.scheduledJobView('test.hourly')).toEqual({ ...view, runs: [] });
    expect(await m.scheduledJobView('no.such.job')).toBeNull();
    // #2067: the names alone, as the list names them, for the roles page.
    expect(m.scheduledJobNames()).toEqual([{ id: view.id, displayName: view.displayName }]);
  });

  test('run now runs as the person asking, outside the schedule, and marks no slot done', async () => {
    const t = job();
    const m = manager();
    m.registerJob(t.def);
    await m.tick();
    const before = await provider().getState('test.hourly');
    const runId = await m.runNow('test.hourly', admin);
    await settle(m);
    expect(t.contexts[0]).toMatchObject({ username: 'jim', origin: 'request', slot: null });
    expect(await provider().getState('test.hourly')).toEqual(before);
    expect((await provider().listRuns('test.hourly'))[0]).toMatchObject({ runId, slot: null, status: 'completed' });
    expect(named('job-started').at(-1)).toMatchObject({ user: 'jim' });
  });

  test('run now is refused while the job runs, and for a job that is not scheduled', async () => {
    const t = job();
    const m = manager();
    m.registerJob(t.def);
    await m.tick();
    t.holdNext();
    await m.runNow('test.hourly', admin);
    await expect(m.runNow('test.hourly', admin)).rejects.toMatchObject({ status: 409 });
    t.release();
    await settle(m);
    await expect(m.runNow('no.such-job', admin)).rejects.toMatchObject({ status: 404 });
  });

  test('a skipped slot is run again under its own key, as the person asking, and the next slot does not move', async () => {
    const state = provider();
    const before = manager(state);
    before.registerJob(job({ catchUp: 'none' }).def);
    await before.tick();
    clock = Date.parse('2026-10-09T12:10:00Z');
    const t = job({ catchUp: 'none' });
    const m = manager(state);
    m.registerJob(t.def);
    await m.tick();
    await settle(m);
    expect(t.slots).toEqual([]);
    const nextSlot = (await state.getState('test.hourly'))?.nextSlot;

    await m.rerunSlot('test.hourly', '2026-10-09T11:00:00.000Z', admin);
    await settle(m);
    expect(t.slots).toEqual(['2026-10-09T11:00:00.000Z']);
    expect(t.contexts[0].username).toBe('jim');
    expect(await state.getState('test.hourly')).toMatchObject({ nextSlot, lastSlotDone: '2026-10-09T11:00:00.000Z', current: null });
    // Done now: a second rerun of it is refused.
    await expect(m.rerunSlot('test.hourly', '2026-10-09T11:00:00.000Z', admin)).rejects.toMatchObject({ status: 409 });
  });

  test('a rerun of a slot with no record, or of something that is not a time, is refused', async () => {
    const m = manager();
    m.registerJob(job().def);
    await m.tick();
    await expect(m.rerunSlot('test.hourly', '2026-01-01T00:00:00.000Z', admin)).rejects.toMatchObject({ status: 404 });
    await expect(m.rerunSlot('test.hourly', 'yesterday', admin)).rejects.toMatchObject({ status: 400 });
  });

  test('retry now runs a waiting retry at once, and is audited as the person asking', async () => {
    const tries: number[] = [];
    const m = manager();
    m.registerJob({
      id: 'test.flaky',
      displayName: 'Flaky',
      schedule: 'hourly',
      run: (_progress, ctx) => {
        tries.push(ctx.resume?.attempt ?? 1);
        return Promise.resolve(ctx.resume ? { success: true } : { success: false, error: 'ledger locked' });
      }
    });
    await m.tick();
    clock = Date.parse('2026-10-09T10:00:05Z');
    await m.tick();
    await settle(m);
    await expect(m.runNow('test.flaky', admin)).rejects.toMatchObject({ status: 409 });
    await m.retryNow('test.flaky', admin);
    await vi.waitFor(() => { expect(tries).toEqual([1, 2]); });
    await settle(m);
    expect(named('job-retry')[0]).toMatchObject({ user: 'jim' });
    await expect(m.retryNow('test.flaky', admin)).rejects.toMatchObject({ status: 409 });
  });
});

describe('maintenance jobs (#1721)', () => {
  test('a success is neither audited nor notified; it runs on its cadence and is listed', async () => {
    let runs = 0;
    const m = manager();
    m.registerMaintenance({ id: 'test.sweep', displayName: 'Sweep', everyMs: 10 * 60_000, run: () => { runs++; return Promise.resolve('0 dropped'); } });
    await m.tick();
    clock = Date.parse('2026-10-09T09:40:05Z');
    await m.tick();
    await settle(m);
    expect(runs).toBe(1);
    expect(events).toHaveLength(0);
    const [view] = await m.listScheduledJobs();
    expect(view).toMatchObject({ id: 'test.sweep', schedule: 'every 10m', catchUp: 'none', overlap: 'skip', persist: false, maxAttempts: 1 });
    // Nothing kept where a restart would find it.
    expect(await provider().getState('test.sweep')).toBeNull();
  });

  test('a failure is audited, and not retried: the next tick does the same work', async () => {
    const m = manager();
    m.registerMaintenance({ id: 'test.sweep', displayName: 'Sweep', everyMs: 60_000, run: () => Promise.reject(new Error('store unreachable')) });
    await m.tick();
    clock = Date.parse('2026-10-09T09:31:05Z');
    await m.tick();
    await settle(m);
    expect(named('job-failed').length).toBeGreaterThan(0);
    expect((await m.listScheduledJobs())[0].current).toBeNull();
  });

  test('an interval in seconds runs in whole minutes, at least one; 0 leaves it unscheduled', async () => {
    const m = manager();
    m.registerMaintenance({ id: 'test.fast', displayName: 'Fast', everyMs: 15_000, run: () => Promise.resolve() });
    m.registerMaintenance({ id: 'test.off', displayName: 'Off', everyMs: 0, run: () => Promise.resolve() });
    const views = await m.listScheduledJobs();
    expect(views.map((v) => [v.id, v.schedule])).toEqual([['test.fast', 'every 1m']]);
    expect(m.getRegisteredJobIds()).toContain('test.off');
  });
});

describe('runs started by hand survive a restart (#1746)', () => {
  const jim = markJobContext({ username: 'jim', origin: 'request' as const, requestedAt: '2026-10-09T09:00:00.000Z' });

  /** An on-demand job: records what each run was handed. */
  function handJob(overrides: Partial<JobDefinition> = {}) {
    const contexts: JobRunContext[] = [];
    const def: JobDefinition = {
      id: 'test.rebuild',
      displayName: 'Rebuild',
      persist: true,
      permission: 'admin-system',
      run: (_progress, ctx) => { contexts.push(ctx); return Promise.resolve({ success: true }); },
      ...overrides
    };
    return { def, contexts };
  }

  /** A run a crash left behind: recorded as running, its lock expired. */
  async function leftRunning(state: FileJobStateProvider, attempt = 1, runId = 'run-x', startedAt = '2026-10-09T09:20:00.000Z') {
    await state.recordRun('test.rebuild', { runId, slot: null, startedAt, attempt, status: 'running', requestedBy: jim });
  }

  test('a run started by hand is recorded, with who asked, and its ending', async () => {
    const t = handJob();
    const m = manager();
    m.registerJob(t.def);
    const runId = await m.enqueue('test.rebuild', jim);
    await settle(m);
    expect((await provider().listRuns('test.rebuild'))[0]).toMatchObject({ runId, slot: null, status: 'completed', requestedBy: { username: 'jim' } });
  });

  test('cut off by a crash: restarted as the person who asked, same run id, next attempt, with its checkpoint', async () => {
    const state = provider();
    await leftRunning(state);
    await state.saveCheckpoint('test.rebuild', 'run-x', { done: 40 });
    held.jim = ['admin-system'];
    const t = handJob();
    const m = manager(state);
    m.registerJob(t.def);
    await m.tick();
    await settle(m);
    expect(t.contexts).toHaveLength(1);
    expect(t.contexts[0]).toMatchObject({ username: 'jim', resume: { attempt: 2, checkpoint: { done: 40 }, reason: 'the server stopped during the run' } });
    expect(m.getStatus('run-x')?.status).toBe('completed');
    expect(notes.some((n) => n.title === 'Rebuild restarted')).toBe(true);
    // Looked at once per start: a later look does not run it again.
    await m.tick();
    await settle(m);
    expect(t.contexts).toHaveLength(1);
  });

  test('a run a live server still holds is left alone, and taken up once its lock expires', async () => {
    const state = provider();
    await leftRunning(state);
    await state.takeLock('test.rebuild.by-hand', '2026-10-09T09:20:00.000Z', 'other-host:1:boot', 60_000);
    held.jim = ['admin-system'];
    const t = handJob();
    const m = manager(state);
    m.registerJob(t.def);
    await m.tick();
    await settle(m);
    expect(t.contexts).toHaveLength(0);
    clock += 61_000;
    await m.tick();
    await settle(m);
    expect(t.contexts).toHaveLength(1);
  });

  test('a job not declared safe to run again is reported, never repeated', async () => {
    const state = provider();
    await leftRunning(state);
    held.jim = ['admin-system'];
    const t = handJob({ persist: undefined });
    const m = manager(state);
    m.registerJob(t.def);
    await m.tick();
    await settle(m);
    expect(t.contexts).toHaveLength(0);
    expect((await state.listRuns('test.rebuild'))[0]).toMatchObject({ runId: 'run-x', status: 'failed' });
    expect((await state.listRuns('test.rebuild'))[0].error).toMatch(/cut off by a restart.*does not declare it is safe to run again/);
    expect(named('job-failed')[0]).toMatchObject({ user: 'jim' });
    expect(notes).toContainEqual(expect.objectContaining({ level: 'error', title: 'Rebuild did not finish' }));
  });

  test('a person who no longer holds the permission does not have it run again as them', async () => {
    const state = provider();
    await leftRunning(state);
    const t = handJob();
    const m = manager(state);
    m.registerJob(t.def);
    await m.tick();
    await settle(m);
    expect(t.contexts).toHaveLength(0);
    expect((await state.listRuns('test.rebuild'))[0].error).toMatch(/jim no longer holds admin-system/);
  });

  test('a run cut off on every attempt stops at the limit', async () => {
    const state = provider();
    await leftRunning(state, 3);
    held.jim = ['admin-system'];
    const t = handJob();
    const m = manager(state);
    m.registerJob(t.def);
    await m.tick();
    await settle(m);
    expect(t.contexts).toHaveLength(0);
    expect((await state.listRuns('test.rebuild'))[0].error).toMatch(/3 attempt\(s\) were cut off, the limit is 3/);
  });

  test('handed off at shutdown: restarted at once at the next start, as the same attempt', async () => {
    const state = provider();
    held.jim = ['admin-system'];
    const first = manager(state);
    first.registerJob({
      ...handJob().def,
      run: (_progress, ctx) => new Promise((resolve) => { ctx.signal.addEventListener('abort', () => resolve({ success: false, error: 'stopped' })); })
    });
    const runId = await first.enqueue('test.rebuild', jim);
    await vi.waitFor(() => { expect(first.getActiveJobs()).toHaveLength(1); });
    settings['ngdpbase.jobs.shutdown-grace-ms'] = 200;
    await first.shutdown();
    expect((await state.listRuns('test.rebuild'))[0]).toMatchObject({ runId, status: 'interrupted' });
    expect(named('job-failed')).toHaveLength(0);

    const t = handJob();
    const second = manager(state);
    second.registerJob(t.def);
    await second.tick();
    await settle(second);
    expect(t.contexts[0].resume).toMatchObject({ attempt: 1, reason: 'interrupted' });
  });

  test('of several unfinished runs, the newest is restarted and the older ones reported', async () => {
    const state = provider();
    await leftRunning(state, 1, 'run-old', '2026-10-09T08:00:00.000Z');
    await leftRunning(state, 1, 'run-new', '2026-10-09T09:20:00.000Z');
    held.jim = ['admin-system'];
    const t = handJob();
    const m = manager(state);
    m.registerJob(t.def);
    await m.tick();
    await settle(m);
    expect(t.contexts).toHaveLength(1);
    expect(m.getStatus('run-new')?.status).toBe('completed');
    expect((await state.listRuns('test.rebuild')).find((r) => r.runId === 'run-old')?.error).toMatch(/a later run of this job replaced it/);
  });

  test('a scheduled job\'s Run now, cut off, is restarted too', async () => {
    const state = provider();
    held.jim = ['admin-system'];
    await state.recordRun('test.hourly', { runId: 'run-now', slot: null, startedAt: '2026-10-09T09:20:00.000Z', attempt: 1, status: 'running', requestedBy: jim });
    const t = job();
    const m = manager(state);
    m.registerJob(t.def);
    await m.tick();
    await settle(m);
    expect(t.contexts).toHaveLength(1);
    expect(t.contexts[0]).toMatchObject({ username: 'jim', slot: null, resume: { attempt: 2 } });
  });
});
