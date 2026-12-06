import { describe, it, expect, beforeEach, vi } from 'vitest';
import { AUDIT_EVENTS_KEY, bindAuditEvents } from '../../utils/auditRegistry';
import { PERMISSIONS_KEY, shippedPermissions } from '../../__tests__/__fixtures__/shippedPermissions';
import { jobContextFromSystem } from '../../context/JobContext';
import { SmsChannel } from '../SmsChannel.js';
import type { SmsTransport } from '../SmsTransport.js';

const NUMBER = '+14155550142';
const ctx = jobContextFromSystem('System', 'sms test');

function fakeTransport(over: Partial<SmsTransport> = {}): SmsTransport & { send: ReturnType<typeof vi.fn> } {
  return {
    id: 'fake',
    state: () => ({ configured: true }),
    send: vi.fn(async () => ({ accepted: true, providerMessageId: 'm-1' })),
    ...over
  } as SmsTransport & { send: ReturnType<typeof vi.fn> };
}

function setup(transport: SmsTransport, settings: Record<string, unknown> = {}) {
  const events: Array<Record<string, unknown>> = [];
  const sink = {
    logAuditEvent: vi.fn(async (e: Record<string, unknown>) => {
      events.push(e);
      return 'id';
    }),
    flushAuditQueue: vi.fn(async () => undefined)
  };
  const config = (key: string, d?: unknown): unknown => (key in settings ? settings[key] : d);
  const channel = new SmsChannel({ transports: [transport], config, sink });
  return { channel, events };
}

const on = (id: string): Record<string, unknown> => ({ 'ngdpbase.sms.transport': id });
const types = (events: Array<Record<string, unknown>>): unknown[] => events.map((e) => e.eventType);

/**
 * Each behaviour below was broken once on purpose and its tests went red:
 * the sms-send and sms-sendfail records removed, the configured check and the
 * E.164 check skipped, the throttle switched off, the number left unmasked,
 * the transport's throw rethrown, the transport setting ignored (first
 * registered one used), and the limit read from the default instead of
 * settings.
 */
