import { describe, it, expect, beforeEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { AUDIT_EVENTS_KEY, bindAuditEvents } from '../../utils/auditRegistry';
import { PERMISSIONS_KEY, shippedPermissions } from '../../__tests__/__fixtures__/shippedPermissions';
import { jobContextFromSystem } from '../../context/JobContext';
import type { Transport } from '../../http/guardedFetch.js';
import { resolveEgressPolicy } from '../../http/egressPolicy.js';
import { SmsChannel } from '../SmsChannel.js';
import { TwilioSmsTransport } from '../TwilioSmsTransport.js';

// Fake values only: the token is generated per run, the number is Twilio's documented test number.
const SID = `AC${'a'.repeat(32)}`;
const TOKEN = randomUUID().replaceAll('-', '');
const FROM = '+15005550006';
const SERVICE = `MG${'b'.repeat(32)}`;
const TO = '+14155550142';
const P = 'ngdpbase.sms.transport.twilio.';

const ctx = jobContextFromSystem('System', 'twilio test');

interface Captured { url: URL; method: string; headers: Record<string, string>; body: string }

function capture(status: number, json: unknown) {
  const sent: Captured[] = [];
  const transport: Transport = async (url, init) => {
    sent.push({ url, method: init.method, headers: init.headers, body: init.body?.toString('utf8') ?? '' });
    return { status, headers: {}, body: Readable.from([Buffer.from(JSON.stringify(json))]) };
  };
  return { sent, transport };
}

const publicResolver = ((_host: string, _o: unknown, cb: (e: null, a: Array<{ address: string; family: number }>) => void) =>
  cb(null, [{ address: '34.200.0.1', family: 4 }])) as never;

const full: Record<string, unknown> = { [`${P}account-sid`]: SID, [`${P}auth-token`]: TOKEN, [`${P}from`]: FROM };

function make(settings: Record<string, unknown>, transport?: Transport) {
  const config = (key: string, d?: unknown): unknown => (key in settings ? settings[key] : d);
  const { policy } = resolveEgressPolicy(() => []);
  return new TwilioSmsTransport({ config, policy, ...(transport ? { transport } : {}), resolver: publicResolver });
}

/**
 * Each behaviour below was broken once on purpose and its tests went red: the
 * number-or-service requirement dropped, the token left out of the Basic
 * header, the service SID not preferred, the provider's message text copied
 * into the reason, and a transport failure rethrown.
 */
describe('TwilioSmsTransport (#1547)', () => {
  beforeEach(() => {
    bindAuditEvents((key, d) => (key === AUDIT_EVENTS_KEY ? {} : key === PERMISSIONS_KEY ? shippedPermissions : d));
  });

  describe('configuration', () => {
    it('is configured with a SID, a token and a sending number', () => {
      expect(make(full).state()).toEqual({ configured: true });
    });

    it('is configured with a SID, a token and a Messaging Service SID instead of a number', () => {
      const t = make({ [`${P}account-sid`]: SID, [`${P}auth-token`]: TOKEN, [`${P}messaging-service-sid`]: SERVICE });
      expect(t.state().configured).toBe(true);
    });

    it.each([
      ['the account SID', { [`${P}auth-token`]: TOKEN, [`${P}from`]: FROM }, 'account-sid'],
      ['the auth token', { [`${P}account-sid`]: SID, [`${P}from`]: FROM }, 'auth-token'],
      ['a sending number and a Messaging Service SID', { [`${P}account-sid`]: SID, [`${P}auth-token`]: TOKEN }, 'from']
    ])('is not configured without %s, and says which setting', (_what, settings, named) => {
      const state = make(settings).state();
      expect(state.configured).toBe(false);
      expect(state.reason).toContain(named);
    });

    it('is not configured when a value is the wrong shape, and the reason never echoes a value', () => {
      for (const bad of [{ [`${P}account-sid`]: 'nope' }, { [`${P}from`]: '4155550142' }, { [`${P}from`]: '', [`${P}messaging-service-sid`]: 'x' }]) {
        const state = make({ ...full, ...bad }).state();
        expect(state.configured).toBe(false);
        expect(JSON.stringify(state)).not.toContain(TOKEN);
        expect(JSON.stringify(state)).not.toContain('nope');
        expect(JSON.stringify(state)).not.toContain('4155550142');
      }
    });

    it('is not configured when the token reference cannot be resolved, and does not throw', () => {
      const config = (key: string): unknown => {
        if (key === `${P}auth-token`) throw new Error('environment variable TWILIO_AUTH_TOKEN is not set');
        return full[key];
      };
      const t = new TwilioSmsTransport({ config, policy: resolveEgressPolicy(() => []).policy });
      expect(t.state()).toMatchObject({ configured: false });
    });

    it('does not send, and does not fall back to anything, when it is not configured', async () => {
      const { sent, transport } = capture(201, { sid: 'SM1' });
      const out = await make({}, transport).send(TO, 'hi');
      expect(out).toMatchObject({ accepted: false });
      expect(sent).toHaveLength(0);
    });
  });

  describe('the request', () => {
    it('posts a form to the Messages API of the account over https', async () => {
      const { sent, transport } = capture(201, { sid: 'SMx', status: 'queued' });
      const out = await make(full, transport).send(TO, 'Approve this sign-in: https://wiki.example/a/1');
      expect(out).toEqual({ accepted: true, providerMessageId: 'SMx' });
      expect(sent).toHaveLength(1);
      expect(sent[0].method).toBe('POST');
      expect(sent[0].url.href).toBe(`https://api.twilio.com/2010-04-01/Accounts/${SID}/Messages.json`);
      expect(sent[0].headers['Content-Type']).toBe('application/x-www-form-urlencoded');
      const form = new URLSearchParams(sent[0].body);
      expect(Object.fromEntries(form)).toEqual({ To: TO, From: FROM, Body: 'Approve this sign-in: https://wiki.example/a/1' });
    });

    it('authenticates with HTTP Basic, SID and token, in the header and nowhere else', async () => {
      const { sent, transport } = capture(201, { sid: 'SMx' });
      await make(full, transport).send(TO, 'hi');
      expect(sent[0].headers['Authorization']).toBe(`Basic ${Buffer.from(`${SID}:${TOKEN}`).toString('base64')}`);
      expect(sent[0].url.href).not.toContain(TOKEN);
      expect(sent[0].body).not.toContain(TOKEN);
    });

    it('sends through the Messaging Service, not a number, when one is set', async () => {
      const { sent, transport } = capture(201, { sid: 'SMx' });
      await make({ ...full, [`${P}messaging-service-sid`]: SERVICE }, transport).send(TO, 'hi');
      const form = new URLSearchParams(sent[0].body);
      expect(form.get('MessagingServiceSid')).toBe(SERVICE);
      expect(form.has('From')).toBe(false);
    });

    it('encodes a body with reserved characters and non-ASCII text', async () => {
      const { sent, transport } = capture(201, { sid: 'SMx' });
      await make(full, transport).send(TO, 'a&b=c +d é\nhttps://x/?q=1&r=2');
      expect(new URLSearchParams(sent[0].body).get('Body')).toBe('a&b=c +d é\nhttps://x/?q=1&r=2');
    });

    it('does not follow a redirect with the credentials', async () => {
      const { sent, transport } = capture(302, {});
      const out = await make(full, transport).send(TO, 'hi');
      expect(out.accepted).toBe(false);
      expect(sent).toHaveLength(1);
    });
  });

  describe('errors', () => {
    it('reports a refusal by Twilio as an outcome with its code, never its message, the number or the token', async () => {
      const { transport } = capture(400, {
        code: 21211,
        message: `The 'To' number ${TO} is not a valid phone number (${TOKEN})`,
        status: 400
      });
      const out = await make(full, transport).send(TO, 'hi');
      expect(out.accepted).toBe(false);
      expect(out.reason).toContain('21211');
      for (const secret of [TO, '4155550142', TOKEN, SID, FROM]) expect(out.reason).not.toContain(secret);
    });

    it.each([401, 403, 429, 500, 503])('maps HTTP %i without a JSON body to a reason that carries only the status', async (status) => {
      const { transport } = capture(status, 'not json at all');
      const out = await make(full, transport).send(TO, 'hi');
      expect(out.accepted).toBe(false);
      expect(out.reason).toContain(String(status));
      expect(out.reason).not.toContain(TOKEN);
    });

    it('does not accept a 200 that carries no message sid', async () => {
      const { transport } = capture(200, {});
      expect((await make(full, transport).send(TO, 'hi')).accepted).toBe(false);
    });

    it('turns a network failure into an outcome without the number, the token or the error text', async () => {
      const transport: Transport = async () => {
        throw new Error(`connect ECONNREFUSED ${TO} ${TOKEN}`);
      };
      const out = await make(full, transport).send(TO, 'hi');
      expect(out.accepted).toBe(false);
      expect(out.reason).not.toContain(TO);
      expect(out.reason).not.toContain(TOKEN);
    });

    it('never logs the token, the number or the body', async () => {
      const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
      const { transport } = capture(401, { code: 20003, message: TOKEN });
      await make(full, transport).send(TO, 'secret body text');
      const logged = JSON.stringify(spies.flatMap((s) => s.mock.calls));
      for (const s of spies) s.mockRestore();
      for (const secret of [TOKEN, TO, 'secret body text']) expect(logged).not.toContain(secret);
    });
  });

  describe('registered with the channel', () => {
    function channelFor(transport: TwilioSmsTransport, setting: string) {
      const events: Array<Record<string, unknown>> = [];
      const sink = {
        logAuditEvent: vi.fn(async (e: Record<string, unknown>) => {
          events.push(e);
          return 'id';
        }),
        flushAuditQueue: vi.fn(async () => undefined)
      };
      const config = (key: string, d?: unknown): unknown => (key === 'ngdpbase.sms.transport' ? setting : d);
      return { channel: new SmsChannel({ transports: [transport], config, sink }), events };
    }

    it('has the id the transport setting names', () => {
      expect(make(full).id).toBe('twilio');
    });

    it('sends through the channel when selected, and the audit record holds no token and no full number', async () => {
      const { sent, transport } = capture(201, { sid: 'SMch' });
      const { channel, events } = channelFor(make(full, transport), 'twilio');
      const r = await channel.send(ctx, { to: TO, kind: 'signin-link', body: 'hi' });
      expect(r).toMatchObject({ status: 'sent', providerMessageId: 'SMch' });
      expect(sent).toHaveLength(1);
      expect(JSON.stringify(events)).not.toContain(TOKEN);
      expect(JSON.stringify(events)).not.toContain(TO);
    });

    it('is refused by the channel, with nothing sent, when selected but not configured', async () => {
      const { sent, transport } = capture(201, { sid: 'SM1' });
      const { channel, events } = channelFor(make({ [`${P}account-sid`]: SID }, transport), 'twilio');
      const r = await channel.send(ctx, { to: TO, kind: 'signin-link', body: 'hi' });
      expect(r).toMatchObject({ status: 'refused', reason: 'not-configured' });
      expect(sent).toHaveLength(0);
      expect(events[0]).toMatchObject({ eventType: 'sms-refuse' });
    });

    it('does not send when another transport (or none) is selected', async () => {
      const { sent, transport } = capture(201, { sid: 'SM1' });
      const { channel } = channelFor(make(full, transport), '');
      expect(await channel.send(ctx, { to: TO, kind: 'signin-link', body: 'hi' })).toMatchObject({ status: 'refused', reason: 'no-transport' });
      expect(sent).toHaveLength(0);
    });

    it('puts the Twilio failure reason in the sms-sendfail record without the number', async () => {
      const { transport } = capture(400, { code: 21610, message: `${TO} unsubscribed` });
      const { channel, events } = channelFor(make(full, transport), 'twilio');
      const r = await channel.send(ctx, { to: TO, kind: 'signin-link', body: 'hi' });
      expect(r.status).toBe('failed');
      expect(events[0]).toMatchObject({ eventType: 'sms-sendfail' });
      expect(JSON.stringify(events)).not.toContain(TO);
    });
  });
});
