import { randomUUID } from 'crypto';
import os from 'node:os';
import BaseManager, { type BackupData, type BackupFolder } from './BaseManager.js';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import logger from '../utils/logger.js';
import type { WikiEngine } from '../types/WikiEngine.js';
import type ConfigurationManager from './ConfigurationManager.js';
import { describeJobContext, withoutKeyHandle, type JobContext } from '../context/JobContext.js';
import { scheduleContext } from '../context/bootActions.js';
import { actorOf, isJobContext } from '../context/ActorContext.js';
import { markJobContext } from '../context/coreMint.js';
import { parseSchedule, type Schedule, type ScheduleInput } from '../utils/schedule.js';
import { selectSlots, CATCH_UP_ALL_CAP, type CatchUp, type Overlap } from '../utils/jobSlots.js';
import { assertJobId, checkpointJson, selectJobStateBackend, type JobRunRecord, type JobState, type JobStateProvider } from '../providers/jobState.js';
import FileJobStateProvider from '../providers/FileJobStateProvider.js';
import SqliteJobStateProvider, { runsStartedAfter } from '../providers/SqliteJobStateProvider.js';

/**
 * A JobContext a JavaScript caller actually supplied: an object naming who and from where,
 * and one core made (#2738). A literal an add-on wrote by hand names anyone, so it is refused.
 */
function isUsableContext(value: unknown): value is JobContext {
  return typeof value === 'object' && value !== null
    && typeof (value as { username?: unknown }).username === 'string'
    && typeof (value as { origin?: unknown }).origin === 'string'
    && isJobContext(value as JobContext);
}

/**
 * A context read back from the job state on disk (#2738). Core wrote it, as JSON, so the
 * mark is gone; it is set again, but only on something shaped like a context, and with the
 * key handle stripped as every stored context is.
 */
function rehydrated(stored: JobContext): JobContext {
  const shaped = typeof stored === 'object' && stored !== null
    && typeof stored.username === 'string' && typeof stored.origin === 'string' && typeof stored.requestedAt === 'string';
  if (!shaped) return stored;
  return markJobContext(withoutKeyHandle(markJobContext({ ...stored })));
}
import { recordAuditEvent, type AuditEventSink } from '../utils/auditEvents.js';
import { AUDIT_EVENT, type AuditEventName } from '../utils/auditEventNames.js';
import type NotificationManager from './NotificationManager.js';

const JOB_EVENT: Record<'started' | 'completed' | 'failed', AuditEventName> = {
  started: AUDIT_EVENT.JOB_STARTED,
  completed: AUDIT_EVENT.JOB_COMPLETED,
  failed: AUDIT_EVENT.JOB_FAILED
};

/** How often the scheduler looks for due slots (#1715). */
const TICK_MS = 15_000;
/** A slot that came due at most this long ago is on time, not missed. */
const ON_TIME_MS = 60_000;
/** A slot lock lasts this long, and its holder renews it well inside that. */
const LOCK_TTL_MS = 60_000;
const LOCK_RENEW_MS = 15_000;
/** A scheduled run's time limit when the job declares none (#1611 §3). */
const DEFAULT_TIMEOUT_MS = 60 * 60 * 1000;
/** After a timeout's abort, how long the job has to stop before the run is failed anyway. */
const TIMEOUT_GRACE_MS = 5_000;
/** Attempts a scheduled slot gets before it is failed for good (#1716). */
const DEFAULT_MAX_ATTEMPTS = 3;
/** Wait before attempt 2, 3, 4 and later (#1611 §6). */
const BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000];
/** At most one checkpoint write per run this often; the latest wins. */
const CHECKPOINT_THROTTLE_MS = 5_000;
/** `ngdpbase.jobs.max-checkpoint-bytes` when it is not set. */
const DEFAULT_CHECKPOINT_MAX_BYTES = 64 * 1024;
/** `ngdpbase.jobs.shutdown-grace-ms` when it is not set: how long running jobs get to stop at shutdown. */
const DEFAULT_SHUTDOWN_GRACE_MS = 5_000;
/** Who holds a slot lock: this host, this process, this start. */
/**
 * One run between a backup and the restore of it (#1876): what admins are
 * told was done on the site and is no longer in the restored job state.
 */
export interface JobRunSince {
  jobId: string;
  startedAt: string;
  completedAt?: string;
  status: JobRunRecord['status'];
  error?: string;
}

/** The runs in `runs` started after `since`. */
function runsAfter(jobId: string, runs: JobRunRecord[], since: string): JobRunSince[] {
  const from = Date.parse(since);
  return runs
    .filter((r) => Number.isFinite(from) && Date.parse(r.startedAt) > from && r.status !== 'skipped')
    .map((r) => ({ jobId, startedAt: r.startedAt, status: r.status, ...(r.completedAt ? { completedAt: r.completedAt } : {}), ...(r.error ? { error: r.error } : {}) }));
}

const LOCK_OWNER = `${os.hostname()}:${process.pid}:${randomUUID()}`;

/**
 * Callback supplied to job run functions so they can push live progress
 * messages that the client can display while polling.
 */
export type ReportProgress = (message: string) => void;

/**
 * What a run is handed besides progress (#1715): who asked, as {@link JobContext}
 * — which stays flat and serialisable, so it is extended rather than changed —
 * and what only a running job needs.
 */
export interface JobRunContext extends JobContext {
  /** Aborted when the run times out. A long job checks it and stops. */
  signal: AbortSignal;
  /** The slot this run is for (ISO instant); null for a run nobody scheduled. */
  slot: string | null;
  /**
   * Set when this run picks up a slot an earlier attempt did not finish
   * (#1716): which attempt this is, the last checkpoint that attempt saved
   * (null if none), and why it ended. Null on a first attempt.
   */
  resume: { attempt: number; checkpoint: unknown; reason: string } | null;
  /**
   * Save a bookmark the next attempt receives as `resume.checkpoint`, e.g.
   * `{ doneThrough: 311 }`. JSON only; larger than
   * `ngdpbase.jobs.max-checkpoint-bytes` throws. Written at most once every
   * 5 s, the latest winning; deleted when the run succeeds, kept when it fails.
   * Kept only for a persisted scheduled job; elsewhere it is checked and dropped.
   */
  checkpoint(data: unknown): void;
}

/** What a resumed attempt carries over from the one before. */
interface Resume {
  runId: string;
  attempt: number;
  reason: string;
}

/** A slot an administrator asked to run again (#1718): the run's id, and who asked. */
interface Rerun {
  runId: string;
  requestedBy: JobContext;
}

type DrainItem = { slot: Date; resume?: Resume; rerun?: Rerun };

/** Why an administrator's action on a job was refused (#1718); `status` is the HTTP answer. */
export class JobActionError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409) {
    super(message);
    this.name = 'JobActionError';
  }
}

/** A scheduled job as the admin page shows it (#1718). */
export interface ScheduledJobView {
  id: string;
  displayName: string;
  /** The schedule in force, as written (a shorthand or an RRULE), and what it compiled to. */
  schedule: string;
  rrule: string;
  timeZone: string;
  catchUp: CatchUp;
  overlap: Overlap;
  maxAttempts: number;
  persist: boolean;
  /** False while `ngdpbase.jobs.<id>.enabled` is false: paused. */
  enabled: boolean;
  running: boolean;
  nextSlot: string | null;
  lastSlotDone: string | null;
  /** The run the state names as current: running, waiting for a retry, or interrupted. */
  current: JobRunRecord | null;
  /** History, newest first. A run with no slot was started by hand. */
  runs: JobRunRecord[];
}

/** A run that ended, as the /admin dashboard shows it (#2138). */
export interface LastJobRun {
  startedAt: string;
  completedAt: string;
  status: 'completed' | 'failed';
  /** The username who asked; null for a run its schedule started. */
  ranBy: string | null;
}

/** A job's newest ended run (#2138), from {@link BackgroundJobManager.lastFinishedRun}. */
export interface JobLastRun {
  jobId: string;
  displayName: string;
  /** Null when it has never run — or, with `sinceStart`, not since this server started. */
  lastRun: LastJobRun | null;
  /** The job's history is kept in memory only (a maintenance tick, or no job state open): it starts empty at each start. */
  sinceStart: boolean;
}

/**
 * A job type that can be registered with the BackgroundJobManager.
 */
export interface JobDefinition {
  /** Unique job type ID, e.g. 'pages.reindex' */
  id: string;
  /** Human-readable name shown in UI and notifications */
  displayName: string;
  /**
   * When to run by itself (#1715): an RRULE, or a shorthand such as
   * `end-of-month 06:00` (see `utils/schedule.ts`). Without one the job runs
   * only when enqueued. `ngdpbase.jobs.<id>.schedule` overrides it, and
   * `ngdpbase.jobs.<id>.enabled: false` stops it. An add-on's job may also be
   * set under `ngdpbase.addons.<slug>.jobs.<job>.schedule` / `.enabled`
   * (#1747); the `ngdpbase.jobs` key wins when both are present.
   */
  schedule?: ScheduleInput;
  /** Slots missed while the server was down or the job idle: `none`, `latest` (default) or `all` (newest 12). */
  catchUp?: CatchUp;
  /** Slots that came due while the job was still running: `queue` (default, one waits) or `skip`. */
  overlap?: Overlap;
  /**
   * Milliseconds a run may take before it is aborted and failed. Scheduled
   * jobs default to one hour; `0` is no limit, and must be asked for.
   * `ngdpbase.jobs.max-timeout-ms` caps it when set. A job that is only ever
   * enqueued has no limit unless it declares one.
   */
  timeout?: number;
  /**
   * For a scheduled job: keep slots, history and locks where a restart finds
   * them (default `true`). `false` keeps them in memory: no catch-up after a
   * restart and no lock, so only for harmless maintenance ticks.
   *
   * For a run started by hand (`enqueue`, Run now) (#1746): `true` declares
   * the job safe to run again, so a run a restart cut off is restarted, as the
   * person who asked. Default `false` for a job that is only enqueued — a run
   * of it that a restart cut off is reported, never repeated, because running
   * it twice could do harm (an import posting twice). A scheduled job's Run
   * now follows its `persist`.
   */
  persist?: boolean;
  /**
   * The permission a person needs to start this job (#1746), as the route
   * that enqueues it checks. Before a cut-off run is restarted as them, they
   * must still hold it; if they do not, the run is reported, not restarted.
   */
  permission?: string;
  /**
   * Attempts a scheduled slot gets (default 3, #1716). A failed attempt — an
   * error, a timeout, a failure result, or the server stopping mid-run — is
   * tried again after 1, 5, then 15 minutes, with the same run id and slot.
   * After the last, the slot is failed and the next slot runs as usual.
   */
  maxAttempts?: number;
  /**
   * A routine maintenance tick (#1721): a success is neither audited nor
   * notified — an every-minute sweep would bury both — while a failure is
   * both, as for any job. Set by {@link BackgroundJobManager.registerMaintenance}.
   */
  routine?: boolean;
  /**
   * For a scheduled job with `persist: false` (#2467): still keep each run's
   * outcome where a restart finds it, so the job's last run is not lost at a
   * restart. Its slots and locks stay in memory, so nothing is caught up and
   * the next run is still one interval after the start. Set by
   * {@link BackgroundJobManager.registerMaintenance}.
   */
  keepLastRun?: boolean;
  /**
   * The work to perform. Resolves with a JobResult.
   *
   * __`ctx` is mandatory (#631).__ Without it the actor this manager captured
   * at `enqueue` reached the audit record and stopped there: `job-started`
   * named who asked for a reindex while the reindex itself ran as nobody. That
   * is the exact shape P1 in docs/guides/security-developer-guide.md warns about — a
   * parameter that cannot carry provenance guarantees provenance is lost — and
   * it was true of this signature for the whole first version of #631.
   *
   * A handler that needs to make a permission decision or write a record uses
   * this; one that does neither still receives it, because a handler which can
   * quietly grow into taking an action must not be able to do so anonymously.
   */
  run: (reportProgress: ReportProgress, ctx: JobRunContext) => Promise<JobResult>;
}

