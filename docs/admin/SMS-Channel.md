# SMS channel

How a site sends text messages: which transport carries them, the limit on messages to one number, what is recorded, and what it costs. This is the operator page for [#1707](https://github.com/jwilleke/ngdpbase/issues/1707), part of epic [#1549](https://github.com/jwilleke/ngdpbase/issues/1549). The design is [sms-channel-interface.md](../design/sms-channel-interface.md).

The channel is off until a transport is selected and fully configured. A site with none sends no text; every attempt is refused and recorded.

## Settings

| Key | Default | Meaning |
| --- | --- | --- |
| `ngdpbase.sms.transport` | `""` | The id of the transport to send through. Empty means none. |
| `ngdpbase.sms.throttle.per-number.max` | `5` | The most messages to one phone number in a window. |
| `ngdpbase.sms.throttle.per-number.window-minutes` | `60` | The window, in minutes. |

The limits are read on each send, so a change applies without a restart. The counts are kept in the memory of each server process: a restart clears them, and several copies of the server count separately. A message that was refused (no transport, not configured, not a valid number) does not use up a number's allowance; a message that was throttled or that failed at the provider does.

The transports themselves, Twilio Messaging ([#1547](https://github.com/jwilleke/ngdpbase/issues/1547)) and the Android gateway ([#1548](https://github.com/jwilleke/ngdpbase/issues/1548)), add their own settings and are documented with them. Neither exists yet, so no transport id can be selected today.

## What is recorded

Every attempt writes one audit record. Open `/admin/audit` and filter on the event name.

| Event | Meaning |
| --- | --- |
| `sms-send` | The message was handed to the transport and the transport accepted it. |
| `sms-sendfail` | The transport refused it or failed. The record has the transport's reason. |
| `sms-throttle` | Not sent: the number was over its limit. The record has the time to wait. |
| `sms-refuse` | Not sent: no transport selected, the transport is not fully configured (the record has its reason), or the number is not in E.164 form. |

A record names the account that asked, the transport, what the message was for, and the number cut to its last two digits (`+••••••42`). It never holds the full number or the message text.

## Costs and registration

Prices and rules change; check the provider before relying on any figure here. See [Delivery channels](../planning/authentication.md#delivery-channels) for the research behind this section.

- There is no free option for application-to-person sending in the US. Trial accounts at Twilio and Vonage send only to verified numbers, with a trial prefix, and are for development.
- Real sending to US numbers needs A2P 10DLC registration of the brand and the campaign, or a verified toll-free number. Expect a few dollars a month in fees, then about a cent a message. Messages from an unregistered sender may be filtered by carriers.
- RCS needs a registered, verified sender approved per carrier, is billed per message at SMS prices or more, and falls back to SMS.
- An Android phone as the gateway costs the phone and its plan. The phone must stay on, delivery is not guaranteed, and carriers' terms usually forbid automated sending from a consumer plan. Use it for a handful of messages on a hobby site, not for sign-in at scale.
- Carrier email-to-SMS gateways are not dependable and are not supported.

## Carrier terms

A person must agree to receive texts before the site sends any, and a reply of STOP must stop them. Consent and STOP are handled by the channel preferences work ([#1533](https://github.com/jwilleke/ngdpbase/issues/1533)); this page covers only the sending side. Do not send a message to a number nobody on the site has verified.
