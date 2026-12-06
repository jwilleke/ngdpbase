# SMS channel interface: requirements and design

The one contract a text-message transport implements, and the one throttle and audit path every send goes through. This is [#1707](https://github.com/jwilleke/ngdpbase/issues/1707), the first step of epic [#1549](https://github.com/jwilleke/ngdpbase/issues/1549). The transports [#1547](https://github.com/jwilleke/ngdpbase/issues/1547) (Twilio Messaging) and [#1548](https://github.com/jwilleke/ngdpbase/issues/1548) (Android gateway) implement only sending.

Status: draft. Written against master at `32a7e1fdb`. The questions only the operator can answer are in [Open questions](#open-questions), each with a recommended default; the build below uses those defaults.

## Prior work

Checked on 2026-12-06 against master at `32a7e1fdb`:

- `git grep -il "sms\|twilio" -- src` finds the credential kind name `sms` and comments. No code sends a text message.
- Open and closed issues and pull requests that mention SMS: [#1547](https://github.com/jwilleke/ngdpbase/issues/1547), [#1548](https://github.com/jwilleke/ngdpbase/issues/1548), [#1549](https://github.com/jwilleke/ngdpbase/issues/1549), [#1528](https://github.com/jwilleke/ngdpbase/issues/1528) (Twilio Verify, a different thing: it sends and checks its own code), [#1533](https://github.com/jwilleke/ngdpbase/issues/1533) and its merged requirements PR [#2630](https://github.com/jwilleke/ngdpbase/pull/2630). None is an implementation of this interface.
- [channel-preferences-design.md](../planning/channel-preferences-design.md) (for [#1533](https://github.com/jwilleke/ngdpbase/issues/1533)) already says the `text` channel "wraps the transport interface of #1707" and that `ChannelManager` owns consent, choice and the per-person limits. This design is that interface. It does not build `ChannelManager`.
- Throttle: `SimpleRateLimiter` ([SimpleRateLimiter.ts](../../src/utils/SimpleRateLimiter.ts)) is the in-memory per-key limiter other routes use. It is reused, not rewritten.
- Audit: `recordAuditEvent` with names declared in `config/app-default-config.json` ([auditEvents.ts](../../src/utils/auditEvents.ts)). The `signinapproval-sendfail` and `signinapproval-throttle` events are the pattern for send failure and throttle. They stay for the approval page; the text path adds its own names.
- Notification: `NotificationManager` is in-app plus administrator email. It has no per-number path and is not touched.

Nothing to reuse as a transport contract, so one is added.

## Requirements

| ID | Requirement |
| --- | --- |
| S1 | A transport implements one interface: say whether it is fully configured, send one message to one E.164 number, and optionally report delivery. It never throttles and never audits. |
| S2 | A transport that is not fully configured is never offered, and a send through it is refused, not attempted (a factor is off until truly available, [#1523](https://github.com/jwilleke/ngdpbase/issues/1523)). |
| S3 | Every send goes through one function that applies the limits and writes the audit record. A transport cannot be reached any other way. |
| S4 | Sends to one number are limited per window. A refused send is not handed to the transport. |
| S5 | Every send, refusal, throttle and failure is audited. A full number never reaches an audit record, a log line or an error message: the last two digits only. |
| S6 | The operator documentation states costs, US registration and carrier terms. |

Out of scope: consent, which channel a person uses, and the choice of a number ([#1533](https://github.com/jwilleke/ngdpbase/issues/1533)); the per-person limit, which stays in `ChannelManager`; Twilio Verify; the two transports.

## Data flow

The caller is server code (later `ChannelManager`). A person approves nothing here: consent and verification of the number happen before a caller may ask for a send.

```mermaid
flowchart LR
  subgraph SITE["ngdpbase process"]
    CALLER["Caller: ChannelManager (#2628), after consent and a verified number"]
    SC["SmsChannel: configured check, number check, per-number throttle, audit"]
    TR["SmsTransport: Twilio (#1547) or Android gateway (#1548)"]
    AU["AuditManager"]
  end
  subgraph HOST["Owner-only files on the host"]
    ENV[(".env: transport secrets, read by the transport only")]
    AL[("audit log")]
  end
  subgraph NET["Outside the site"]
    PROV["Provider or phone"]
    PH["Person's phone"]
  end
  CALLER -->|"to, kind, typed body"| SC
  SC -->|"refused or throttled: no send"| AU
  SC -->|"send"| TR
  ENV -.-> TR
  TR --> PROV --> PH
  SC -->|"sms-send, sms-sendfail, last two digits only"| AU
  AU --> AL
```

Where secrets live: transport credentials stay in `.env` and are read by the transport. `SmsChannel` never sees them. The throttle counters are in memory, keyed on a hash of the number, as the other limiters are; a restart clears them.

## Design

New directory `src/sms/`:

- `SmsTransport.ts`: the interface and its result type.
- `SmsChannel.ts`: the registry of transports and `send`.

```typescript
interface SmsTransport {
  readonly id: string;
  /** Fully configured and usable now; the reason is shown to the operator. */
  state(): { configured: boolean; reason?: string };
  /** One message to one E.164 number. Resolves with the outcome; does not throw for a refusal by the provider. */
  send(to: string, body: string): Promise<{ accepted: boolean; providerMessageId?: string; reason?: string }>;
  /** Delivery status where the provider reports it. */
  deliveryStatus?(providerMessageId: string): Promise<'delivered' | 'failed' | 'pending' | 'unknown'>;
}
```

`SmsChannel.send(ctx, { to, kind, body })` takes the caller's `ActorContext` as a mandatory first argument, so every record names who asked ([audit-developer-guide.md](../guides/audit-developer-guide.md), step 6; the record's "who" is `actorOf(ctx)`). It does, in this order:

1. No transport selected, or `state().configured` false: refuse, audit `sms-refuse` with the reason. Nothing is counted against the number.
2. `to` is not E.164 (`+` and 8 to 15 digits): refuse, audit `sms-refuse`.
3. Per-number limit (`SimpleRateLimiter`, key is a SHA-256 of the number): over it, audit `sms-throttle` and return `throttled` with the retry time. The transport is not called.
4. Call the transport. A throw is caught and treated as a failure. Accepted: audit `sms-send`. Not accepted or thrown: audit `sms-sendfail`.

The result is `{ status: 'sent' | 'refused' | 'throttled' | 'failed', reason?, retryAfterMs?, providerMessageId? }`. Callers branch on the status and never see a transport error.

Audit metadata: transport id, `kind` (`signin-link`, `verification`, `notice`), the number as `+••••••12`, and the outcome. The message body is not recorded. All four events are `on-failure: continue`: a send is not made contingent on its record, matching `signinapproval-*`.

Settings, in `config/app-default-config.json`:

| Key | Default |
| --- | --- |
| `ngdpbase.sms.transport` | `""` (none) |
| `ngdpbase.sms.throttle.per-number.max` | `5` |
| `ngdpbase.sms.throttle.per-number.window-minutes` | `60` |

The limits are read on each send, so a change needs no restart, as for `/contact`.

## Plan

1. This design and the comment on [#1707](https://github.com/jwilleke/ngdpbase/issues/1707).
2. The interface, the throttle and the audit events, each with a test that it works and a test that it is refused when it should be, each test shown to fail when its behaviour is removed (the issue's Testing Considerations).
3. The operator documentation `docs/admin/SMS-Channel.md`.

Build sub-issues: none new. The transports are [#1547](https://github.com/jwilleke/ngdpbase/issues/1547) and [#1548](https://github.com/jwilleke/ngdpbase/issues/1548), and the wiring is slice 4 of [#2628](https://github.com/jwilleke/ngdpbase/issues/2628), all filed.

## Open questions

Each has a default the build uses until the role answers.

1. Site operator: how many texts to one number per hour is acceptable? Default: 5 per hour. It stops a loop or an abuser using the site to text a stranger, and still allows a person a few retries. Tunable by the two settings above.
2. Maintainer of the channel-preferences design ([#2628](https://github.com/jwilleke/ngdpbase/issues/2628)): should `ChannelManager` also write `channel-send` for a text, or only `sms-*`? Default: only `sms-*` for the send itself, and `ChannelManager` writes `channel-*` for what it decides (no consent, unavailable channel). One record per send, not two.
3. Site operator: is the per-account limit kept in `ChannelManager` (the 30 a day per person in the channel design) rather than duplicated here? Default: yes, here only per number, because this layer is handed a number, not always an account that owns it.
4. Site operator: may the audit record keep the last two digits of the number? Default: yes. It lets a reviewer match a complaint to a record without storing the number.