/** A registered job with a schedule, and what the scheduler knows about it. */
interface ScheduledJob {
  def: JobDefinition;
  /** The schedule as registered, before any configuration override. */
  registered: ScheduleInput;
  /** The schedule in force, and the configured text it came from. */
  schedule: Schedule;
  source: string;
  catchUp: CatchUp;
  overlap: Overlap;
  timeoutMs: number;
  persist: boolean;
  maxAttempts: number;
  /** For `persist: false`: the state, held here. */
  memoryState: JobState | null;
  /** Running or waiting to run the slots chosen at the last look. */
  draining: boolean;
  /** When the job's last run in this process ended. */
  busyUntil: Date | null;
  /** The configured override last refused, so it is reported once. */
  refusedOverride: string | null;
}

/**
 * Result returned by a completed job run.
 */
export interface JobResult {
  success: boolean;
  /** e.g. "Scanned 14 327 files, added 12, updated 3" */
  summary?: string;
  error?: string;
}

/**
 * State of a single job run instance.
 */
export interface JobRun {
  runId: string;
  jobId: string;
  displayName: string;
  /** Who asked for this work, and from where (#631). */
  requestedBy: JobContext;
  status: 'pending' | 'running' | 'completed' | 'failed';
  /** Live progress message set by the job via reportProgress(); cleared on completion */
  progress?: string;
  /** For a scheduled run: its slot, its attempt, and why the attempt before it ended (#1716). */
  slot?: string;
  attempt?: number;
  resumeReason?: string;
  /** Set at shutdown (#1717): the run was stopped to be handed to the next process, not failed. */
  interrupted?: boolean;
  startedAt: Date;
  completedAt?: Date;
  result?: JobResult;
}

/**
 * BackgroundJobManager — async long-running admin operations.
 *
 * Managers and plugins register job types at startup via registerJob().
 * Callers enqueue a job by ID; the job runs in the background and the
 * caller can poll getStatus(runId) for progress.
 *
 * Only one instance of a given jobId runs at a time — duplicate enqueue
 * returns the existing runId.
 *
 * On completion, a system notification is posted via NotificationManager.
 */
class BackgroundJobManager extends BaseManager {
  /** Registered job types, keyed by jobId */
  private jobs: Map<string, JobDefinition> = new Map();

  /** All run records (completed runs are kept for status polling) */
  private runs: Map<string, JobRun> = new Map();

  /** Maps jobId → runId for currently active (pending/running) runs */
  private activeByJobId: Map<string, string> = new Map();

  /** Jobs with a schedule (#1715), keyed by jobId. */
  private scheduled: Map<string, ScheduledJob> = new Map();
  private stateProvider: JobStateProvider | null;
  private readonly clock: () => Date;
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  /** Scheduled runs in progress, so a caller can wait for them. */
  private drains: Set<Promise<void>> = new Set();
  /** Jobs whose runs a restart cut off have been looked for, since this start (#1746). */
  private recovered: Set<string> = new Set();
  /** Set once shutdown begins: no slot starts after it (#1717). */
  private stopping = false;
  private handedOff: Promise<void> | null = null;
  /**
   * #1892: why no job runs — the application database is configured but could
   * not be opened safely, and the site is in maintenance mode. Jobs still
   * register; none starts, on a schedule or by hand, until a restart opens it.
   */
  private held: string | null = null;
  /** Each running job's abort, by run id. */
  private controllers: Map<string, AbortController> = new Map();
  /** For each running scheduled run: write it as interrupted and let go of its slot. */
  private handoffs: Map<string, () => Promise<void>> = new Map();
  /** `ngdpbase.jobs.state.dir`, when job state is files: what a backup copies (#1876). */
  private stateDir: string | null = null;
  /**
   * The job state was put back from a backup at this start (#1876): every
   * job then starts from now — no slot since the backup is caught up, and a
   * run unfinished in the backup is closed, never resumed or retried. Jobs
   * are never re-run because of a restore.
   */
  private restoredAtStart = false;
  /** Jobs whose restored state has been settled, since this start. */
  private settledAfterRestore: Set<string> = new Set();
  /** The runs found in the live file state before a restore replaced it (#1876). */
  private runsReplacedAtStart: JobRunSince[] = [];

  /**
   * @param options - for tests: a state provider in place of the configured
   *   one, and the clock.
   */
  private readonly checkpointThrottleMs: number;

  constructor(engine: WikiEngine, options: { stateProvider?: JobStateProvider; now?: () => Date; checkpointThrottleMs?: number } = {}) {
    super(engine);
    this.stateProvider = options.stateProvider ?? null;
    this.clock = options.now ?? (() => new Date());
    this.checkpointThrottleMs = options.checkpointThrottleMs ?? CHECKPOINT_THROTTLE_MS;
  }

  async initialize(config: Record<string, unknown> = {}): Promise<void> {
    await super.initialize(config);
    // #1715: where scheduled jobs keep their slots. Opened here, after
    // DatabaseManager, so `auto` can see whether the application database is
    // open; a backend that cannot be used stops the server, naming the key.
    const configManager = this.configManager();
    // #1892: the job state may live in the database, and a job (a backup
    // above all) may need it. Held, not run on a substitute: a backup taken
    // without it would rotate out the backups that have it.
    const unavailable = this.engine.getManager<{ getUnavailableReason?(): string | null }>('DatabaseManager')?.getUnavailableReason?.() ?? null;
    if (unavailable) {
      this.held = 'The application database is not available, so no scheduled or hand-started job runs until a restart opens it — the critical notification about it says why and how to fix it (#1892)';
      logger.error(`[BackgroundJobManager] ${this.held}`);
      // #2354: the dashboard says it in plain words; the cause is the Database item.
      this.markDegraded('No scheduled jobs are running, because the database is not available. Fix the database problem shown here, then restart the site.');
      return;
    }
    if (!this.stateProvider && configManager) {
      const database = this.engine.getManager<{ isEnabled(): boolean; getHandle<H>(): H }>('DatabaseManager');
      const backend = selectJobStateBackend(configManager.getProperty('ngdpbase.jobs.state.provider', 'auto'), database?.isEnabled() ?? false);
      const limits = { historyLimit: Number(configManager.getProperty('ngdpbase.jobs.history-limit', 50)), checkpointMaxBytes: this.checkpointMaxBytes() };
      if (backend === 'sqlite' && database) {
        this.stateProvider = new SqliteJobStateProvider(database.getHandle(), limits);
        // #1876: the job state is in the database, which DatabaseManager restored before this start.
        this.restoredAtStart = this.engine.getManager<{ restoredAtStart?(): boolean }>('DatabaseManager')?.restoredAtStart?.() ?? false;
        if (this.restoredAtStart) this.runsReplacedAtStart = this.readReplacedDatabaseRuns();
      } else {
        this.stateDir = configManager.getResolvedDataPath('ngdpbase.jobs.state.dir', './data/jobs');
        this.noteRestoreAtStart(this.stateDir);
        this.stateProvider = new FileJobStateProvider(this.stateDir, limits);
      }
      if (this.restoredAtStart) logger.warn('[BackgroundJobManager] Job state was restored from a backup: every job starts from now, nothing since the backup is caught up, and a run unfinished in the backup is not run again (#1876)');
      logger.info(`BackgroundJobManager initialized (scheduled-job state: ${backend})`);
      return;
    }
    logger.info('BackgroundJobManager initialized');
  }

  private checkpointMaxBytes(): number {
    return Number(this.setting('ngdpbase.jobs.max-checkpoint-bytes', DEFAULT_CHECKPOINT_MAX_BYTES));
  }

  private configManager(): ConfigurationManager | null {
    return this.engine?.getManager?.<ConfigurationManager>('ConfigurationManager') ?? null;
  }

  private setting<T>(key: string, fallback: T): T {
    return (this.configManager()?.getProperty(key, fallback) ?? fallback) as T;
  }

  /**
   * Register a job type. Called at startup by managers and plugins.
   *
   * A job with a `schedule` is also scheduled (#1715). Its schedule, catch-up,
   * overlap and timeout are checked here, so a mistake is the author's error
   * at startup rather than a job that silently never runs.
   *
   * @throws Error naming what is wrong with a scheduled job's declaration
   */
  registerJob(def: JobDefinition): void {
    if (this.jobs.has(def.id)) {
      logger.warn(`[BackgroundJobManager] Job '${def.id}' already registered — overwriting`);
    }
    if (def.schedule !== undefined) {
      this.scheduled.set(def.id, this.compileScheduled(def));
    } else {
      this.scheduled.delete(def.id);
    }
    this.jobs.set(def.id, def);
    logger.debug(`[BackgroundJobManager] Registered job: ${def.id} (${def.displayName})`);
  }

  /**
   * A routine maintenance tick (#1721): work whose next run does the same
   * job, so a missed run costs nothing — a sweep, a retention purge, a folder
   * rescan. One declaration for all of them, in place of a hand-rolled
   * `setInterval`: it runs every `everyMs` (in whole minutes, at least one),
   * catches nothing up, keeps nothing across a restart, never overlaps
   * itself, and reports only failures. It is listed on Admin → Scheduled Jobs
   * like any job, and can be run, paused or rescheduled from there.
   *
   * `everyMs` 0 or less registers the job without a schedule: it stops
   * recurring, and can still be run by hand. `keepLastRun` keeps the outcome
   * of each scheduled run across a restart (#2467), and nothing else.
   */
  registerMaintenance(spec: { id: string; displayName: string; everyMs: number; keepLastRun?: boolean; run: (ctx: JobRunContext) => Promise<string | void> }): void {
    const def: JobDefinition = {
      id: spec.id,
      displayName: spec.displayName,
      routine: true,
      ...(spec.keepLastRun ? { keepLastRun: true } : {}),
      run: async (_progress, ctx) => {
        const summary = await spec.run(ctx);
        return { success: true, summary: summary ?? undefined };
      }
    };
    if (!(spec.everyMs > 0)) {
      this.registerJob(def);
      return;
    }
    const minutes = Math.max(1, Math.round(spec.everyMs / 60_000));
    if (minutes * 60_000 !== spec.everyMs) {
      logger.info(`[BackgroundJobManager] '${spec.id}' runs every ${minutes} minute(s): its ${spec.everyMs} ms interval, in whole minutes`);
    }
    this.registerJob({ ...def, schedule: `every ${minutes}m`, catchUp: 'none', overlap: 'skip', persist: false, maxAttempts: 1 });
  }

