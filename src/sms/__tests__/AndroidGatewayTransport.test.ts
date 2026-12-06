import { describe, it, expect, beforeEach, vi } from 'vitest';
import { AUDIT_EVENTS_KEY, bindAuditEvents } from '../../utils/auditRegistry';
import { PERMISSIONS_KEY, shippedPermissions } from '../../__tests__/__fixtures__/shippedPermissions';
import { jobContextFromSystem } from '../../context/JobContext';
import { SmsChannel } from '../SmsChannel.js';
import { AndroidGatewayTransport, guardedGatewayHttp, type GatewayHttp } from '../AndroidGatewayTransport.js';

const NUMBER = '+14155550142';
const USER = 'gw-user-7731';
const PASS = 'gw-pass-9942';
const URL_BASE = 'https://sms.example.org/api/3rdparty/v1';
const ctx = jobContextFromSystem('System', 'android gateway test');

const FULL: Record<string, unknown> = {
  'ngdpbase.sms.android-gateway.url': URL_BASE,
  'ngdpbase.sms.android-gateway.username': USER,
  'ngdpbase.sms.android-gateway.password': PASS
};

function make(settings: Record<string, unknown> = FULL, reply: { status: number; body: string } | Error = { status: 202, body: '{"id":"gw-1","state":"Pending"}' }) {
  const http = vi.fn<GatewayHttp>(async () => {
    if (reply instanceof Error) throw reply;
    return reply;
  });
  const config = (key: string, d?: unknown): unknown => (key in settings ? settings[key] : d);
  return { transport: new AndroidGatewayTransport({ config, http }), http };
}

