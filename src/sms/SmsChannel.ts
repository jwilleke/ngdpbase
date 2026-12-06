import { createHash } from 'crypto';
import type { ActorContext } from '../context/ActorContext.js';
import { actorOf } from '../context/ActorContext.js';
import { SimpleRateLimiter } from '../utils/SimpleRateLimiter.js';
import { recordAuditEvent, type AuditEventSink, type AuditResult, type AuditSeverity } from '../utils/auditEvents.js';
import { AUDIT_EVENT } from '../utils/auditEventNames.js';
import logger from '../utils/logger.js';
import type { SmsKind, SmsTransport } from './SmsTransport.js';

const E164 = /^\+[1-9]\d{7,14}$/;
const DEFAULT_MAX = 5;
const DEFAULT_WINDOW_MINUTES = 60;

export type SmsConfigReader = (key: string, defaultValue?: unknown) => unknown;

export interface SmsRequest {
  /** E.164, from a number the caller has already verified. */
  to: string;
  kind: SmsKind;
  /** A typed message the caller built; never recorded. */
  body: string;
}

export interface SmsResult {
  status: 'sent' | 'refused' | 'throttled' | 'failed';
  reason?: string;
  retryAfterMs?: number;
  providerMessageId?: string;
}

export interface SmsChannelOptions {
  transports: SmsTransport[];
  config: SmsConfigReader;
  sink: AuditEventSink | null | undefined;
}

/** `+••••••42`: enough to match a complaint to a record, not enough to text anyone. */
function masked(to: string): string {
  return `+••••••${to.replace(/\D/g, '').slice(-2)}`;
}

function positive(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * The one door to a text transport (#1707): refuses what is not configured,
 * limits sends per number, and audits every outcome. Nothing else may call a
 * transport's `send`.
 */
export class SmsChannel {
  private readonly limiter = new SimpleRateLimiter({ max: DEFAULT_MAX, windowMs: DEFAULT_WINDOW_MINUTES * 60_000 });

  constructor(private readonly opts: SmsChannelOptions) {}

  async send(ctx: ActorContext, req: SmsRequest): Promise<SmsResult> {
    const setting = this.opts.config('ngdpbase.sms.transport', '');
    const selected = typeof setting === 'string' ? setting : '';
    const transport = selected ? this.opts.transports.find((t) => t.id === selected) : undefined;
    if (!transport) {
      return this.refuse(ctx, req, selected || 'none', 'no-transport');
    }
    const state = transport.state();
    if (!state.configured) {
      return this.refuse(ctx, req, transport.id, 'not-configured', state.reason);
    }
    if (!E164.test(req.to)) {
      return this.refuse(ctx, req, transport.id, 'bad-number');
    }

    this.limiter.configure({
      max: positive(this.opts.config('ngdpbase.sms.throttle.per-number.max', DEFAULT_MAX), DEFAULT_MAX),
      windowMs: positive(this.opts.config('ngdpbase.sms.throttle.per-number.window-minutes', DEFAULT_WINDOW_MINUTES), DEFAULT_WINDOW_MINUTES) * 60_000
    });
    const slot = this.limiter.consume(createHash('sha256').update(req.to).digest('hex'));
    if (!slot.allowed) {
      await this.record(ctx, AUDIT_EVENT.SMS_THROTTLE, 'deny', 'medium', req, transport.id, { retryAfterMs: slot.retryAfterMs });
      return { status: 'throttled', reason: 'throttled', retryAfterMs: slot.retryAfterMs };
    }

    let outcome;
    try {
      outcome = await transport.send(req.to, req.body);
    } catch (err) {
      logger.warn(`[sms] transport ${transport.id} threw sending to ${masked(req.to)}: ${err instanceof Error ? err.name : 'error'}`);
      outcome = { accepted: false, reason: 'transport error' };
    }
    if (!outcome.accepted) {
      const reason = outcome.reason ?? 'not accepted';
      await this.record(ctx, AUDIT_EVENT.SMS_SENDFAIL, 'error', 'medium', req, transport.id, { reason });
      return { status: 'failed', reason };
    }
    await this.record(ctx, AUDIT_EVENT.SMS_SEND, 'success', 'low', req, transport.id, {});
    return { status: 'sent', ...(outcome.providerMessageId ? { providerMessageId: outcome.providerMessageId } : {}) };
  }

  private async refuse(ctx: ActorContext, req: SmsRequest, transportId: string, reason: string, detail?: string): Promise<SmsResult> {
    await this.record(ctx, AUDIT_EVENT.SMS_REFUSE, 'deny', 'medium', req, transportId, { reason, ...(detail ? { detail } : {}) });
    return { status: 'refused', reason };
  }

  private async record(ctx: ActorContext, eventType: typeof AUDIT_EVENT.SMS_SEND | typeof AUDIT_EVENT.SMS_SENDFAIL | typeof AUDIT_EVENT.SMS_THROTTLE | typeof AUDIT_EVENT.SMS_REFUSE, result: AuditResult, severity: AuditSeverity, req: SmsRequest, transportId: string, extra: Record<string, unknown>): Promise<void> {
    const who = actorOf(ctx);
    await recordAuditEvent(this.opts.sink, {
      eventType,
      ...who,
      action: eventType,
      result,
      severity,
      metadata: { ...who.metadata, transport: transportId, kind: req.kind, to: masked(req.to), ...extra }
    });
  }
}