  private compileScheduled(def: JobDefinition): ScheduledJob {
    const where = `Scheduled job '${def.id}'`;
    const catchUp = def.catchUp ?? 'latest';
    const overlap = def.overlap ?? 'queue';
    const persist = def.persist ?? true;
    if (!['none', 'latest', 'all'].includes(catchUp)) throw new Error(`${where}: catchUp '${String(catchUp)}' is not one of none, latest, all`);
    if (!['queue', 'skip'].includes(overlap)) throw new Error(`${where}: overlap '${String(overlap)}' is not one of queue, skip`);
    if (persist) {
      assertJobId(def.id);
      if (!this.stateProvider && !this.held) throw new Error(`${where}: persist is true but no scheduled-job state is open — register it after BackgroundJobManager has initialized`);
    }
    const timeoutMs = this.timeoutFor(def, DEFAULT_TIMEOUT_MS);
    const maxAttempts = def.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) throw new Error(`${where}: maxAttempts must be a whole number, 1 or more`);
    const override = this.configured(def.id, 'schedule');
    const job: ScheduledJob = {
      def,
      registered: def.schedule as ScheduleInput,
      schedule: this.compile(def.schedule as ScheduleInput, where),
      source: sourceOf(def.schedule as ScheduleInput),
      catchUp, overlap, timeoutMs, persist, maxAttempts,
      memoryState: null,
      draining: false,
      busyUntil: null,
      refusedOverride: null
    };
    if (typeof override?.value === 'string' && override.value.trim()) this.applyOverride(job, override.value, override.key);
    return job;
  }

  /** A run's time limit: the job's own, else `fallback`, capped by `ngdpbase.jobs.max-timeout-ms` when set. */
  private timeoutFor(def: JobDefinition, fallback: number): number {
    const declared = def.timeout ?? fallback;
    if (typeof declared !== 'number' || !Number.isFinite(declared) || declared < 0) {
      throw new Error(`Job '${def.id}': timeout must be milliseconds, 0 or more`);
    }
    const cap = Number(this.setting('ngdpbase.jobs.max-timeout-ms', 0));
    if (cap > 0 && (declared === 0 || declared > cap)) return cap;
    return declared;
  }

  /**
   * The time zone the scheduler runs a schedule in when the schedule names
   * none (#1998): `ngdpbase.default.timezone`, UTC when it is not set. Read
   * each call, as the schedules are. An add-on's job passes it, with its
   * `ctx.slot`, to `host.zonedParts` to learn the slot's local month or day.
   * A schedule that names its own `tz` runs in that zone instead.
   */
  scheduleTimeZone(): string {
    return String(this.setting('ngdpbase.default.timezone', 'UTC'));
  }

  private compile(input: ScheduleInput, where: string): Schedule {
    try {
      return parseSchedule(input, {
        defaultTimeZone: this.scheduleTimeZone(),
        minIntervalMs: Number(this.setting('ngdpbase.jobs.min-interval-ms', 60_000))
      });
    } catch (err) {
      throw new Error(`${where}: ${(err as Error).message}`, { cause: err });
    }
  }

  /**
   * A job's configured `schedule` or `enabled` (#1747), and the key it came
   * from. One rule per field: `ngdpbase.jobs.<id>.<field>` when that key is
   * present (Pause / Resume writes it, so Resume beats an add-on's `false`),
   * else `ngdpbase.addons.<slug>.jobs.<job>.<field>`, where `<slug>` is the id
   * up to its first dot and `<job>` the rest. Null when neither is present.
   */
  private configured(id: string, field: 'schedule' | 'enabled'): { key: string; value: unknown } | null {
    const keys = [`ngdpbase.jobs.${id}.${field}`];
    const dot = id.indexOf('.');
    if (dot > 0 && dot < id.length - 1) keys.push(`ngdpbase.addons.${id.slice(0, dot)}.jobs.${id.slice(dot + 1)}.${field}`);
    for (const key of keys) {
      const value = this.setting<unknown>(key, null);
      if (value !== null && value !== undefined) return { key, value };
    }
    return null;
  }

  /**
   * The configured schedule (`ngdpbase.jobs.<id>.schedule` or the add-on's own
   * key, see `configured`) in place of the registered schedule. One that does
   * not compile is refused, reported once, and the schedule in force stays.
   */
  private applyOverride(job: ScheduledJob, text: string, key: string): void {
    if (text === job.source || text === job.refusedOverride) return;
    try {
      job.schedule = this.compile(text, key);
      job.source = text;
      job.refusedOverride = null;
    } catch (err) {
      job.refusedOverride = text;
      logger.error(`[BackgroundJobManager] ${(err as Error).message} — keeping the schedule in force (${job.source})`);
    }
  }

  /** The configured schedule and switch, read each look so an admin change applies without a restart. */
  private refreshFromConfig(job: ScheduledJob): boolean {
    const override = this.configured(job.def.id, 'schedule');
    if (typeof override?.value === 'string' && override.value.trim()) {
      this.applyOverride(job, override.value, override.key);
    } else if (job.source !== sourceOf(job.registered)) {
      job.schedule = this.compile(job.registered, `Scheduled job '${job.def.id}'`);
      job.source = sourceOf(job.registered);
    }
    return this.configured(job.def.id, 'enabled')?.value !== false;
  }

  /**
   * Start looking for due slots (#1715). Called once the engine and its
   * add-ons are up, so a catch-up run never meets a manager still starting.
   */
  startScheduler(): void {
    if (this.held) {
      logger.error(`[BackgroundJobManager] Scheduler not started: ${this.held}`);
      return;
    }
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick(); }, TICK_MS);
    this.timer.unref();
    void this.tick();
    logger.info(`[BackgroundJobManager] Scheduler started: ${this.scheduled.size} scheduled job(s)`);
  }

  /**
   * One look at every scheduled job: record the slots passed over, and start
   * the ones chosen. Public so tests can drive the clock.
   */
  async tick(): Promise<void> {
    if (this.ticking || this.stopping || this.held) return;
    this.ticking = true;
    try {
      await this.recoverHandRuns();
      for (const job of this.scheduled.values()) {
        try {
          await this.look(job);
        } catch (err) {
          logger.error(`[BackgroundJobManager] Scheduling '${job.def.id}' failed:`, err);
        }
      }
    } finally {
      this.ticking = false;
    }
  }

  private async look(job: ScheduledJob): Promise<void> {
    if (!this.refreshFromConfig(job)) return;
    if (job.draining || this.activeByJobId.has(job.def.id)) return;

    const now = this.clock();
    const rule = ruleKey(job.schedule);
    const state = await this.loadState(job);

    if (this.restoredAtStart && !this.settledAfterRestore.has(job.def.id)) {
      this.settledAfterRestore.add(job.def.id);
      if (state) {
        await this.settleAfterRestore(job, state, rule, now);
        return;
      }
    }

    if (!state || state.rule !== rule) {
      // A job seen for the first time starts from now. So does a changed
      // rule: nothing is caught up for the rule it replaced.
      if (state?.rule) await this.recordScheduleChange(job, state.rule, rule);
      await this.saveState(job, {
        jobId: job.def.id,
        lastSlotDone: state?.lastSlotDone ?? null,
        nextSlot: isoOrNull(job.schedule.nextSlot(now)),
        current: state?.current ?? null,
        rule
      });
      return;
    }
    if (state.current && await this.handleUnfinished(job, state, now)) return;
    if (!state.nextSlot || Date.parse(state.nextSlot) > now.getTime()) return;

    const due = job.schedule.slotsBetween(new Date(state.nextSlot), now);
    if (due.length === 0) {
      await this.saveState(job, { ...state, nextSlot: isoOrNull(job.schedule.nextSlot(now)) });
      return;
    }
    const { run, skip } = selectSlots({ due, now, busyUntil: job.busyUntil, onTimeMs: ON_TIME_MS, catchUp: job.catchUp, overlap: job.overlap });
    const after = isoOrNull(job.schedule.nextSlot(due[due.length - 1]));
    if (skip.length > 0) await this.recordSkipped(job, skip, run.length === 0 ? 'missed' : 'not chosen');

    if (run.length === 0) {
      await this.saveState(job, { ...state, nextSlot: after });
      return;
    }
    this.startDrain(job, run.map((slot) => ({ slot })), after);
  }

  /**
   * A run the state still names as current, which this process is not
   * running (#1716). True when it takes this look: it is held by another
   * server, waiting out its backoff, or being resumed now.
   */
  private async handleUnfinished(job: ScheduledJob, state: JobState, now: Date): Promise<boolean> {
    const current = state.current as JobRunRecord;
    if (!current.slot) return false;
    const provider = job.persist ? this.stateProvider : null;

    if (current.status === 'running') {
      // Its lock is still held: a live server is running it (a rolling update).
      if (provider && !(await provider.takeLock(job.def.id, current.slot, LOCK_OWNER, LOCK_TTL_MS))) return true;
      await provider?.releaseLock(job.def.id, current.slot, LOCK_OWNER);
      return this.afterFailedAttempt(job, current, 'the server stopped during the run', now);
    }
    if (current.status === 'interrupted') {
      // Handed off at shutdown (#1717): picked up at once, and not counted as an attempt.
      this.startDrain(job, [{ slot: new Date(current.slot), resume: { runId: current.runId, attempt: current.attempt, reason: 'interrupted' } }], null);
      return true;
    }
    if (current.status === 'failed' && current.retryAt) {
      if (Date.parse(current.retryAt) > now.getTime()) return true;
      this.startDrain(job, [{ slot: new Date(current.slot), resume: { runId: current.runId, attempt: current.attempt + 1, reason: current.error ?? 'failed' } }], null);
      return true;
    }
    return false;
  }

  /**
   * An attempt failed. With attempts left, the slot waits out its backoff and
   * is tried again (true: the job waits). After the last, the slot is failed
   * for good, audited, and the job goes on to its next slot (false).
   */
  private async afterFailedAttempt(job: ScheduledJob, record: JobRunRecord, error: string, now: Date): Promise<boolean> {
    const provider = job.persist ? this.stateProvider : null;
    const state = (await this.loadState(job)) ?? emptyState(job, ruleKey(job.schedule));
    const ended = { ...record, status: 'failed' as const, error, completedAt: record.completedAt ?? now.toISOString() };

    if (record.attempt < job.maxAttempts) {
      const wait = BACKOFF_MS[Math.min(record.attempt, BACKOFF_MS.length) - 1];
      const retrying: JobRunRecord = { ...ended, retryAt: new Date(now.getTime() + wait).toISOString() };
      await this.saveState(job, { ...state, current: retrying });
      await provider?.recordRun(job.def.id, retrying);
      logger.warn(`[BackgroundJobManager] '${job.def.id}' slot ${record.slot} attempt ${record.attempt} of ${job.maxAttempts} failed (${error}) — trying again at ${retrying.retryAt}`);
      return true;
    }

    const final: JobRunRecord = { ...ended, error: `${error} (attempt ${record.attempt} of ${job.maxAttempts}; not tried again)` };
    await this.saveState(job, { ...state, current: null, nextSlot: this.nextSlotAfter(job, state.nextSlot, record.slot) });
    await provider?.recordRun(job.def.id, final);
    logger.error(`[BackgroundJobManager] '${job.def.id}' slot ${record.slot} failed after ${record.attempt} attempt(s): ${error}`);
    await this.recordSchedulerEvent(job.def, AUDIT_EVENT.JOB_FAILED, 'job-failed', { runId: record.runId, slot: record.slot, attempt: record.attempt, maxAttempts: job.maxAttempts }, final.error as string, this.schedulerContext(job));
    return false;
  }

  /** The job's next slot once `slot` is handled: never earlier than the one already recorded. */
  private nextSlotAfter(job: ScheduledJob, recorded: string | null, slot: string | null): string | null {
    if (!slot) return recorded;
    if (recorded && Date.parse(recorded) > Date.parse(slot)) return recorded;
    return isoOrNull(job.schedule.nextSlot(new Date(slot)));
  }

  private startDrain(job: ScheduledJob, items: DrainItem[], after: string | null): void {
    if (this.stopping) return;
    job.draining = true;
    const drained: Promise<void> = this.drain(job, items, after).catch((err: unknown) => {
      logger.error(`[BackgroundJobManager] Scheduled job '${job.def.id}' stopped draining:`, err);
    }).finally(() => {
      job.draining = false;
      job.busyUntil = this.clock();
      this.drains.delete(drained);
    });
    this.drains.add(drained);
  }

  // ---------------------------------------------------------------------------
  // What an administrator sees and does (#1718). The routes check permission;
  // these refuse what would break the scheduler's own rules.
  // ---------------------------------------------------------------------------

  /** Every scheduled job, its state and its recent history. */
  async listScheduledJobs(): Promise<ScheduledJobView[]> {
    const views: ScheduledJobView[] = [];
    for (const job of this.scheduled.values()) views.push(await this.viewOf(job, true));
    return views;
  }

  /**
   * Every scheduled job's id and display name, as `listScheduledJobs` names
   * them, without reading their state — for the admin roles page's Jobs part
   * (#2067).
   */
  scheduledJobNames(): Array<{ id: string; displayName: string }> {
    return [...this.scheduled.values()].map((job) => ({ id: job.def.id, displayName: job.def.displayName }));
  }

  /**
   * One scheduled job as `listScheduledJobs` shows it, without its run
   * history, or null when no job of that id is scheduled. For a manager that
   * shows its own job's next run (BackupManager, #1563) without reading every
   * job's history.
   */
  async scheduledJobView(jobId: string): Promise<ScheduledJobView | null> {
    const job = this.scheduled.get(jobId);
    return job ? this.viewOf(job, false) : null;
  }

  /**
   * The newest run of a job that ended, completed or failed, and who asked
   * for it (#2138) — what the /admin dashboard shows under Reindex and
   * Rebuild. Read from the history already kept: the job state, and this
   * process's own runs for what the state does not hold (a maintenance tick,
   * or no state open). Null when no job of that id is registered.
   */
  async lastFinishedRun(jobId: string): Promise<JobLastRun | null> {
    const def = this.jobs.get(jobId);
    if (!def) return null;
    const provider = this.stateProvider && isFileSafeJobId(jobId) ? this.stateProvider : null;
    const job = this.scheduled.get(jobId);
    const ended: LastJobRun[] = [];
    for (const r of provider ? await provider.listRuns(jobId) : []) {
      if ((r.status === 'completed' || r.status === 'failed') && r.completedAt) {
        ended.push({ startedAt: r.startedAt, completedAt: r.completedAt, status: r.status, ranBy: r.slot !== null && !r.requestedBy ? null : r.requestedBy?.username ?? null });
      }
    }
    for (const run of this.runs.values()) {
      if (run.jobId !== jobId || !run.completedAt || (run.status !== 'completed' && run.status !== 'failed')) continue;
      ended.push({
        startedAt: run.startedAt.toISOString(),
        completedAt: run.completedAt.toISOString(),
        status: run.status,
        ranBy: run.requestedBy.origin === 'schedule' ? null : run.requestedBy.username
      });
    }
    const latest = ended.reduce<LastJobRun | null>((best, r) => (!best || r.completedAt > best.completedAt || (r.completedAt === best.completedAt && r.startedAt > best.startedAt) ? r : best), null);
    return { jobId, displayName: def.displayName, lastRun: latest, sinceStart: !provider || (job ? !job.persist && !def.keepLastRun : false) };
  }

  private async viewOf(job: ScheduledJob, withRuns: boolean): Promise<ScheduledJobView> {
    const enabled = this.refreshFromConfig(job);
    const state = await this.loadState(job);
    const runs = withRuns && job.persist && this.stateProvider ? await this.stateProvider.listRuns(job.def.id) : [];
    return {
      id: job.def.id,
      displayName: job.def.displayName,
      schedule: job.source,
      rrule: job.schedule.rrule,
      timeZone: job.schedule.timeZone,
      catchUp: job.catchUp,
      overlap: job.overlap,
      maxAttempts: job.maxAttempts,
      persist: job.persist,
      enabled,
      running: job.draining || this.activeByJobId.has(job.def.id),
      nextSlot: state?.nextSlot ?? null,
      lastSlotDone: state?.lastSlotDone ?? null,
      current: state?.current ?? null,
      runs
    };
  }

  private scheduledOrThrow(jobId: string): ScheduledJob {
    const job = this.scheduled.get(jobId);
    if (!job) throw new JobActionError(`'${jobId}' is not a scheduled job`, 404);
    return job;
  }

  /** Refused while the job runs, waits for a retry, or the server is stopping: one run of a job at a time. */
  private async assertIdle(job: ScheduledJob): Promise<void> {
    if (this.held) throw new JobActionError(this.held, 409);
    if (this.stopping) throw new JobActionError('The server is shutting down', 409);
    if (job.draining || this.activeByJobId.has(job.def.id)) throw new JobActionError(`'${job.def.id}' is running`, 409);
    const current = (await this.loadState(job))?.current;
    if (current) throw new JobActionError(`'${job.def.id}' has an unfinished run (${current.status}${current.retryAt ? `, retry at ${current.retryAt}` : ''}) — retry it or let it finish first`, 409);
  }

  /**
   * Run a scheduled job now, outside its schedule (#1611 §9). As the person
   * who asked, with their permissions. It is no slot: it marks no slot done
   * and catches nothing up. Slots that come due while it runs follow the job's
   * overlap rule, as for any run. A restart that cuts it off restarts it, as
   * for any run started by hand (#1746). Returns the run id.
   */
  async runNow(jobId: string, requestedBy: JobContext): Promise<string> {
    const job = this.scheduledOrThrow(jobId);
    await this.assertIdle(job);
    return this.startHandRun(job.def, requestedBy, null);
  }

  /**
   * Run one slot again, under its own key (#1611 §9): one the scheduler
   * skipped, or one that failed for good. As the person who asked. Success
   * marks that slot done; the job's next slot does not move. Returns the run id.
   */
  async rerunSlot(jobId: string, slot: string, requestedBy: JobContext): Promise<string> {
    const job = this.scheduledOrThrow(jobId);
    const t = Date.parse(slot);
    if (Number.isNaN(t)) throw new JobActionError(`'${slot}' is not a slot`, 400);
    const slotIso = new Date(t).toISOString();
    await this.assertIdle(job);
    const runs = job.persist && this.stateProvider ? await this.stateProvider.listRuns(jobId) : [];
    const ofSlot = runs.filter((r) => r.slot === slotIso);
    if (ofSlot.length === 0) throw new JobActionError(`'${jobId}' has no record of slot ${slotIso}`, 404);
    if (ofSlot.some((r) => r.status === 'completed')) throw new JobActionError(`Slot ${slotIso} of '${jobId}' already completed`, 409);
    const runId = randomUUID();
    this.startDrain(job, [{ slot: new Date(t), rerun: { runId, requestedBy: withoutKeyHandle(requestedBy) } }], null);
    return runId;
  }

  /**
   * Try a run that is waiting out its backoff now, rather than at its retry
   * time (#1611 §9). Counts as its next attempt, like any retry.
   */
  async retryNow(jobId: string, requestedBy: JobContext): Promise<void> {
    const job = this.scheduledOrThrow(jobId);
    if (this.held) throw new JobActionError(this.held, 409);
    if (job.draining || this.activeByJobId.has(jobId)) throw new JobActionError(`'${jobId}' is running`, 409);
    const state = await this.loadState(job);
    const current = state?.current;
    if (!state || !current || current.status !== 'failed' || !current.retryAt) {
      throw new JobActionError(`'${jobId}' has no run waiting for a retry`, 409);
    }
    await this.saveState(job, { ...state, current: { ...current, retryAt: this.clock().toISOString() } });
    await this.recordSchedulerEvent(job.def, AUDIT_EVENT.JOB_RETRY, 'job-retry', { runId: current.runId, slot: current.slot, attempt: current.attempt + 1 }, `retried now by ${requestedBy.username}`, requestedBy);
    void this.tick();
  }

  /** Resolves once every scheduled run started so far has finished. */
  async whenIdle(): Promise<void> {
    while (this.drains.size > 0) await Promise.all([...this.drains]);
  }

  /**
   * Run the chosen slots one at a time, oldest first. A slot that fails with
   * attempts left stops the drain: the job waits for its retry, and the slots
   * after it are looked at again once it is done. `after` is the next slot
   * once all are handled; null leaves it to each run.
   */
  private async drain(job: ScheduledJob, items: DrainItem[], after: string | null): Promise<void> {
    for (const { slot, resume, rerun } of items) {
      if (!resume && !rerun) {
        // Until a slot's run starts it is still the next one, so a restart finds it due.
        const state = await this.loadState(job);
        await this.saveState(job, { ...(state ?? emptyState(job, ruleKey(job.schedule))), nextSlot: slot.toISOString() });
      }
      if (this.stopping) return;
      if (await this.runSlot(job, slot, resume, rerun) === 'retry') return;
    }
    if (after === null) return;
    const state = await this.loadState(job);
    await this.saveState(job, { ...(state ?? emptyState(job, ruleKey(job.schedule))), nextSlot: after });
  }

  /** One attempt at one slot. `retry` when it failed with attempts left. */
  private async runSlot(job: ScheduledJob, slot: Date, resume?: Resume, rerun?: Rerun): Promise<'done' | 'retry' | 'held'> {
    // Shutdown began: the slot is left as the next one, and the next start runs it.
    if (this.stopping) return 'retry';
    const slotIso = slot.toISOString();
    const provider = job.persist ? this.stateProvider : null;
    if (provider && !(await provider.takeLock(job.def.id, slotIso, LOCK_OWNER, LOCK_TTL_MS))) {
      // Another server holds this slot (a rolling update): it runs and records it.
      logger.info(`[BackgroundJobManager] '${job.def.id}' slot ${slotIso} is held by another server — leaving it`);
      return 'held';
    }
    const heartbeat = provider
      ? setInterval(() => { void provider.renewLock(job.def.id, slotIso, LOCK_OWNER, LOCK_TTL_MS); }, LOCK_RENEW_MS)
      : null;
    heartbeat?.unref();

    // A slot an administrator reran runs as them (#1718); every other slot as
    // the job itself (#1999): the system principal's context naming the job,
    // which decides as `job:<id>` when a policy names the job, else with the
    // system principal's roles, as before.
    const requestedBy = rerun?.requestedBy
      ?? markJobContext({ ...scheduleContext(this.engine, `${job.schedule.rrule} slot ${slotIso}${resume ? ` (attempt ${resume.attempt}, resumed: ${resume.reason})` : ''}`), job: job.def.id });
    const runId = rerun?.runId ?? resume?.runId ?? randomUUID();
    const attempt = resume?.attempt ?? 1;
    const run: JobRun = {
      runId, jobId: job.def.id, displayName: job.def.displayName, requestedBy, status: 'pending', startedAt: this.clock(),
      slot: slotIso, attempt, ...(resume ? { resumeReason: resume.reason } : {})
    };
    this.runs.set(runId, run);
    this.activeByJobId.set(job.def.id, runId);

    // A slot runs as the system principal (null); a slot an administrator reran, as them (#1718).
    const record: JobRunRecord = { runId, slot: slotIso, startedAt: run.startedAt.toISOString(), attempt, status: 'running', requestedBy: rerun?.requestedBy ?? null };
    const before = await this.loadState(job);
    await this.saveState(job, { ...(before ?? emptyState(job, ruleKey(job.schedule))), current: record });
    await provider?.recordRun(job.def.id, record);

    const checkpoint = resume && provider ? await provider.loadCheckpoint(job.def.id, runId) : null;
    const writer = this.checkpointWriter(provider, job.def.id, runId);
    let outcome: 'done' | 'retry' = 'done';

    // #1717: the run as handed to the next process — its last checkpoint
    // written, marked interrupted (not an attempt), its slot let go. Called by
    // the run's own ending when shutdown stopped it, or by `handOff` for a job
    // that did not stop within the grace period. Whichever comes first writes.
    let settled = false;
    const handOffRun = async (): Promise<void> => {
      if (settled) return;
      settled = true;
      if (heartbeat) clearInterval(heartbeat);
      await writer.flush();
      const interrupted: JobRunRecord = { ...record, status: 'interrupted', completedAt: this.clock().toISOString() };
      const state = await this.loadState(job);
      await this.saveState(job, { ...(state ?? emptyState(job, ruleKey(job.schedule))), current: interrupted });
      await provider?.recordRun(job.def.id, interrupted);
      await provider?.releaseLock(job.def.id, slotIso, LOCK_OWNER);
      logger.info(`[BackgroundJobManager] '${job.def.id}' slot ${slotIso} handed off at shutdown (attempt ${attempt}); the next start resumes it`);
      await this.recordSchedulerEvent(job.def, AUDIT_EVENT.JOB_INTERRUPTED, 'job-interrupted', { runId, slot: slotIso, attempt }, `slot ${slotIso} interrupted by shutdown`, this.schedulerContext(job));
    };
    this.handoffs.set(runId, handOffRun);

    try {
      await this.executeJob(job.def, run, {
        slot: slotIso,
        timeoutMs: job.timeoutMs,
        resume: resume ? { attempt, checkpoint: checkpoint ?? null, reason: resume.reason } : null,
        checkpoint: writer.checkpoint
      });
    } finally {
      this.handoffs.delete(runId);
      if (settled || (run.interrupted && run.status !== 'completed')) {
        await handOffRun();
        outcome = 'retry';
      } else {
        settled = true;
        if (heartbeat) clearInterval(heartbeat);
        await writer.flush();
        const completedAt = (run.completedAt ?? this.clock()).toISOString();
        await this.keepLastRun(job, { ...record, status: run.status === 'completed' ? 'completed' : 'failed', completedAt, ...(run.status === 'completed' ? {} : { error: run.result?.error ?? 'failed' }) });
        if (run.status === 'completed') {
          const after = await this.loadState(job);
          await this.saveState(job, {
            ...(after ?? emptyState(job, ruleKey(job.schedule))),
            current: null,
            // A rerun of an old slot does not move the last slot done backwards (#1718).
            lastSlotDone: after?.lastSlotDone && after.lastSlotDone > slotIso ? after.lastSlotDone : slotIso,
            nextSlot: this.nextSlotAfter(job, after?.nextSlot ?? null, slotIso)
          });
          await provider?.recordRun(job.def.id, { ...record, status: 'completed', completedAt });
          await provider?.clearCheckpoint(job.def.id, runId);
        } else if (await this.afterFailedAttempt(job, { ...record, completedAt }, run.result?.error ?? 'failed', this.clock())) {
          outcome = 'retry';
        }
        await provider?.releaseLock(job.def.id, slotIso, LOCK_OWNER);
      }
    }
    return outcome;
  }

  /** The outcome of a scheduled run of a `keepLastRun` job whose slots are in memory only (#2467). A write that fails is logged: the run itself is not undone. */
  private async keepLastRun(job: ScheduledJob, record: JobRunRecord): Promise<void> {
    if (job.persist || !job.def.keepLastRun || !this.stateProvider || !isFileSafeJobId(job.def.id)) return;
    try {
      await this.stateProvider.recordRun(job.def.id, record);
    } catch (err) {
      logger.error(`[BackgroundJobManager] '${job.def.id}' run ${record.runId} could not be kept for after a restart:`, err);
    }
  }

  /**
   * A run's `ctx.checkpoint` (#1716). The size is checked at once, so an
   * oversize checkpoint throws to the job. Writes are at most one per
   * throttle interval, the latest winning, and `flush` writes what is still
   * waiting. Without a provider (not persisted) a checkpoint is checked and dropped.
   */
  private checkpointWriter(provider: JobStateProvider | null, jobId: string, runId: string): { checkpoint: (data: unknown) => void; flush: () => Promise<void> } {
    const maxBytes = this.checkpointMaxBytes();
    const throttleMs = this.checkpointThrottleMs;
    let pending: { data: unknown } | null = null;
    let lastWrite = 0;
    let timer: NodeJS.Timeout | null = null;
    let writing: Promise<void> = Promise.resolve();

    const write = (): void => {
      timer = null;
      if (!pending || !provider) return;
      const { data } = pending;
      pending = null;
      lastWrite = Date.now();
      writing = writing
        .then(() => provider.saveCheckpoint(jobId, runId, data))
        .catch((err: unknown) => { logger.warn(`[BackgroundJobManager] '${jobId}' checkpoint not saved:`, err); });
    };

    return {
      checkpoint: (data: unknown): void => {
        checkpointJson(data, maxBytes);
        if (!provider) return;
        pending = { data };
        if (timer) return;
        const wait = lastWrite + throttleMs - Date.now();
        if (wait <= 0) {
          write();
        } else {
          timer = setTimeout(write, wait);
          timer.unref();
        }
      },
      flush: async (): Promise<void> => {
        if (timer) {
          clearTimeout(timer);
          write();
        }
        await writing;
      }
    };
  }

  private async loadState(job: ScheduledJob): Promise<JobState | null> {
    if (!job.persist) return job.memoryState;
    // #1892: held with no state open, a persisted job shows no state rather than failing the page.
    if (!this.stateProvider) return null;
    return this.stateProvider.getState(job.def.id);
  }

  private async saveState(job: ScheduledJob, state: JobState): Promise<void> {
    if (!job.persist) {
      job.memoryState = state;
      return;
    }
    await (this.stateProvider as JobStateProvider).putState(state);
  }

  /**
   * Slots passed over are recorded, never dropped: one audit event for the
   * lot, and the newest of them in the job's history (#1611 §2).
   */
  private async recordSkipped(job: ScheduledJob, slots: Date[], reason: 'missed' | 'not chosen'): Promise<void> {
    const provider = job.persist ? this.stateProvider : null;
    const now = this.clock().toISOString();
    for (const slot of slots.slice(-CATCH_UP_ALL_CAP)) {
      await provider?.recordRun(job.def.id, { runId: randomUUID(), slot: slot.toISOString(), startedAt: now, completedAt: now, attempt: 0, status: 'skipped', requestedBy: null });
    }
    const detail = `${slots.length} slot(s) skipped (${reason}; catchUp ${job.catchUp}, overlap ${job.overlap}): ` +
      `${slots[0].toISOString()}${slots.length > 1 ? ` … ${slots[slots.length - 1].toISOString()}` : ''}`;
    logger.warn(`[BackgroundJobManager] '${job.def.id}' ${detail}`);
    await this.recordSchedulerEvent(job.def, AUDIT_EVENT.JOB_SKIPPED, 'job-skipped', {
      count: slots.length,
      first: slots[0].toISOString(),
      last: slots[slots.length - 1].toISOString(),
      reason,
      catchUp: job.catchUp,
      overlap: job.overlap
    }, detail, this.schedulerContext(job));
  }

  /** Who the scheduler acts as when nobody asked: the system principal, origin schedule. */
  private schedulerContext(job: ScheduledJob): JobContext {
    return scheduleContext(this.engine, job.schedule.rrule);
  }

  private async recordScheduleChange(job: ScheduledJob, from: string, to: string): Promise<void> {
    logger.info(`[BackgroundJobManager] '${job.def.id}' schedule changed: ${from} → ${to}; next slots counted from now, none caught up`);
    await this.recordSchedulerEvent(job.def, AUDIT_EVENT.JOB_SCHEDULE_CHANGE, 'job-schedule-change', { from, to }, `${from} → ${to}`, this.schedulerContext(job));
  }

  private async recordSchedulerEvent(
    def: JobDefinition,
    eventType: AuditEventName,
    action: string,
    fields: Record<string, unknown>,
    detail: string,
    by: JobContext
  ): Promise<void> {
    const sink = this.engine?.getManager?.('AuditManager') as AuditEventSink | null;
    if (!sink) return;
    const who = actorOf(by);
    await recordAuditEvent(sink, {
      eventType,
      // #1762: spread, so a job queued under a proxy grant names its actor.
      ...who,
      action,
      result: 'success',
      severity: 'low',
      // #2059: the context's metadata (delegated, proxyGrantId) first, the job's own fields beside it.
      metadata: { ...who.metadata, jobId: def.id, displayName: def.displayName, origin: by.origin, ...fields, detail }
    });
  }

  /**
   * Enqueue a job by ID. Returns the runId immediately.
   * If the job is already pending/running, returns the existing runId.
   *
   * __`requestedBy` is mandatory, and positional rather than an option (#631).__
   * This took a job id alone, so the identity of whoever triggered the work was
   * discarded here — the route logged the username on the line above and threw
   * it away on this one. Every defect this codebase has removed lately came
   * from forgetting being safe; an optional context would be that shape again,
   * and the first job added without one would go unattributed with nothing
   * going red. Omitting it is now a compile error.
   *
   * Build it with `jobContextFromRequest(req.userContext)` when a person asked,
   * or `jobContextFromSystem(pip.systemPrincipalName(), reason)` (the PolicyInformationPoint's) when
   * nothing did (#631: the principal is a name from .env, never a constant).
   *
   * @throws Error if jobId is not registered
   */
  async enqueue(jobId: string, requestedBy: JobContext): Promise<string> {
    // #1238: a caller with no usable context is refused — as a failed run
    // that says why, never as an exception the host dies of. The addon that
    // crash-looped geohazardwatch called the pre-#631 one-argument shape
    // from a setInterval; nothing at build time refuses that in JavaScript,
    // and the TypeError inside the fire-and-forget promise took the process
    // down every tick. "Fails closed" means the call is refused, not the pod.
    if (!isUsableContext(requestedBy)) {
      const runId = randomUUID();
      const detail = `enqueue('${jobId}') was called without a JobContext — since #631 the second argument is who asked ` +
        '(a JobContext: username, origin, requestedAt; build one with jobContextFromRequest / scheduleContext / systemContext). Refused.';
      logger.error(`[BackgroundJobManager] ${detail}`, { stack: new Error('caller').stack });
      const refused: JobRun = {
        runId,
        jobId,
        displayName: this.jobs.get(jobId)?.displayName ?? jobId,
        requestedBy: markJobContext({ username: 'unknown', origin: 'request', requestedAt: new Date().toISOString(), reason: 'refused: no context supplied' }),
        status: 'failed',
        result: { success: false, error: detail },
        startedAt: new Date(),
        completedAt: new Date()
      };
      this.runs.set(runId, refused);
      return runId;
    }
    // #1892: held, as a failed run that says why — the caller is a request handler.
    if (this.held) {
      const runId = randomUUID();
      logger.error(`[BackgroundJobManager] '${jobId}' not run: ${this.held}`);
      this.runs.set(runId, {
        runId, jobId, displayName: this.jobs.get(jobId)?.displayName ?? jobId, requestedBy: withoutKeyHandle(requestedBy),
        status: 'failed', result: { success: false, error: this.held }, startedAt: new Date(), completedAt: new Date()
      });
      return runId;
    }

    const existingRunId = this.activeByJobId.get(jobId);
    if (existingRunId) {
      const existing = this.runs.get(existingRunId);
      if (existing && (existing.status === 'pending' || existing.status === 'running')) {
        logger.info(
          `[BackgroundJobManager] Job '${jobId}' already active (${existingRunId}) — ` +
          `returning existing runId (also requested by ${describeJobContext(requestedBy)})`
        );
        return existingRunId;
      }
    }

    const def = this.jobs.get(jobId);
    if (!def) {
      throw new JobActionError(`There is no job named '${jobId}'.`, 404);
    }

    return this.startHandRun(def, requestedBy, null);
  }

  // ---------------------------------------------------------------------------
  // Runs started by hand (#1746): saved like scheduled runs, so a restart that
  // cuts one off is never silent — it is restarted when the job is safe to
  // run again, and reported when it is not.
  // ---------------------------------------------------------------------------

  /** Whether a cut-off run of this job may be run again: its declaration (see `persist`). */
  private resumable(def: JobDefinition): boolean {
    const job = this.scheduled.get(def.id);
    return job ? job.persist : def.persist === true;
  }

  /** Start a run by hand, or a cut-off one again. Returns its run id at once; the work runs in the background. */
  private startHandRun(def: JobDefinition, asked: JobContext, resume: Resume | null): string {
    const runId = resume?.runId ?? randomUUID();
    // A run, its record and the context its work is handed carry no key handle (#2047).
    const requestedBy = withoutKeyHandle(asked);
    const run: JobRun = {
      runId, jobId: def.id, displayName: def.displayName, requestedBy, status: 'pending', startedAt: this.clock(),
      ...(resume ? { attempt: resume.attempt, resumeReason: resume.reason } : {})
    };
    this.runs.set(runId, run);
    this.activeByJobId.set(def.id, runId);
    const job = this.scheduled.get(def.id);
    if (job) job.draining = true;
    // #1238: with a catch, so nothing a job does can become an unhandled rejection in the host.
    const done: Promise<void> = this.runByHand(def, run, resume).catch((err: unknown) => {
      run.status = 'failed';
      run.result = { success: false, error: err instanceof Error ? err.message : String(err) };
      run.completedAt = new Date();
      if (this.activeByJobId.get(def.id) === runId) this.activeByJobId.delete(def.id);
      logger.error(`[BackgroundJobManager] job '${def.id}' run ${runId} failed outside its own handler:`, err);
    }).finally(() => {
      if (job) {
        job.draining = false;
        job.busyUntil = this.clock();
      }
      this.drains.delete(done);
    });
    this.drains.add(done);
    return runId;
  }

  /**
   * One run started by hand. Its record — who asked, when, attempt, running —
   * is written before the work starts and held under a lock with a heartbeat,
   * so the next start can tell a run that a restart cut off from one a live
   * server is still running. With no job state open it runs unrecorded, as
   * before.
   */
  private async runByHand(def: JobDefinition, run: JobRun, resume: Resume | null): Promise<void> {
    const provider = this.stateProvider && isFileSafeJobId(def.id) ? this.stateProvider : null;
    const job = this.scheduled.get(def.id);
    const canResume = this.resumable(def);
    const attempt = resume?.attempt ?? 1;
    const lockKey = run.startedAt.toISOString();
    const record: JobRunRecord = { runId: run.runId, slot: null, startedAt: lockKey, attempt, status: 'running', requestedBy: run.requestedBy };

    let held = false;
    try {
      if (provider) {
        held = await provider.takeLock(handLockId(def.id), lockKey, LOCK_OWNER, LOCK_TTL_MS);
        await provider.recordRun(def.id, record);
      }
    } catch (err) {
      logger.error(`[BackgroundJobManager] '${def.id}' run ${run.runId} could not be recorded; a restart would cut it off unreported:`, err);
    }
    const heartbeat = provider && held
      ? setInterval(() => { void provider.renewLock(handLockId(def.id), lockKey, LOCK_OWNER, LOCK_TTL_MS); }, LOCK_RENEW_MS)
      : null;
    heartbeat?.unref();

    const checkpoint = resume && provider && canResume ? await provider.loadCheckpoint(def.id, run.runId) : null;
    const writer = this.checkpointWriter(canResume ? provider : null, def.id, run.runId);

    // At shutdown a resumable run is handed to the next start (#1717), not failed.
    let settled = false;
    const handOffRun = async (): Promise<void> => {
      if (settled) return;
      settled = true;
      if (heartbeat) clearInterval(heartbeat);
      await writer.flush();
      await provider?.recordRun(def.id, { ...record, status: 'interrupted', completedAt: this.clock().toISOString() });
      if (held) await provider?.releaseLock(handLockId(def.id), lockKey, LOCK_OWNER);
      logger.info(`[BackgroundJobManager] '${def.id}' run ${run.runId} handed off at shutdown; the next start restarts it`);
      await this.recordSchedulerEvent(def, AUDIT_EVENT.JOB_INTERRUPTED, 'job-interrupted', { runId: run.runId, attempt }, 'run started by hand, interrupted by shutdown', run.requestedBy);
    };
    if (canResume && provider) this.handoffs.set(run.runId, handOffRun);

    const timeoutMs = job ? job.timeoutMs : (def.timeout === undefined ? 0 : this.timeoutFor(def, 0));
    try {
      await this.executeJob(def, run, {
        slot: null,
        timeoutMs,
        resume: resume ? { attempt, checkpoint: checkpoint ?? null, reason: resume.reason } : null,
        checkpoint: writer.checkpoint
      });
    } finally {
      this.handoffs.delete(run.runId);
      if (settled || (run.interrupted && run.status !== 'completed')) {
        await handOffRun();
      } else {
        settled = true;
        if (heartbeat) clearInterval(heartbeat);
        await writer.flush();
        const completedAt = (run.completedAt ?? this.clock()).toISOString();
        await provider?.recordRun(def.id, {
          ...record,
          status: run.status === 'completed' ? 'completed' : 'failed',
          completedAt,
          ...(run.status === 'completed' ? {} : { error: run.result?.error ?? 'failed' })
        });
        if (run.status === 'completed') await provider?.clearCheckpoint(def.id, run.runId);
        if (held) await provider?.releaseLock(handLockId(def.id), lockKey, LOCK_OWNER);
      }
    }
  }

  /**
   * Look once, per job, for runs started by hand that a restart cut off
   * (#1746). Called from every look until each registered job has been seen,
   * so an add-on's job is looked at once it has registered. A job running
   * here, or whose run another live server still holds, is looked at again
   * next time.
   */
  private async recoverHandRuns(): Promise<void> {
    const provider = this.stateProvider;
    if (!provider) return;
    for (const def of this.jobs.values()) {
      if (this.recovered.has(def.id) || this.stopping) continue;
      if (!isFileSafeJobId(def.id)) {
        this.recovered.add(def.id);
        continue;
      }
      if (this.activeByJobId.has(def.id) || this.scheduled.get(def.id)?.draining) continue;
      try {
        if (await this.recoverHandRunsOf(def, provider)) this.recovered.add(def.id);
      } catch (err) {
        logger.error(`[BackgroundJobManager] Looking for cut-off runs of '${def.id}' failed:`, err);
        this.recovered.add(def.id);
      }
    }
  }

  /** False when a live server still holds one of the job's runs: look again later. */
  private async recoverHandRunsOf(def: JobDefinition, provider: JobStateProvider): Promise<boolean> {
    const unfinished = (await provider.listRuns(def.id)).filter((r) => r.slot === null && (r.status === 'running' || r.status === 'interrupted'));
    if (unfinished.length === 0) return true;
    if (this.restoredAtStart) {
      // #1876: a run the backup caught unfinished is never restarted by a restore.
      for (const r of unfinished) await this.reportCutOff(def, r, 'the site was restored from a backup taken while it ran, so it is not restarted — run it again if it is still needed');
      return true;
    }
    for (const r of unfinished) {
      if (r.status !== 'running') continue;
      if (!(await provider.takeLock(handLockId(def.id), r.startedAt, LOCK_OWNER, LOCK_TTL_MS))) return false;
      await provider.releaseLock(handLockId(def.id), r.startedAt, LOCK_OWNER);
    }
    // Newest first: the newest is restarted when it may be; any older one was
    // already superseded, and is reported.
    const [latest, ...older] = unfinished;
    for (const r of older) await this.reportCutOff(def, r, 'a later run of this job replaced it');
    await this.recoverOne(def, latest);
    return true;
  }

  private async recoverOne(def: JobDefinition, r: JobRunRecord): Promise<void> {
    const interrupted = r.status === 'interrupted';
    const reason = interrupted ? 'interrupted' : 'the server stopped during the run';
    // A handoff at shutdown is not an attempt; a crash is.
    const attempt = interrupted ? r.attempt : r.attempt + 1;
    const maxAttempts = this.scheduled.get(def.id)?.maxAttempts ?? def.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;

    if (!this.resumable(def)) {
      await this.reportCutOff(def, r, 'it is not restarted, because the job does not declare it is safe to run again — run it again');
      return;
    }
    if (attempt > maxAttempts) {
      await this.reportCutOff(def, r, `it is not restarted: ${r.attempt} attempt(s) were cut off, the limit is ${maxAttempts} — run it again once the cause is fixed`);
      return;
    }
    // #2738: a context read from disk has lost its mark; `rehydrated` gives it back, and the copy below keeps it.
    const asked = r.requestedBy ? rehydrated(r.requestedBy) : null;
    if (!r.requestedBy || !asked || !isJobContext(asked)) {
      await this.reportCutOff(def, r, 'it is not restarted: the record does not say who asked — run it again');
      return;
    }
    if (def.permission && !(await this.stillHolds(asked, def.permission))) {
      await this.reportCutOff(def, r, `it is not restarted: ${r.requestedBy.username} no longer holds ${def.permission}`);
      return;
    }
    logger.info(`[BackgroundJobManager] '${def.id}' run ${r.runId} (${reason}) restarted as ${r.requestedBy.username}, attempt ${attempt}`);
    await this.sendNotification('info', `${def.displayName} restarted`,
      `It was ${interrupted ? 'interrupted by a shutdown' : 'cut off by a restart'} at ${r.startedAt} and has been restarted (attempt ${attempt}).`);
    this.startHandRun(def, markJobContext({ ...asked, reason: `${r.requestedBy.reason ?? 'started by hand'} — restarted (${reason})` }), { runId: r.runId, attempt, reason });
  }

  /** Whether the person who started a run still holds the job's permission — by policy, as at the time it is asked (P2). */
  private async stillHolds(ctx: JobContext, permission: string): Promise<boolean> {
    const pdp = this.engine?.getManager?.<{ holds(subject: unknown, action: string): Promise<boolean> }>('PolicyDecisionPoint');
    if (!pdp) return false;
    try {
      return await pdp.holds(ctx, permission);
    } catch {
      return false;
    }
  }

  /** A run a restart cut off and that is not run again: recorded as failed, audited, and told to the admins. Never silent. */
  /**
   * A scheduled job's first look after its state was restored (#1876): a run
   * the backup caught unfinished is closed as failed, never resumed or
   * retried, and the next slot is the next one from now, so no slot between
   * the backup and the restore is caught up. The restore's notification
   * lists the runs that had happened since the backup.
   */
  private async settleAfterRestore(job: ScheduledJob, state: JobState, rule: string, now: Date): Promise<void> {
    const current = state.current;
    if (current) {
      const error = `cut off by a restore: the backup was taken while this run was ${current.status === 'running' ? 'in progress' : current.status}, so it is not run again (#1876)`;
      if (job.persist) await this.stateProvider?.recordRun(job.def.id, { ...current, status: 'failed', retryAt: undefined, completedAt: now.toISOString(), error });
      logger.warn(`[BackgroundJobManager] '${job.def.id}' run ${current.runId} (slot ${current.slot ?? 'by hand'}) ${error}`);
      await this.recordSchedulerEvent(job.def, AUDIT_EVENT.JOB_FAILED, 'job-failed', { runId: current.runId, slot: current.slot, attempt: current.attempt }, error, this.schedulerContext(job));
    }
    await this.saveState(job, { ...state, current: null, rule, nextSlot: isoOrNull(job.schedule.nextSlot(now)) });
  }

  /**
   * Where job state is kept in files, before this manager has started
   * (#1985): null when it is in the database, held for an unavailable
   * database, or a test's own provider. After the start, `stateDir`.
   */
  private configuredFileStateDir(): string | null {
    if (this.stateProvider) return null;
    if (this.engine.getManager<{ getUnavailableReason?(): string | null }>('DatabaseManager')?.getUnavailableReason?.()) return null;
    const configManager = this.configManager();
    if (!configManager) return null;
    const database = this.engine.getManager<{ isEnabled(): boolean }>('DatabaseManager');
    if (database && selectJobStateBackend(configManager.getProperty('ngdpbase.jobs.state.provider', 'auto'), database.isEnabled()) === 'sqlite') return null;
    return configManager.getResolvedDataPath('ngdpbase.jobs.state.dir', './data/jobs');
  }

  /**
   * File job state (`ngdpbase.jobs.state.dir`) is a declared folder (#1876,
   * #1985): the state, run history and checkpoints as `<stem>.jobs.tar`
   * beside the document, without the slot locks, which belong to the server
   * that holds them. A backup without it (its job state was in the database)
   * stages nothing for it. Job state in the database is in the database
   * backup, and comes back with it.
   */
  override backupFolders(): BackupFolder[] {
    const dir = this.stateDir ?? (this.isInitialized() ? null : this.configuredFileStateDir());
    return dir ? [{ part: 'jobs', folder: dir, exclude: (rel) => rel === 'locks' || rel.startsWith('locks/'), optional: true }] : [];
  }

  /** Where job state is when it is not a declared folder: the database, or nowhere while held (#1876). */
  override async backup(): Promise<BackupData> {
    const base = { managerName: 'BackgroundJobManager', timestamp: new Date().toISOString() };
    if (this.stateProvider?.backend === 'sqlite') return { ...base, data: { backend: 'sqlite' }, note: 'Job state is in the application database, so it is in the database backup' };
    if (!this.stateDir) return { ...base, data: null, note: this.held ?? 'No file job state is open' };
    return { ...base, data: null };
  }

  /** Database job state comes back with the database; file job state is a declared folder BackupManager stages (#1876, #1985). */
  override restoreIsStaged(): boolean {
    return true;
  }

  /**
   * Whether file job state was put back from a backup at this start (#1876):
   * BaseManager applied it before this manager opened it (#1985). The runs
   * in the state it replaced, started since the backup, are read from where
   * it was kept, for the restore's notification.
   */
  private noteRestoreAtStart(stateDir: string): void {
    const outcome = this.stagedRestoreAtStart();
    const kept = outcome && !outcome.refused ? outcome.applied.find((a) => path.resolve(a.live) === path.resolve(stateDir))?.kept : undefined;
    if (!kept) return;
    this.restoredAtStart = true;
    this.runsReplacedAtStart = outcome?.backupTakenAt ? this.readLiveRunsSince(kept, outcome.backupTakenAt) : [];
  }

  /**
   * The job runs the live application database held, since the backup, when
   * this start's restore replaced it (#1876): read from the copy DatabaseManager
   * kept, which is the database as it was at the moment of the swap — so runs
   * between staging and the restart are named too.
   */
  private readReplacedDatabaseRuns(): JobRunSince[] {
    try {
      const database = this.engine.getManager<{ readReplacedApplicationDatabase?<T>(read: (db: never, backupTakenAt: string) => T): T | null }>('DatabaseManager');
      return database?.readReplacedApplicationDatabase?.((db, since) =>
        runsStartedAfter(db, since).flatMap(({ jobId, run }) => runsAfter(jobId, [run], since))) ?? [];
    } catch (err) {
      logger.warn(`[BackgroundJobManager] The job runs in the replaced application database could not be read: ${(err as Error).message}`);
      return [];
    }
  }

  /** The runs in the file job state at `stateDir` started after `since`, read from disk. */
  private readLiveRunsSince(stateDir: string, since: string): JobRunSince[] {
    const runsDir = path.join(stateDir, 'runs');
    const found: JobRunSince[] = [];
    let files: string[];
    try {
      files = readdirSync(runsDir).filter((f) => f.endsWith('.json'));
    } catch {
      return found;
    }
    for (const file of files) {
      try {
        const runs = JSON.parse(readFileSync(path.join(runsDir, file), 'utf8')) as JobRunRecord[];
        if (Array.isArray(runs)) found.push(...runsAfter(file.slice(0, -'.json'.length), runs, since));
      } catch (err) {
        logger.warn(`[BackgroundJobManager] The run history ${file} could not be read before the restore replaced it: ${(err as Error).message}`);
      }
    }
    return found;
  }

  /** The runs of every registered job started after `since`, from the live state (#1876): read before a restore replaces it. */
  async runsSince(since: string): Promise<JobRunSince[]> {
    if (!this.stateProvider) return [];
    const found: JobRunSince[] = [];
    for (const def of this.jobs.values()) found.push(...runsAfter(def.id, await this.stateProvider.listRuns(def.id), since));
    return found;
  }

  /** The runs the live file state held before a restore replaced it at this start (#1876). */
  getRunsReplacedAtStart(): JobRunSince[] {
    return [...this.runsReplacedAtStart];
  }

  /** A job's display name, or its id when no job of that id is registered. */
  displayNameOf(jobId: string): string {
    return this.jobs.get(jobId)?.displayName ?? jobId;
  }

  private async reportCutOff(def: JobDefinition, r: JobRunRecord, why: string): Promise<void> {
    const when = r.startedAt;
    const error = `cut off by a restart (started ${when}); ${why}`;
    await this.stateProvider?.recordRun(def.id, { ...r, status: 'failed', completedAt: this.clock().toISOString(), error });
    logger.error(`[BackgroundJobManager] '${def.id}' run ${r.runId} ${error}`);
    const by = r.requestedBy ? rehydrated(r.requestedBy) : scheduleContext(this.engine, `recovering ${def.id}`);
    await this.recordSchedulerEvent(def, AUDIT_EVENT.JOB_FAILED, 'job-failed', { runId: r.runId, attempt: r.attempt, startedAt: when }, error, by);
    await this.sendNotification('error', `${def.displayName} did not finish`,
      `It was started${r.requestedBy ? ` by ${r.requestedBy.username}` : ''} at ${when} and cut off by a server restart; ${why}.`);
  }

  /**
   * Get the current state of a run by runId.
   * Returns null if the runId is unknown.
   */
  getStatus(runId: string): JobRun | null {
    return this.runs.get(runId) ?? null;
  }

  /**
   * Get all currently pending or running jobs.
   */
  getActiveJobs(): JobRun[] {
    const active: JobRun[] = [];
    for (const runId of this.activeByJobId.values()) {
      const run = this.runs.get(runId);
      if (run) active.push(run);
    }
    return active;
  }

  /**
   * Get all registered job IDs.
   */
  getRegisteredJobIds(): string[] {
    return Array.from(this.jobs.keys());
  }

  private async executeJob(
    def: JobDefinition,
    run: JobRun,
    options: { slot: string | null; timeoutMs: number; resume: JobRunContext['resume']; checkpoint: JobRunContext['checkpoint'] }
  ): Promise<void> {
    run.status = 'running';
    const startMs = Date.now();
    const routine = def.routine === true;
    (routine ? logger.debug.bind(logger) : logger.info.bind(logger))(
      `[BackgroundJobManager] job-started { jobId: "${def.id}", runId: "${run.runId}", ` +
      `displayName: "${def.displayName}", requestedBy: "${describeJobContext(run.requestedBy)}" }`
    );
    if (!routine) await this.recordJobEvent(run, 'started');

    const reportProgress: ReportProgress = (message: string) => {
      run.progress = message;
    };

    const controller = new AbortController();
    this.controllers.set(run.runId, controller);
    // Shutdown began while this run was being set up: it is handed off, not run on.
    if (this.stopping) {
      if (this.handoffs.has(run.runId)) run.interrupted = true;
      controller.abort(new Error('the server is shutting down'));
    }
    // #2738: the context the job runs with is core's own when the one it was started with was.
    const runContext: JobRunContext = {
      ...run.requestedBy,
      signal: controller.signal,
      slot: options.slot,
      resume: options.resume,
      checkpoint: options.checkpoint
    };
    const ctx: JobRunContext = isJobContext(run.requestedBy) ? markJobContext(runContext) : runContext;

    try {
      const result = await runWithTimeout(def.run(reportProgress, ctx), controller, options.timeoutMs);
      const durationMs = Date.now() - startMs;
      run.completedAt = new Date();
      run.result = result;
      run.progress = undefined;

      if (result.success) {
        run.status = 'completed';
        (routine ? logger.debug.bind(logger) : logger.info.bind(logger))(`[BackgroundJobManager] job-completed { jobId: "${def.id}", runId: "${run.runId}", durationMs: ${durationMs}, summary: "${result.summary ?? ''}" }`);
        if (!routine) {
          await this.recordJobEvent(run, 'completed', result.summary);
          await this.sendNotification('info', `${def.displayName} complete`, result.summary ?? 'Job completed successfully');
        }
      } else {
        run.status = 'failed';
        // A run stopped for shutdown is handed off, not failed (#1717): its ending is recorded as interrupted.
        if (!run.interrupted) {
          logger.warn(`[BackgroundJobManager] job-failed { jobId: "${def.id}", runId: "${run.runId}", durationMs: ${durationMs}, error: "${result.error ?? ''}" }`);
          await this.recordJobEvent(run, 'failed', result.error);
          await this.sendNotification('error', `${def.displayName} failed`, result.error ?? 'Job failed');
        }
      }
    } catch (err: unknown) {
      const durationMs = Date.now() - startMs;
      const message = err instanceof Error ? err.message : String(err);
      run.status = 'failed';
      run.result = { success: false, error: message };
      run.completedAt = new Date();
      if (!run.interrupted) {
        logger.error(`[BackgroundJobManager] job-failed { jobId: "${def.id}", runId: "${run.runId}", durationMs: ${durationMs} }`, err);
        await this.recordJobEvent(run, 'failed', message);
        await this.sendNotification('error', `${def.displayName} failed`, message);
      }
    } finally {
      this.controllers.delete(run.runId);
      this.activeByJobId.delete(def.id);
    }
  }

  /**
   * Record who asked for this work, and how it ended (#631).
   *
   * Lazily resolved, following ConfigurationManager: AuditManager reads
   * configuration, so holding a reference would invert the boot order, and it
   * is absent during early boot — which `recordAuditEvent` already treats as a
   * configuration state rather than a failure.
   *
   * on-failure: continue deliberately. A reindex must not be refused because its
   * audit record could not be written; the drop is counted and surfaced by
   * `recordAuditEvent` rather than being fatal.
   */
  private async recordJobEvent(
    run: JobRun,
    outcome: 'started' | 'completed' | 'failed',
    detail?: string
  ): Promise<void> {
    const sink = this.engine?.getManager?.('AuditManager') as AuditEventSink | null;
    if (!sink) return;

    const by = run.requestedBy;
    const who = actorOf(by);
    await recordAuditEvent(sink, {
      eventType: JOB_EVENT[outcome],
      // #1667 / #1762: the address the requesting call came from, and the
      // actor under a proxy grant — spread from the job's context.
      ...who,
      action: `job-${outcome}`,
      result: 'success',
      severity: outcome === 'failed' ? 'medium' : 'low',
      metadata: {
        // #2059: the context's attribution — `delegated` and `proxyGrantId`
        // under a proxy grant, `delegated` under a token or share — merged
        // with the job's own fields, never replaced by them.
        ...who.metadata,
        jobId: run.jobId,
        runId: run.runId,
        displayName: run.displayName,
        // The provenance this issue exists for: who asked, from where, and
        // whether a delegated token was involved.
        origin: by.origin,
        requestedAt: by.requestedAt,
        reason: by.reason ?? null,
        viaTokenId: by.viaToken?.id ?? null,
        viaTokenName: by.viaToken?.name ?? null,
        // #1716: a scheduled run's slot and attempt, and for a resumed attempt why the one before ended.
        slot: run.slot ?? null,
        attempt: run.attempt ?? null,
        resumed: run.resumeReason ?? null,
        detail: detail ?? null
      }
    });
  }

  private async sendNotification(
    level: 'info' | 'warning' | 'error' | 'success',
    title: string,
    message: string
  ): Promise<void> {
    try {
      const notificationManager = this.engine.getManager<NotificationManager>('NotificationManager');
      if (notificationManager) {
        await notificationManager.notifyAdmins({ title, message, level });
      }
    } catch (err) {
      logger.warn('[BackgroundJobManager] Failed to post notification:', err);
    }
  }

  /**
   * Hand running work to the next process (#1717, #1611 §7). No slot starts
   * after this. Every running job's `ctx.signal` is aborted, and the jobs get
   * `ngdpbase.jobs.shutdown-grace-ms` (default 5 s) to stop. A scheduled run
   * that did not finish is written as `interrupted` with its last checkpoint
   * and its slot lock released, so the next start resumes it at once, without
   * counting an attempt. A job that ignores the signal is handed off anyway
   * when the grace ends.
   *
   * Depends only on being called: the signal handlers in app.ts (SIGTERM,
   * SIGINT) reach it through `engine.shutdown()`, which calls it before any
   * other manager stops. A hard kill never gets here; its lock expires and the
   * resume counts as an attempt (#1716).
   */
  handOff(): Promise<void> {
    this.handedOff ??= this.runHandOff();
    return this.handedOff;
  }

  private async runHandOff(): Promise<void> {
    this.stopping = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.controllers.size === 0 && this.drains.size === 0) return;

    for (const runId of this.handoffs.keys()) {
      const run = this.runs.get(runId);
      if (run) run.interrupted = true;
    }
    logger.info(`[BackgroundJobManager] Shutting down: stopping ${this.controllers.size} running job(s)`);
    for (const controller of this.controllers.values()) controller.abort(new Error('the server is shutting down'));

    const graceMs = Number(this.setting('ngdpbase.jobs.shutdown-grace-ms', DEFAULT_SHUTDOWN_GRACE_MS));
    let graceTimer: NodeJS.Timeout | undefined;
    await Promise.race([
      this.whenIdle(),
      new Promise<void>((resolve) => { graceTimer = setTimeout(resolve, graceMs); })
    ]);
    clearTimeout(graceTimer);

    for (const handOffRun of [...this.handoffs.values()]) {
      try {
        await handOffRun();
      } catch (err) {
        logger.error('[BackgroundJobManager] Handing off a run failed; its lock will expire and the resume counts as an attempt:', err);
      }
    }
  }

  async shutdown(): Promise<void> {
    await this.handOff();
    const active = this.getActiveJobs();
    if (active.length > 0) {
      logger.warn(`[BackgroundJobManager] Shutting down with ${active.length} job(s) still active`);
    }
    await super.shutdown();
  }
}

