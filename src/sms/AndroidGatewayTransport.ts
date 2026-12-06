import { guardedFetch } from '../http/guardedFetch.js';
import type { EgressPolicy } from '../http/ssrf.js';
import type { SmsDeliveryStatus, SmsSendOutcome, SmsTransport } from './SmsTransport.js';
import type { SmsConfigReader } from './SmsChannel.js';

const KEY = 'ngdpbase.sms.android-gateway';
const TIMEOUT_MS = 10_000;

export interface GatewayRequest {
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
}

/** The HTTP call, injected: the site's guarded client in production, a mock in tests. */
export type GatewayHttp = (url: string, init: GatewayRequest) => Promise<{ status: number; body: string }>;

export interface AndroidGatewayOptions {
  config: SmsConfigReader;
  http: GatewayHttp;
}

interface Settings {
  url: string;
  authorization: string;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function parse(body: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(body);
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * Sends through SMS Gateway for Android (capcom6), in its local-server or
 * private-server mode (#1548). One HTTP call per message; the phone sends it
 * with its own SIM. Reasons name the HTTP status only: a gateway's reply can
 * echo the number, and the credentials never leave the Authorization header.
 */
export class AndroidGatewayTransport implements SmsTransport {
  readonly id = 'android-gateway';

  constructor(private readonly opts: AndroidGatewayOptions) {}

  state(): { configured: boolean; reason?: string } {
    const missing = this.missing();
    return missing ? { configured: false, reason: missing } : { configured: true };
  }

  async send(to: string, body: string): Promise<SmsSendOutcome> {
    const settings = this.settings();
    if (!settings) return { accepted: false, reason: this.missing() ?? 'not configured' };
    let res;
    try {
      res = await this.opts.http(`${settings.url}/message`, {
        method: 'POST',
        headers: { Authorization: settings.authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: body, phoneNumbers: [to] }),
        timeoutMs: TIMEOUT_MS
      });
    } catch {
      return { accepted: false, reason: 'gateway unreachable' };
    }
    if (res.status >= 200 && res.status < 300) {
      const id = parse(res.body)['id'];
      return typeof id === 'string' && id ? { accepted: true, providerMessageId: id } : { accepted: true };
    }
    if (res.status === 401 || res.status === 403) {
      return { accepted: false, reason: `gateway refused the credentials (HTTP ${res.status})` };
    }
    if (res.status >= 500) {
      return { accepted: false, reason: `gateway error (HTTP ${res.status})` };
    }
    return { accepted: false, reason: `gateway rejected the request (HTTP ${res.status})` };
  }

  async deliveryStatus(providerMessageId: string): Promise<SmsDeliveryStatus> {
    const settings = this.settings();
    if (!settings) return 'unknown';
    try {
      const res = await this.opts.http(`${settings.url}/message/${encodeURIComponent(providerMessageId)}`, {
        method: 'GET',
        headers: { Authorization: settings.authorization },
        timeoutMs: TIMEOUT_MS
      });
      if (res.status < 200 || res.status >= 300) return 'unknown';
      switch (parse(res.body)['state']) {
      case 'Delivered':
        return 'delivered';
      case 'Failed':
        return 'failed';
      case 'Pending':
      case 'Processed':
      case 'Sent':
        return 'pending';
      default:
        return 'unknown';
      }
    } catch {
      return 'unknown';
    }
  }

  private read(name: string): string {
    try {
      return text(this.opts.config(`${KEY}.${name}`, ''));
    } catch {
      // A "$NAME" reference to an unset .env variable throws; that is "not set", and the message is not passed on.
      return '';
    }
  }

  /** The name of the first missing setting; never a value. */
  private missing(): string | undefined {
    for (const name of ['url', 'username', 'password']) {
      if (!this.read(name)) return `${KEY}.${name} is not set`;
    }
    try {
      const protocol = new URL(this.read('url')).protocol;
      if (protocol !== 'http:' && protocol !== 'https:') return `${KEY}.url must be http or https`;
    } catch {
      return `${KEY}.url is not a valid URL`;
    }
    return undefined;
  }

  private settings(): Settings | null {
    if (this.missing()) return null;
    const credentials = Buffer.from(`${this.read('username')}:${this.read('password')}`).toString('base64');
    return { url: this.read('url').replace(/\/+$/, ''), authorization: `Basic ${credentials}` };
  }
}

/**
 * The production `GatewayHttp`: the site's guarded client, so the gateway's
 * address is checked against the egress policy like any other outbound call.
 * A gateway on a private address needs that range in
 * `ngdpbase.security.egress.allowed-ranges`.
 */
export function guardedGatewayHttp(policy: EgressPolicy): GatewayHttp {
  return async (url, init) => {
    const res = await guardedFetch(url, {
      policy,
      method: init.method,
      headers: init.headers,
      timeoutMs: init.timeoutMs,
      maxBytes: 64 * 1024,
      maxRedirects: 0,
      ...(init.body === undefined ? {} : { body: init.body })
    });
    return { status: res.status, body: res.body.toString('utf8') };
  };
}
