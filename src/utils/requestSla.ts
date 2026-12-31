/**
 * Deadlines read from an add-on's \`ngdpbase.addons.<slug>.sla\` configuration
 * (#3030). The same rules are what the SLA job (#3032) enforces:
 * weekday hours in the site's time zone, calendar hours for \`stat\`, and the
 * clock stopped while the request waits on its requester.
 */
import type { RequestHistoryEntry, ReviewRequest } from '../types/Request.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export interface RequestSlaRule {
  'respond-within'?: unknown;
  'resolve-within'?: unknown;
  'pause-while'?: unknown;
  escalate?: unknown;
}

/** ISO 8601 weeks, days, hours, minutes and seconds as milliseconds; null when it is not one. */
export function parseSlaDuration(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const m = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(value.trim());
  if (!m || !m.slice(1).some((p) => p !== undefined)) return null;
  if (value.trim().endsWith('T')) return null;
  const n = (i: number): number => Number(m[i] ?? 0);
  const ms = (n(1) * 7 + n(2)) * DAY + n(3) * HOUR + n(4) * 60_000 + n(5) * 1000;
  // Ten years bounds a mistyped value; no request waits longer on a clock.
  return Number.isFinite(ms) && ms <= 3650 * DAY ? ms : null;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(zone: string): Intl.DateTimeFormat {
  let f = formatters.get(zone);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat('en-US', {
        timeZone: zone,
        hourCycle: 'h23',
        year: 'numeric',
        month: 'numeric',
        day: 'numeric',
        hour: 'numeric',
        minute: 'numeric',
        second: 'numeric'
      });
    } catch {
      return zone === 'UTC' ? new Intl.DateTimeFormat('en-US', { timeZone: 'UTC' }) : formatter('UTC');
    }
    formatters.set(zone, f);
  }
  return f;
}

/** The wall-clock time in \`zone\`, written as if it were UTC. */
function wallClock(t: number, zone: string): number {
  const parts = formatter(zone).formatToParts(new Date(t));
  const p = (type: string): number => Number(parts.find((x) => x.type === type)?.value ?? 0);
  return Date.UTC(p('year'), p('month') - 1, p('day'), p('hour'), p('minute'), p('second')) + (((t % 1000) + 1000) % 1000);
}

interface Clock {
  calendar: boolean;
  zone: string;
}

/** The local day holding \`t\`: whether it counts, and when the next local day starts. */
function segment(t: number, clock: Clock): { active: boolean; end: number } {
  if (clock.calendar) return { active: true, end: Infinity };
  const wall = wallClock(t, clock.zone);
  const day = Math.floor(wall / DAY) * DAY;
  const weekday = new Date(day).getUTCDay();
  const active = weekday !== 0 && weekday !== 6;
  const next = day + DAY;
  let end = next - (wall - t);
  // A daylight-saving change before midnight moves the end by the change.
  const endWall = wallClock(end, clock.zone);
  if (endWall !== next) end += next - endWall;
  // Never step over a boundary that the correction missed: at most a few hours long days exist.
  if (end <= t) end = t + 15 * 60_000;
  return { active, end };
}

function activeBetween(from: number, to: number, clock: Clock): number {
  let total = 0;
  for (let t = from; t < to;) {
    const s = segment(t, clock);
    const end = Math.min(to, s.end);
    if (s.active) total += end - t;
    t = end;
  }
  return total;
}

function addActive(from: number, duration: number, clock: Clock): number {
  let t = from;
  let left = duration;
  while (left > 0) {
    const s = segment(t, clock);
    const available = s.end - t;
    if (s.active && left <= available) return t + left;
    if (s.active) left -= available;
    t = s.end;
  }
  return t;
}

/** When \`request\` is next due (ISO 8601), or null when no rule applies or its work is done. */
export function requestDueAt(request: ReviewRequest, history: RequestHistoryEntry[], rule: RequestSlaRule | null, now: number, zone: string): string | null {
  if (!rule) return null;
  if (['closed', 'rejected', 'withdrawn', 'resolved'].includes(request.status)) return null;
  const clock: Clock = { calendar: request.priority === 'stat', zone };
  const paused = new Set<string>(['waiting-on-requester']);
  if (Array.isArray(rule['pause-while'])) {
    for (const s of rule['pause-while']) if (typeof s === 'string') paused.add(s);
  }

  const responded = history.some((h) => h.actionType === 'AssignAction' || h.actionType === 'TransferAction' || h.actionType === 'AcceptAction' || h.actionType === 'RejectAction' || (h.actionType === 'AssessAction' && h.toStatus !== h.fromStatus) || (h.actionType === 'CommentAction' && h.actor !== request.filedBy));

  const durations: number[] = [];
  const response = responded ? null : parseSlaDuration(rule['respond-within']);
  const resolution = parseSlaDuration(rule['resolve-within']);
  if (response !== null) durations.push(response);
  if (resolution !== null) durations.push(resolution);
  if (durations.length === 0) return null;

  const start = Date.parse(request.filedAt);
  if (!Number.isFinite(start)) return null;
  const changes = history.filter((h) => h.fromStatus !== null && h.toStatus !== null && h.fromStatus !== h.toStatus);

  const deadline = (duration: number): string => {
    let t = start;
    let status = 'new';
    let left = duration;
    for (const change of changes) {
      const at = Date.parse(change.at);
      if (!Number.isFinite(at) || at < t) {
        status = change.toStatus ?? status;
        continue;
      }
      if (!paused.has(status)) {
        const active = activeBetween(t, at, clock);
        if (active >= left) return new Date(addActive(t, left, clock)).toISOString();
        left -= active;
      }
      t = at;
      status = change.toStatus ?? status;
    }
    // While paused now, the deadline moves with the clock: it is when the
    // request would be due if the pause ended now.
    if (paused.has(status) && now > t) t = now;
    return new Date(addActive(t, left, clock)).toISOString();
  };

  return durations.map(deadline).sort()[0];
}

/** Time on the request's SLA clock from filing until now, leaving out every paused interval (#3032). */
export function requestActiveMs(request: ReviewRequest, history: RequestHistoryEntry[], rule: RequestSlaRule, now: number, zone: string): number {
  let t = Date.parse(request.filedAt);
  if (!Number.isFinite(t) || now <= t) return 0;
  const clock: Clock = { calendar: request.priority === 'stat', zone };
  const paused = new Set<string>(['waiting-on-requester']);
  if (Array.isArray(rule['pause-while'])) {
    for (const s of rule['pause-while']) if (typeof s === 'string') paused.add(s);
  }
  let total = 0;
  let status = 'new';
  for (const change of history) {
    if (change.fromStatus === null || change.toStatus === null || change.fromStatus === change.toStatus) continue;
    const at = Date.parse(change.at);
    if (Number.isFinite(at) && at > now) break;
    if (Number.isFinite(at) && at > t) {
      if (!paused.has(status)) total += activeBetween(t, at, clock);
      t = at;
    }
    status = change.toStatus;
  }
  if (!paused.has(status) && now > t) total += activeBetween(t, now, clock);
  return total;
}