describe('SmsChannel (#1707)', () => {
  beforeEach(() => {
    bindAuditEvents((key, d) => (key === AUDIT_EVENTS_KEY ? {} : key === PERMISSIONS_KEY ? shippedPermissions : d));
  });

  describe('sending', () => {
    it('hands one message to the selected transport and audits it with the caller, the kind and the masked number', async () => {
      const t = fakeTransport();
      const { channel, events } = setup(t, on('fake'));
      const r = await channel.send(ctx, { to: NUMBER, kind: 'signin-link', body: 'Your sign-in link' });
      expect(r).toMatchObject({ status: 'sent', providerMessageId: 'm-1' });
      expect(t.send).toHaveBeenCalledExactlyOnceWith(NUMBER, 'Your sign-in link');
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ eventType: 'sms-send', user: 'System', result: 'success' });
      expect(events[0].metadata).toMatchObject({ transport: 'fake', kind: 'signin-link', to: '+••••••42', origin: 'boot' });
    });

    it('never puts the full number or the body in an audit record', async () => {
      const t = fakeTransport();
      const { channel, events } = setup(t, { ...on('fake'), 'ngdpbase.sms.throttle.per-number.max': 1 });
      await channel.send(ctx, { to: NUMBER, kind: 'notice', body: 'secret words' });
      await channel.send(ctx, { to: NUMBER, kind: 'notice', body: 'secret words' });
      expect(events).toHaveLength(2);
      const all = JSON.stringify(events);
      expect(all).not.toContain(NUMBER);
      expect(all).not.toContain('5550142');
      expect(all).not.toContain('secret words');
    });

    it('reports a provider refusal as failed and audits sms-sendfail', async () => {
      const t = fakeTransport({ send: vi.fn(async () => ({ accepted: false, reason: 'carrier blocked' })) });
      const { channel, events } = setup(t, on('fake'));
      expect(await channel.send(ctx, { to: NUMBER, kind: 'notice', body: 'x' })).toMatchObject({ status: 'failed', reason: 'carrier blocked' });
      expect(types(events)).toEqual(['sms-sendfail']);
      expect(events[0]).toMatchObject({ result: 'error' });
    });

    it('catches a transport that throws; the caller never sees the error', async () => {
      const t = fakeTransport({
        send: vi.fn(async () => {
          throw new Error(`socket closed sending to ${NUMBER}`);
        })
      });
      const { channel, events } = setup(t, on('fake'));
      const r = await channel.send(ctx, { to: NUMBER, kind: 'notice', body: 'x' });
      expect(r.status).toBe('failed');
      expect(JSON.stringify(r)).not.toContain(NUMBER);
      expect(JSON.stringify(events)).not.toContain(NUMBER);
      expect(types(events)).toEqual(['sms-sendfail']);
    });
  });

  describe('refusals', () => {
    it('refuses when no transport is selected, and audits sms-refuse', async () => {
      const t = fakeTransport();
      const { channel, events } = setup(t, {});
      expect(await channel.send(ctx, { to: NUMBER, kind: 'notice', body: 'x' })).toMatchObject({ status: 'refused', reason: 'no-transport' });
      expect(t.send).not.toHaveBeenCalled();
      expect(types(events)).toEqual(['sms-refuse']);
    });

    it('refuses a transport that is not fully configured, with its reason, and does not call it', async () => {
      const t = fakeTransport({ state: () => ({ configured: false, reason: 'auth token missing' }) });
      const { channel, events } = setup(t, on('fake'));
      expect(await channel.send(ctx, { to: NUMBER, kind: 'notice', body: 'x' })).toMatchObject({ status: 'refused', reason: 'not-configured' });
      expect(t.send).not.toHaveBeenCalled();
      expect(events[0].metadata).toMatchObject({ detail: 'auth token missing' });
    });

    it('refuses a setting that names a transport nobody registered', async () => {
      const t = fakeTransport();
      const { channel } = setup(t, on('other'));
      expect(await channel.send(ctx, { to: NUMBER, kind: 'notice', body: 'x' })).toMatchObject({ status: 'refused', reason: 'no-transport' });
      expect(t.send).not.toHaveBeenCalled();
    });

    it.each(['4155550142', '+0155550142', '+1415', '+1415555014212345', 'not a number', ''])('refuses %j as not an E.164 number', async (bad) => {
      const t = fakeTransport();
      const { channel, events } = setup(t, on('fake'));
      expect(await channel.send(ctx, { to: bad, kind: 'notice', body: 'x' })).toMatchObject({ status: 'refused', reason: 'bad-number' });
      expect(t.send).not.toHaveBeenCalled();
      expect(types(events)).toEqual(['sms-refuse']);
    });

    it("a refused send does not use up the number's allowance", async () => {
      let configured = false;
      const t = fakeTransport({ state: () => ({ configured }) });
      const { channel } = setup(t, { ...on('fake'), 'ngdpbase.sms.throttle.per-number.max': 1 });
      await channel.send(ctx, { to: NUMBER, kind: 'notice', body: 'x' });
      await channel.send(ctx, { to: NUMBER, kind: 'notice', body: 'x' });
      configured = true;
      expect((await channel.send(ctx, { to: NUMBER, kind: 'notice', body: 'x' })).status).toBe('sent');
    });
  });

  describe('per-number throttle', () => {
    it('allows 5 an hour to one number by default, then does not hand the next to the transport', async () => {
      const t = fakeTransport();
      const { channel, events } = setup(t, on('fake'));
      for (let i = 0; i < 5; i++) expect((await channel.send(ctx, { to: NUMBER, kind: 'notice', body: 'x' })).status).toBe('sent');
      const r = await channel.send(ctx, { to: NUMBER, kind: 'notice', body: 'x' });
      expect(r.status).toBe('throttled');
      expect(r.retryAfterMs).toBeGreaterThan(0);
      expect(t.send).toHaveBeenCalledTimes(5);
      expect(types(events).slice(-1)).toEqual(['sms-throttle']);
    });

    it('limits per number, not per caller: a different caller to the same number is throttled, another number is not', async () => {
      const t = fakeTransport();
      const { channel } = setup(t, { ...on('fake'), 'ngdpbase.sms.throttle.per-number.max': 1 });
      await channel.send(ctx, { to: NUMBER, kind: 'notice', body: 'x' });
      const other = jobContextFromSystem('Someone else', 'sms test');
      expect((await channel.send(other, { to: NUMBER, kind: 'notice', body: 'x' })).status).toBe('throttled');
      expect((await channel.send(ctx, { to: '+14155550143', kind: 'notice', body: 'x' })).status).toBe('sent');
    });

    it('reads the limit from settings on each send, so a change needs no restart', async () => {
      const t = fakeTransport();
      const settings: Record<string, unknown> = { ...on('fake'), 'ngdpbase.sms.throttle.per-number.max': 1 };
      const { channel } = setup(t, settings);
      await channel.send(ctx, { to: NUMBER, kind: 'notice', body: 'x' });
      expect((await channel.send(ctx, { to: NUMBER, kind: 'notice', body: 'x' })).status).toBe('throttled');
      settings['ngdpbase.sms.throttle.per-number.max'] = 10;
      expect((await channel.send(ctx, { to: NUMBER, kind: 'notice', body: 'x' })).status).toBe('sent');
    });
  });
});
