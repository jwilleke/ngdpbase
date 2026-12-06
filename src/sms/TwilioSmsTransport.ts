import { guardedFetch, type Transport } from '../http/guardedFetch.js';
import type { Resolver } from '../http/guardedLookup.js';
import type { EgressPolicy } from '../http/ssrf.js';
import type { SmsSendOutcome, SmsTransport } from './SmsTransport.js';

const KEY = 'ngdpbase.sms.transport.twilio.';
const ACCOUNT_SID = /^AC[0-9a-fA-F]{32}$/;
const SERVICE_SID = /^MG[0-9a-fA-F]{32}$/;
const E164 = /^\+[1-9]\d{7,14}$/;
const API = 'https://api.twilio.com/2010-04-01/Accounts';
const TIMEOUT_MS = 15_000;
const MAX_BYTES = 64 * 1024;

export interface TwilioSmsDeps {
  config: (key: string, defaultValue?: unknown) => unknown;
  /** The site's egress policy (`resolveEgressPolicy`). */
  policy: EgressPolicy;
  /** Test seams of the guarded client; never set in production. */
  transport?: Transport;
  resolver?: Resolver;
}

interface Settings {
  accountSid: string;
  authToken: string;
  from?: string;
  messagingServiceSid?: string;
}

/**
 * Twilio Messaging over raw HTTPS (#1547), behind the SMS channel (#1707).
 * Settings are read on each call. The auth token is only ever placed in the
 * Authorization header; nothing here logs, and a reason carries Twilio's
 * numeric error code or the HTTP status, never its message text (which can
 * repeat the number).
 */
export class TwilioSmsTransport implements SmsTransport {
  readonly id = 'twilio';

  constructor(private readonly deps: TwilioSmsDeps) {}

  state(): { configured: boolean; reason?: string } {
    const r = this.read();
    return 'reason' in r ? { configured: false, reason: r.reason } : { configured: true };
  }

  async send(to: string, body: string): Promise<SmsSendOutcome> {
    const r = this.read();
    if ('reason' in r) return { accepted: false, reason: r.reason };
    const form = new URLSearchParams({ To: to, Body: body });
    if (r.messagingServiceSid) form.set('MessagingServiceSid', r.messagingServiceSid);
    else form.set('From', r.from ?? '');

    let res: Awaited<ReturnType<typeof guardedFetch>>;
    try {
      res = await guardedFetch(`${API}/${r.accountSid}/Messages.json`, {
        policy: this.deps.policy,
        method: 'POST',
        body: form.toString(),
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
          Authorization: `Basic ${Buffer.from(`${r.accountSid}:${r.authToken}`).toString('base64')}`
        },
        timeoutMs: TIMEOUT_MS,
        maxBytes: MAX_BYTES,
        ...(this.deps.transport ? { transport: this.deps.transport } : {}),
        ...(this.deps.resolver ? { resolver: this.deps.resolver } : {})
      });
    } catch {
      return { accepted: false, reason: 'could not reach Twilio' };
    }

    let json: { sid?: unknown; code?: unknown } = {};
    try {
      const parsed: unknown = JSON.parse(res.body.toString('utf8'));
      if (parsed && typeof parsed === 'object') json = parsed;
    } catch {
      // Not JSON: the status alone is reported.
    }
    if ((res.status === 200 || res.status === 201) && typeof json.sid === 'string' && json.sid) {
      return { accepted: true, providerMessageId: json.sid };
    }
    const code = typeof json.code === 'number' ? ` code ${json.code}` : '';
    return { accepted: false, reason: `Twilio refused the message (HTTP ${res.status}${code})` };
  }

  /** The settings, or why they are not usable; the reason names a setting, never a value. */
  private read(): Settings | { reason: string } {
    let accountSid: string;
    let authToken: string;
    let from: string;
    let messagingServiceSid: string;
    try {
      accountSid = this.text(`${KEY}account-sid`);
      authToken = this.text(`${KEY}auth-token`);
      from = this.text(`${KEY}from`);
      messagingServiceSid = this.text(`${KEY}messaging-service-sid`);
    } catch {
      return { reason: 'a Twilio setting could not be read (an unset environment reference?)' };
    }
    if (!accountSid) return { reason: `${KEY}account-sid is not set` };
    if (!ACCOUNT_SID.test(accountSid)) return { reason: `${KEY}account-sid is not an account SID (AC…)` };
    if (!authToken) return { reason: `${KEY}auth-token is not set` };
    if (!from && !messagingServiceSid) return { reason: `${KEY}from or ${KEY}messaging-service-sid is not set` };
    if (messagingServiceSid && !SERVICE_SID.test(messagingServiceSid)) return { reason: `${KEY}messaging-service-sid is not a Messaging Service SID (MG…)` };
    if (!messagingServiceSid && !E164.test(from)) return { reason: `${KEY}from is not an E.164 number` };
    return { accountSid, authToken, ...(from ? { from } : {}), ...(messagingServiceSid ? { messagingServiceSid } : {}) };
  }

  private text(key: string): string {
    const v = this.deps.config(key, '');
    return typeof v === 'string' ? v.trim() : '';
  }
}