describe('AndroidGatewayTransport (#1548)', () => {
  describe('configuration', () => {
    it('is not configured with no settings, and never calls the gateway', async () => {
      const { transport, http } = make({});
      expect(transport.state().configured).toBe(false);
      const out = await transport.send(NUMBER, 'hi');
      expect(out.accepted).toBe(false);
      expect(http).not.toHaveBeenCalled();
    });

    it.each(['url', 'username', 'password'])('is not configured without %s', async (missing) => {
      const settings = { ...FULL };
      delete settings[`ngdpbase.sms.android-gateway.${missing}`];
      const { transport, http } = make(settings);
      const state = transport.state();
      expect(state.configured).toBe(false);
      expect(state.reason).toContain(missing);
      expect((await transport.send(NUMBER, 'hi')).accepted).toBe(false);
      expect(http).not.toHaveBeenCalled();
    });

    it('is not configured when a value is empty', () => {
      const { transport } = make({ ...FULL, 'ngdpbase.sms.android-gateway.password': '' });
      expect(transport.state().configured).toBe(false);
    });

    it('is not configured, rather than throwing, when a $NAME reference to .env is unset', async () => {
      const config = (key: string, d?: unknown): unknown => {
        if (key.endsWith('.password')) throw new Error(`${key} references NGDPBASE_SMS_GW_PASSWORD, which is not set`);
        return FULL[key] ?? d;
      };
      const http = vi.fn<GatewayHttp>();
      const transport = new AndroidGatewayTransport({ config, http });
      expect(transport.state()).toEqual({ configured: false, reason: 'ngdpbase.sms.android-gateway.password is not set' });
      expect((await transport.send(NUMBER, 'hi')).accepted).toBe(false);
      expect(http).not.toHaveBeenCalled();
    });

    it('refuses a url that is not http or https', () => {
      const { transport } = make({ ...FULL, 'ngdpbase.sms.android-gateway.url': 'ftp://sms.example.org' });
      expect(transport.state().configured).toBe(false);
    });

    it('is configured with all three, and the reason never carries a credential', () => {
      const { transport } = make();
      expect(transport.id).toBe('android-gateway');
      expect(transport.state()).toEqual({ configured: true });
      const bad = make({ ...FULL, 'ngdpbase.sms.android-gateway.url': 'ftp://u:' + PASS + '@h' }).transport.state();
      expect(JSON.stringify(bad)).not.toContain(PASS);
    });
  });

  describe('the request', () => {
    it('posts one message to {url}/message with basic auth and a JSON body', async () => {
      const { transport, http } = make();
      await transport.send(NUMBER, 'Approve: https://x.example/a');
      expect(http).toHaveBeenCalledTimes(1);
      const [url, init] = http.mock.calls[0];
      expect(url).toBe(`${URL_BASE}/message`);
      expect(init.method).toBe('POST');
      expect(init.headers['Authorization']).toBe(`Basic ${Buffer.from(`${USER}:${PASS}`).toString('base64')}`);
      expect(init.headers['Content-Type']).toBe('application/json');
      expect(JSON.parse(init.body)).toEqual({ message: 'Approve: https://x.example/a', phoneNumbers: [NUMBER] });
      expect(init.timeoutMs).toBeGreaterThan(0);
    });

    it('tolerates a trailing slash on the url', async () => {
      const { transport, http } = make({ ...FULL, 'ngdpbase.sms.android-gateway.url': `${URL_BASE}/` });
      await transport.send(NUMBER, 'hi');
      expect(http.mock.calls[0][0]).toBe(`${URL_BASE}/message`);
    });

    it('reads settings on each send, so a change applies without a restart', async () => {
      const settings = { ...FULL };
      const http = vi.fn<GatewayHttp>(async () => ({ status: 202, body: '{"id":"a"}' }));
      const transport = new AndroidGatewayTransport({ config: (k, d) => (k in settings ? settings[k] : d), http });
      await transport.send(NUMBER, 'one');
      settings['ngdpbase.sms.android-gateway.url'] = 'http://gateway.example.org:8080';
      await transport.send(NUMBER, 'two');
      expect(http.mock.calls[1][0]).toBe('http://gateway.example.org:8080/message');
    });
  });

  describe('outcomes', () => {
    it('accepts a 202 and returns the gateway message id', async () => {
      const { transport } = make();
      expect(await transport.send(NUMBER, 'hi')).toEqual({ accepted: true, providerMessageId: 'gw-1' });
    });

    it('accepts a 2xx with an unreadable body, without an id', async () => {
      const { transport } = make(FULL, { status: 200, body: 'ok' });
      expect(await transport.send(NUMBER, 'hi')).toEqual({ accepted: true });
    });

    it.each([
      [401, 'credentials'],
      [403, 'credentials'],
      [400, 'rejected'],
      [503, 'error']
    ])('maps HTTP %i to a refusal naming "%s"', async (status, word) => {
      // The gateway may echo the number and the request; none of it may be in the reason.
      const { transport } = make(FULL, { status, body: `bad request for ${NUMBER} user ${USER} pass ${PASS}` });
      const out = await transport.send(NUMBER, 'hi');
      expect(out.accepted).toBe(false);
      expect(out.reason).toContain(word);
      expect(out.reason).toContain(String(status));
    });

    it('maps a network failure to a refusal, not a throw', async () => {
      const { transport } = make(FULL, new Error(`connect ECONNREFUSED sms.example.org for ${NUMBER} as ${USER}:${PASS}`));
      const out = await transport.send(NUMBER, 'hi');
      expect(out.accepted).toBe(false);
      expect(out.reason).toContain('unreachable');
    });

    it('never puts the number or a credential in any reason', async () => {
      const replies: Array<{ status: number; body: string } | Error> = [
        { status: 401, body: `${NUMBER} ${USER} ${PASS}` },
        { status: 500, body: `${NUMBER} ${USER} ${PASS}` },
        new Error(`${NUMBER} ${USER} ${PASS}`)
      ];
      for (const reply of replies) {
        const out = await make(FULL, reply).transport.send(NUMBER, 'hi');
        const reason = out.reason ?? '';
        for (const secret of [NUMBER, '4155550142', USER, PASS, Buffer.from(`${USER}:${PASS}`).toString('base64')]) {
          expect(reason).not.toContain(secret);
        }
      }
    });
  });

  describe('delivery status', () => {
    const status = async (body: string, code = 200) => {
      const { transport, http } = make(FULL, { status: code, body });
      const s = await transport.deliveryStatus('gw-1');
      return { s, http };
    };

    it('asks GET {url}/message/{id} with the same auth', async () => {
      const { http } = await status('{"state":"Delivered"}');
      const [url, init] = http.mock.calls[0];
      expect(url).toBe(`${URL_BASE}/message/gw-1`);
      expect(init.method).toBe('GET');
      expect(init.headers['Authorization']).toMatch(/^Basic /);
    });

    it('encodes the id into the path', async () => {
      const { transport, http } = make(FULL, { status: 200, body: '{"state":"Sent"}' });
      await transport.deliveryStatus('../x?y');
      expect(http.mock.calls[0][0]).toBe(`${URL_BASE}/message/..%2Fx%3Fy`);
    });

    it.each([
      ['Delivered', 'delivered'],
      ['Failed', 'failed'],
      ['Pending', 'pending'],
      ['Processed', 'pending'],
      ['Sent', 'pending'],
      ['Nonsense', 'unknown']
    ])('maps %s to %s', async (state, expected) => {
      expect((await status(`{"state":"${state}"}`)).s).toBe(expected);
    });

    it('is unknown on an error status, a bad body, or an unreachable gateway', async () => {
      expect((await status('{}', 500)).s).toBe('unknown');
      expect((await status('not json')).s).toBe('unknown');
      const { transport } = make(FULL, new Error('down'));
      expect(await transport.deliveryStatus('gw-1')).toBe('unknown');
    });

    it('does not call the gateway when not configured', async () => {
      const { transport, http } = make({});
      expect(await transport.deliveryStatus('gw-1')).toBe('unknown');
      expect(http).not.toHaveBeenCalled();
    });
  });

  describe('registered with the channel', () => {
    beforeEach(() => {
      bindAuditEvents((key, d) => (key === AUDIT_EVENTS_KEY ? {} : key === PERMISSIONS_KEY ? shippedPermissions : d));
    });

    function channelWith(settings: Record<string, unknown>, reply?: { status: number; body: string }) {
      const { transport, http } = make(settings, reply);
      const events: Array<Record<string, unknown>> = [];
      const sink = {
        logAuditEvent: vi.fn(async (e: Record<string, unknown>) => {
          events.push(e);
          return 'id';
        }),
        flushAuditQueue: vi.fn(async () => undefined)
      };
      const config = (key: string, d?: unknown): unknown => (key in settings ? settings[key] : d);
      return { channel: new SmsChannel({ transports: [transport], config, sink }), http, events };
    }

    it('sends through the gateway when selected and configured', async () => {
      const { channel, http, events } = channelWith({ ...FULL, 'ngdpbase.sms.transport': 'android-gateway' });
      const res = await channel.send(ctx, { to: NUMBER, kind: 'signin-link', body: 'hi' });
      expect(res).toMatchObject({ status: 'sent', providerMessageId: 'gw-1' });
      expect(http).toHaveBeenCalledTimes(1);
      expect(events.map((e) => e.eventType)).toEqual(['sms-send']);
    });

    it('is refused as not-configured, with no call, when selected but missing credentials', async () => {
      const { channel, http, events } = channelWith({
        'ngdpbase.sms.transport': 'android-gateway',
        'ngdpbase.sms.android-gateway.url': URL_BASE
      });
      const res = await channel.send(ctx, { to: NUMBER, kind: 'signin-link', body: 'hi' });
      expect(res).toEqual({ status: 'refused', reason: 'not-configured' });
      expect(http).not.toHaveBeenCalled();
      expect(events.map((e) => e.eventType)).toEqual(['sms-refuse']);
    });

    it('is not used when another transport (or none) is selected, so it never stands in silently', async () => {
      for (const selected of ['', 'twilio']) {
        const { channel, http } = channelWith({ ...FULL, 'ngdpbase.sms.transport': selected });
        const res = await channel.send(ctx, { to: NUMBER, kind: 'notice', body: 'hi' });
        expect(res.status).toBe('refused');
        expect(http).not.toHaveBeenCalled();
      }
    });

    it('a gateway refusal is audited as sms-sendfail with no number, credential or full body', async () => {
      const { channel, events } = channelWith({ ...FULL, 'ngdpbase.sms.transport': 'android-gateway' }, { status: 401, body: `${NUMBER} ${PASS}` });
      const res = await channel.send(ctx, { to: NUMBER, kind: 'notice', body: 'secret text' });
      expect(res.status).toBe('failed');
      const dump = JSON.stringify(events);
      expect(events.map((e) => e.eventType)).toEqual(['sms-sendfail']);
      for (const s of [NUMBER, PASS, USER, 'secret text']) expect(dump).not.toContain(s);
    });
  });

  describe('guardedGatewayHttp', () => {
    it('is refused by the egress guard for a loopback address, with no connection made', async () => {
      const http = guardedGatewayHttp({ deniedRanges: [], allowedRanges: [] });
      await expect(http('http://127.0.0.1:9/message', { method: 'GET', headers: {}, timeoutMs: 1000 })).rejects.toThrow();
    });
  });
});