/**
 * Where a run started by hand keeps its lock, keyed by its start (#1746):
 * apart from the job's slot locks, so a hand run that starts in a slot's
 * first second can never be taken for that slot.
 */
function handLockId(jobId: string): string {
  return `${jobId}.by-hand`;
}

/** Whether a job id can name state files and rows (see `assertJobId`); a job whose id cannot runs unrecorded. */
function isFileSafeJobId(jobId: string): boolean {
  try {
    assertJobId(handLockId(jobId));
    return true;
  } catch {
    return false;
  }
}

/** The text a schedule was declared with, so a configured override can be compared to it. */
function sourceOf(input: ScheduleInput): string {
  return typeof input === 'string' ? input : JSON.stringify(input);
}

/** What `JobState.rule` holds: the compiled rule, its start and its zone. */
function ruleKey(schedule: Schedule): string {
  return `${schedule.rrule}|${schedule.dtstart}|${schedule.timeZone}`;
}

function isoOrNull(date: Date | null): string | null {
  return date ? date.toISOString() : null;
}

function emptyState(job: ScheduledJob, rule: string): JobState {
  return { jobId: job.def.id, lastSlotDone: null, nextSlot: null, current: null, rule };
}

/**
 * The run, with a time limit (#1611 §3). At the limit the job's signal is
 * aborted and it has {@link TIMEOUT_GRACE_MS} to stop; either way the run is
 * failed as timed out. `timeoutMs` 0 is no limit.
 */
function runWithTimeout<T>(work: Promise<T>, controller: AbortController, timeoutMs: number): Promise<T> {
  if (timeoutMs <= 0) return work;
  return new Promise<T>((resolve, reject) => {
    let timedOut = false;
    const limit = setTimeout(() => {
      timedOut = true;
      const error = new Error(`timed out after ${timeoutMs} ms`);
      controller.abort(error);
      const grace = setTimeout(() => reject(error), TIMEOUT_GRACE_MS);
      const stopped = (): void => { clearTimeout(grace); reject(error); };
      work.then(stopped, stopped);
    }, timeoutMs);
    work.then(
      (value) => { if (!timedOut) { clearTimeout(limit); resolve(value); } },
      (err: unknown) => { if (!timedOut) { clearTimeout(limit); reject(err instanceof Error ? err : new Error(String(err))); } }
    );
  });
}

export default BackgroundJobManager;
