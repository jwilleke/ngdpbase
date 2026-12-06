# Twilio Messaging for SMS

How to send text messages through your own Twilio account. This is the operator page for [jwilleke/ngdpbase#1547](https://github.com/jwilleke/ngdpbase/issues/1547), a transport behind the [SMS channel](SMS-Channel.md) (jwilleke/ngdpbase#1707), part of epic jwilleke/ngdpbase#1549.

The site sends its own text, such as a sign-in approval link, through Twilio's Messages API over HTTPS. It uses no Twilio library. This is not Twilio Verify, which writes and checks its own code message and cannot carry a link.

The transport is off until it is fully configured. Until then every send is refused and recorded (`sms-refuse`), and the site does not fall back to another channel.

## Before you configure anything: registration

Twilio will take your settings and the site will try to send, but US carriers block messages from an unregistered sender. The site cannot do this paperwork for you. It takes days to weeks, so start it first.

Pick one:

- __A2P 10DLC__ (a local 10-digit number). In the Twilio Console, register a Brand (your organisation; a sole proprietor registration exists for individuals), then a Campaign that describes the messages (for this site: account sign-in approval and notices), then attach the number to a Messaging Service that uses the campaign. Expect a one-time vetting fee and a monthly campaign fee.
- __A verified toll-free number__. Buy a toll-free number and submit Twilio's toll-free verification form (business details, the use case, sample messages, and how a person opts in). Until it is approved, messages from it are filtered.

Whichever you choose, the campaign or verification asks how people opt in and that STOP stops messages. See "Carrier terms" in [SMS channel](SMS-Channel.md). Sending outside the US has its own rules per country (sender ID registration in some); check Twilio's guidelines for each country you send to.

A Messaging Service also lets Twilio use RCS where the phone supports it, and spreads sending over several numbers.

A trial account sends only to numbers you have verified in the Console, with a trial prefix. Use it to try the setup, not for sign-in.

## Settings

| Key | Meaning |
| --- | --- |
| `ngdpbase.sms.transport` | Set to `twilio` to select this transport. |
| `ngdpbase.sms.transport.twilio.account-sid` | Your Account SID, starting `AC`. |
| `ngdpbase.sms.transport.twilio.auth-token` | Your Auth Token. A secret; see below. |
| `ngdpbase.sms.transport.twilio.from` | The sending number you own at Twilio, in E.164 form (`+15551234567`). |
| `ngdpbase.sms.transport.twilio.messaging-service-sid` | A Messaging Service SID, starting `MG`, instead of a number. If both are set, the Messaging Service is used. |

The transport is configured only when the account SID, the auth token, and a number or a Messaging Service SID are all set and have the right shape. Settings are read on each send, so a change applies without a restart. The reason for "not configured" is in the `sms-refuse` audit record and names the setting that is missing or malformed, never its value.

## Setting the auth token

The token lets anyone send text at your cost. Keep it out of config files, source control and pages.

1. Add it to the owner-only `.env` of the instance (`${FAST_STORAGE}/.env`), for example `TWILIO_AUTH_TOKEN=...`. Keep the file readable by the account that runs the site only.
2. In `app-custom-config.json`, set the key to a reference to the variable, not the token:

```json
{
  "ngdpbase.sms.transport": "twilio",
  "ngdpbase.sms.transport.twilio.account-sid": "AC...",
  "ngdpbase.sms.transport.twilio.auth-token": "$TWILIO_AUTH_TOKEN",
  "ngdpbase.sms.transport.twilio.from": "+15551234567"
}
```

If the variable is not set, the transport reports itself not configured; it does not throw and does not send. The key is declared `secret` in `ngdpbase.config.sensitive-values`, so Admin Configuration masks it and it is never written to the audit log. The account SID, number and Messaging Service SID are `sensitive`: shown only to an administrator.

Twilio lets you create a restricted API key (SID `SK…` with a secret) instead of using the main token. This transport authenticates with the Account SID and Auth Token only; to rotate the token, change it in the Console and in `.env`, then restart the site so the new environment is read.

## What goes to Twilio, and what comes back

For each message the site sends Twilio the destination number, the text, and the sending number or Messaging Service SID, to `api.twilio.com`. The request goes through the site's outbound guard, so `ngdpbase.security.egress` rules apply, and a redirect is never followed.

If Twilio refuses a message, the `sms-sendfail` record carries the HTTP status and Twilio's numeric error code (for example `HTTP 400 code 21211`; look the code up in Twilio's error reference). Twilio's own message text is not kept, because it repeats the number. A message Twilio accepted is not a message delivered: carriers can still filter it. Delivery status reports are not read yet.

Per-number limits are in [SMS channel](SMS-Channel.md). A limit across the whole account is not part of this transport; set spending limits and alerts in the Twilio Console.

## Checking it

1. Set the settings above and `ngdpbase.sms.transport` to `twilio`.
2. Trigger a message to a number you have verified (on a trial account, one verified in Twilio's Console).
3. In `/admin/audit`, filter on `sms-send`, `sms-sendfail` and `sms-refuse` to see the outcome.
