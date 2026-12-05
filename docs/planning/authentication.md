# Authentication — planning

The standing rules — how sign-in works today and how to change it — are in [authentication-developer-guide.md](../guides/authentication-developer-guide.md). This page keeps the plans, the decisions behind them, and prior art.

Where authentication in ngdpbase stands, what is planned, in what order, and which questions are still open. Gathered from the GitHub issues on 2026-10-01.

Mostly an index: where an issue holds a design, this page points at it and says how the pieces fit. Two things are recorded here because no issue holds them yet — what YourPHR needs from this work, and the delivery-channel research (2026-10-01). What `AuthManager` does today is [AuthManager.md](../managers/AuthManager.md) and the provider docs it links. How a request is authorised once someone is signed in is [security-posture.md](../security-posture.md) and [access-policies.md](../access-policies.md).

---

## Where it stands

`AuthManager` runs a chain of registered `AuthProvider`s, and routes talk only to the manager. Signing in is one step (a password, a passkey, a magic link or an identity provider) unless the person enrolled a second factor; then a password sign-in also needs that factor (#1523). Roles that need more than the sign-in gave step down.

__Implementation status__, checked against the code on 2026-10-04, not against the issues:

| Capability | Issue | Status |
| --- | --- | --- |
| Factor configuration: `ngdpbase.auth.factors`; each provider declares `amr` / `aal` / `acr`; config may lower, never raise; `assess()` | [#1523](https://github.com/jwilleke/ngdpbase/issues/1523) | Built ([#1551](https://github.com/jwilleke/ngdpbase/pull/1551)) |
| The session records how it signed in (`req.session.signIn`) on every sign-in path | [#1523](https://github.com/jwilleke/ngdpbase/issues/1523) | Built ([#1566](https://github.com/jwilleke/ngdpbase/pull/1566)) |
| Per-role `required-aal`; boot refuses a level no available factor reaches | [#1523](https://github.com/jwilleke/ngdpbase/issues/1523) | Built ([#1568](https://github.com/jwilleke/ngdpbase/pull/1568)) |
| `admin` / `user-admin` at AAL2; roles step down in a weaker session, with a banner; `profile-manage` kept through `vault-owner` | [#448](https://github.com/jwilleke/ngdpbase/issues/448), [#1523](https://github.com/jwilleke/ngdpbase/issues/1523) | Built ([#1569](https://github.com/jwilleke/ngdpbase/pull/1569)) |
| Credentials store: signed rows, owner-only file, no passwords; the password counts as a way in; Sign-in methods lists it | [#1524](https://github.com/jwilleke/ngdpbase/issues/1524) | Built ([#1564](https://github.com/jwilleke/ngdpbase/pull/1564), [#1585](https://github.com/jwilleke/ngdpbase/pull/1585)). TOTP, email/phone and device rows wait for their providers |
| Passkeys / WebAuthn: enrol, sign in, list, remove; a required name pre-filled from the device, rename | [#448](https://github.com/jwilleke/ngdpbase/issues/448), [#1591](https://github.com/jwilleke/ngdpbase/issues/1591) | Built ([#1569](https://github.com/jwilleke/ngdpbase/pull/1569), [#1587](https://github.com/jwilleke/ngdpbase/pull/1587), [#1590](https://github.com/jwilleke/ngdpbase/pull/1590)) |
| Session idle timeout: site value, a shorter one per role, the warning before sign-out | [#1546](https://github.com/jwilleke/ngdpbase/issues/1546) | Built ([#1552](https://github.com/jwilleke/ngdpbase/pull/1552), [#1567](https://github.com/jwilleke/ngdpbase/pull/1567)); the posture note at or above `max-age` is not |
| No way to AAL2 means AAL1, per account: a role never requires more than the account's allowed methods reach (never below 1), in the step-down, step-up and re-auth | [#1690](https://github.com/jwilleke/ngdpbase/issues/1690) | Built ([#1691](https://github.com/jwilleke/ngdpbase/pull/1691)) |
| Step-up: `account-security`, `config-manage`, `secret-reveal`, `token-mint` ask for a fresh factor (5 minutes, at the roles' level) at `/auth/reauth`; delegated credentials refused; audited | [#1525](https://github.com/jwilleke/ngdpbase/issues/1525) | Built ([#1598](https://github.com/jwilleke/ngdpbase/pull/1598), [#1599](https://github.com/jwilleke/ngdpbase/pull/1599)) |
| One definition of a password change (`setPassword`): hash, end other sessions, record when; the offline reset script uses it | [#1592](https://github.com/jwilleke/ngdpbase/issues/1592) | Built ([#1596](https://github.com/jwilleke/ngdpbase/pull/1596)) |
| Authorization server: the [oidc-auth-server](https://github.com/jwilleke/oidc-auth-server) package | — | Built in its own repo and published to npmjs: code flow with PKCE, UserInfo, RFC 8628, refresh rotation with reuse detection, hashed token storage, an issuer under a path with cookies scoped to it, the issuer's host pinned against a forged Host header, the sign-in (`acr`, `amr`, `authTime`) passed to the host's account lookup. ngdpbase pins 0.4.0 |
| OpenID Connect provider at `<base-url>/oidc` (`OidcManager`): store, generated keys, the sign-in bridge and consent page, audit, a password change ends app access, ngdpbase's API accepts its tokens as a delegation, device approval with step-up, Profile → Apps and devices with Revoke | [#1578](https://github.com/jwilleke/ngdpbase/issues/1578) ([#1526](https://github.com/jwilleke/ngdpbase/issues/1526), [#1529](https://github.com/jwilleke/ngdpbase/issues/1529)) | Built, off by default ([#1584](https://github.com/jwilleke/ngdpbase/pull/1584), [#1589](https://github.com/jwilleke/ngdpbase/pull/1589), [#1595](https://github.com/jwilleke/ngdpbase/pull/1595), [#1596](https://github.com/jwilleke/ngdpbase/pull/1596), [#1597](https://github.com/jwilleke/ngdpbase/pull/1597), [#1600](https://github.com/jwilleke/ngdpbase/pull/1600), [#1602](https://github.com/jwilleke/ngdpbase/pull/1602)) |
| Two-step sign-in: the password, then any enrolled second factor; the single-use pending sign-in; the email link as the first second factor, approved from any device; enrolment verified by a link | [#1523](https://github.com/jwilleke/ngdpbase/issues/1523) | Built (#1606; operator chose the email link first, 2026-10-04) |
| Known devices | [#1523](https://github.com/jwilleke/ngdpbase/issues/1523) | Not started; needs the second-factor flow |

Providers in the code (`src/providers/`):

- __Password__ (`PasswordAuthProvider`), always registered
- __Passkey__ (`PasskeyAuthProvider`), [#448](https://github.com/jwilleke/ngdpbase/issues/448); registered when the base-url is explicit and https (or localhost)
- __Magic link__ (`MagicLinkAuthProvider`), [#396](https://github.com/jwilleke/ngdpbase/issues/396); passwordless registration [#1026](https://github.com/jwilleke/ngdpbase/issues/1026)
- __Google OIDC__ (`GoogleOIDCProvider`), [#447](https://github.com/jwilleke/ngdpbase/issues/447)
- __Cloudflare Access JWT__ (`CloudflareAccessAuthProvider`), [#649](https://github.com/jwilleke/ngdpbase/issues/649)
- __Authentik bearer JWT__ (`AuthentikBearerAuthProvider`), for agent ingest, [#818](https://github.com/jwilleke/ngdpbase/issues/818)
- __Agent tokens__ (`AgentTokenAuthProvider`), user-delegated scoped bearer credentials, [#946](https://github.com/jwilleke/ngdpbase/issues/946)
- __OIDC access tokens__ (`OidcBearerAuthProvider`), tokens from this instance's own `/oidc` on its API, [#1576](https://github.com/jwilleke/ngdpbase/issues/1576)

The bearer middleware tries every provider that declares `acceptsBearer`, in registration order.

Every account is made through `UserManager.createUser`, whichever provider signs the person up ([#1538](https://github.com/jwilleke/ngdpbase/issues/1538) removed the one path around it), and is given `ngdpbase.user.account-roles` there ([#1539](https://github.com/jwilleke/ngdpbase/issues/1539)).

### Not yet built, with an issue

Authentication work that has an issue but no code yet, as of 2026-10-04. Status of each is on its issue.

- __Second factors and two-step sign-in__
  - Password then a second factor, with the single-use pending handle; known devices skip the second step ([#1523](https://github.com/jwilleke/ngdpbase/issues/1523))
  - TOTP, an authenticator app's code ([#421](https://github.com/jwilleke/ngdpbase/issues/421))
  - The email link as an additional factor, through the approval page ([#1527](https://github.com/jwilleke/ngdpbase/issues/1527))
  - Link-based approval of a waiting sign-in from any device ([#1532](https://github.com/jwilleke/ngdpbase/issues/1532))
  - Web Push approval to an enrolled device ([#1550](https://github.com/jwilleke/ngdpbase/issues/1550))
  - Twilio Verify codes ([#1528](https://github.com/jwilleke/ngdpbase/issues/1528))
- __Message transports and preferences__
  - SMS / RCS transports epic ([#1549](https://github.com/jwilleke/ngdpbase/issues/1549)): Twilio Messaging ([#1547](https://github.com/jwilleke/ngdpbase/issues/1547)), an Android gateway ([#1548](https://github.com/jwilleke/ngdpbase/issues/1548))
  - Communication channels as a profile setting, with consent ([#1533](https://github.com/jwilleke/ngdpbase/issues/1533))
- __Recovery__: account recovery for a lost password, passkey, second factor, known device or private-store keys ([#1545](https://github.com/jwilleke/ngdpbase/issues/1545)); the recovery words exist ([#1451](https://github.com/jwilleke/ngdpbase/issues/1451))
- __Private stores and sign-in__: strong sign-ins unlock private stores, with PRF passkeys and an opt-in server-held key for AAL2 ([#1594](https://github.com/jwilleke/ngdpbase/issues/1594))
- __External identity providers__: sign in with any OIDC provider the admin configures, with Google, Apple and Microsoft as presets ([#1743](https://github.com/jwilleke/ngdpbase/issues/1743)); decisions in [External identity providers](#external-identity-providers-decided-2026-10-10)
- __OpenID Connect__: an opt-in `groups` scope from `/oidc`, and one group-to-role mapping for incoming providers ([#1588](https://github.com/jwilleke/ngdpbase/issues/1588))
- __OpenID Connect, follow-ups__: an app's request for a fresh sign-in goes to the step-up confirm page instead of an error ([#1605](https://github.com/jwilleke/ngdpbase/issues/1605)); permission scopes shown by their description on the consent page ([#1604](https://github.com/jwilleke/ngdpbase/issues/1604))
- __Consent__: consent for everything gathered, at three levels — `terms` (accepted per version at sign-up: the account, the session, sign-in security records), `explicit` (opt-in per purpose, withdrawable: known devices, communication channels), `per-use` (each app or share) — recorded like FHIR `Consent` / ISO/IEC TS 27560 ([#1603](https://github.com/jwilleke/ngdpbase/issues/1603)). Known devices wait for it
- __Sessions__: the posture note when the idle timeout is at or above the session `max-age` ([#1546](https://github.com/jwilleke/ngdpbase/issues/1546))

Not filed yet, noted here so it is not lost:

- People cannot see or end their own signed-in browsers ("sign out everywhere else"); only administrators can, in the Session Manager.

### Done, for the record

Closed work that shapes what comes next. Each issue is the record of what was decided.

- __The provider seam__ — a public `registerProvider()` so add-ons can contribute a provider, flows named in the interface, `viaToken` declared in `AuthResult`: [#1045](https://github.com/jwilleke/ngdpbase/issues/1045), [#1048](https://github.com/jwilleke/ngdpbase/issues/1048), [#1049](https://github.com/jwilleke/ngdpbase/issues/1049), [#1050](https://github.com/jwilleke/ngdpbase/issues/1050)
- __Sign-in hardening__ — rate limit and lockout [#1044](https://github.com/jwilleke/ngdpbase/issues/1044); Secure cookie and session regeneration [#1043](https://github.com/jwilleke/ngdpbase/issues/1043); open redirect [#1041](https://github.com/jwilleke/ngdpbase/issues/1041); HTTPS cookie and trust-proxy [#1046](https://github.com/jwilleke/ngdpbase/issues/1046), [#1160](https://github.com/jwilleke/ngdpbase/issues/1160); session secret refuses to boot on the shipped literal [#1194](https://github.com/jwilleke/ngdpbase/issues/1194); username leak on `/register` [#1086](https://github.com/jwilleke/ngdpbase/issues/1086); default credentials no longer advertised [#1033](https://github.com/jwilleke/ngdpbase/issues/1033)
- __Magic link__ — consumed by a POST confirm, not a GET that mail scanners prefetch [#1019](https://github.com/jwilleke/ngdpbase/issues/1019); single-use consume [#1021](https://github.com/jwilleke/ngdpbase/issues/1021); IP throttle [#1020](https://github.com/jwilleke/ngdpbase/issues/1020); device binding and redemption IP/User-Agent [#1022](https://github.com/jwilleke/ngdpbase/issues/1022)
- __Sessions__ — admin view and revoke of sessions [#776](https://github.com/jwilleke/ngdpbase/issues/776), [#787](https://github.com/jwilleke/ngdpbase/issues/787); other sessions end when the password changes [#1482](https://github.com/jwilleke/ngdpbase/issues/1482)
- __Private-store keys follow sign-in__ — the key is unlocked into the session at password login and dropped at logout [#1391](https://github.com/jwilleke/ngdpbase/issues/1391), [#1392](https://github.com/jwilleke/ngdpbase/issues/1392); a password change re-wraps it [#1393](https://github.com/jwilleke/ngdpbase/issues/1393)
- __BIP39 recovery words__ — reset the password and unlock private stores with the 12 words: epic [#1451](https://github.com/jwilleke/ngdpbase/issues/1451), [#1452](https://github.com/jwilleke/ngdpbase/issues/1452), [#1453](https://github.com/jwilleke/ngdpbase/issues/1453)
- __Delegated credentials are ceilings__ — an agent token's scopes and a share link's grant bound every decision, and no call shape bypasses them: [#1164](https://github.com/jwilleke/ngdpbase/issues/1164), [#1173](https://github.com/jwilleke/ngdpbase/issues/1173), [#1222](https://github.com/jwilleke/ngdpbase/issues/1222); token mint is a governed, audited capability [#1178](https://github.com/jwilleke/ngdpbase/issues/1178), [#1111](https://github.com/jwilleke/ngdpbase/issues/1111)

---

## What is planned

All open authentication work sits under one epic, [#1522](https://github.com/jwilleke/ngdpbase/issues/1522) — multi-factor sign-in, step-up re-authentication and RFC 8628 device authorization. It is built in ngdpbase first and then ported to YourPHR, whose [authorization-framework.md](https://github.com/jwilleke/yourphr/blob/main/docs/planning/authorization-framework.md) is the source of truth for the downstream needs.

__Target factor model__ (from the epic): a passkey alone, __or__ a password plus __any one__ enrolled second factor. Every factor is a registered `AuthProvider`; what a sign-in must reach is each role's `required-aal`, not a count per provider.

### Build order

The blocked-by relations on GitHub give this order. Nothing in the first step depends on anything else.

- __First — the two foundations__
  - [#1523](https://github.com/jwilleke/ngdpbase/issues/1523) Auth factor configuration: `ngdpbase.auth.factors` provider entries (`authproviderid`, `primary`, `amr` / `aal` / `acr`, `enabled`) and a per-role `required-aal`. Its body states the design, its comments the decisions
  - [#1524](https://github.com/jwilleke/ngdpbase/issues/1524) Credentials store: more than one credential per account, behind a provider owned by AuthManager. Built (2026-10-02); passwords are not migrated into it
- __Then — the factors__, each blocked by both foundations
  - [#448](https://github.com/jwilleke/ngdpbase/issues/448) Passkey / WebAuthn (P1). A passkey alone signs a person in from day one, as NIST specifies (a multi-factor cryptographic authenticator suffices for AAL2; synced passkeys meet AAL2; device-bound keys can reach AAL3). Passkeys are tied to the host of `ngdpbase.application.base-url`, never the request, and stay off until that key is set explicitly — the magic link's rule ([#642](https://github.com/jwilleke/ngdpbase/issues/642)); the admin page names the host, and changing it while passkeys are enrolled warns. __One hostname per instance:__ a passkey works only on the `base-url` host, so a site that answers on more than one hostname should redirect the others to it; otherwise sign-in with a passkey fails for anyone arriving by another name (magic links are unaffected, since they always point at `base-url`). Example, checked 2026-10-03: geohazardwatch has `base-url` `https://geohazardwatch.com` but also answers, without redirecting, on `geohazardwatch.example.com` (the host in its cluster ingress)
  - [#421](https://github.com/jwilleke/ngdpbase/issues/421) TOTP (P2)
  - [#1527](https://github.com/jwilleke/ngdpbase/issues/1527) The magic link (`email-link`) as an additional factor, delivering into the #1532 approval page — link only
  - [#1528](https://github.com/jwilleke/ngdpbase/issues/1528) SMS as a second factor, off by default, operator-configured transport
  - [#1550](https://github.com/jwilleke/ngdpbase/issues/1550) Web Push (P2): pushes the approval message to a device the person enabled notifications on; free, no phone number, no vendor account (VAPID). `amr: ["push"]` (RFC 8176 has no push value), AAL1 alone, AAL2 with a password
  - [#1532](https://github.com/jwilleke/ngdpbase/issues/1532) Link-based second factor that approves the waiting sign-in from any device (blocked by #1523)
- __Then — step-up__: [#1525](https://github.com/jwilleke/ngdpbase/issues/1525) a fresh factor for sensitive actions (blocked by #1523). One gate inside the permission check, configured as a list of permissions (`ngdpbase.auth.step-up`, default 5 minutes, at least the role's `required-aal`, never a known device or delegated credential). `profile-manage` covers any profile change (password, email, credentials, vault download); a new `config-manage` permission covers any configuration change; a separate `secret-reveal` permission covers unmasking a secret (operator, 2026-10-02). Downloading a backup rides on `config-manage`, approving a device on `profile-manage`. The list: `profile-manage`, `config-manage`, `secret-reveal`, `token-mint`. Agent tokens (stored only as one-way hashes, SHA-256), encrypted vault link keys and the recovery words can never be revealed — they are shown once
- __Then — device authorization__: [#1526](https://github.com/jwilleke/ngdpbase/issues/1526) RFC 8628 for devices, AI/MCP clients and CLIs; approval uses step-up (blocked by #1525). A device grant lasts until revoked (operator, 2026-10-02 — not YourPHR's 30 days); the client is the phone's health app or a home bridge, not the sensor; rotating keys via refresh tokens where the client supports them, a long-lived token accepted where it cannot; add-only scope, paused after 90 days without an upload, revocable from the profile, audited. __Scope names come from the host__ (operator, 2026-10-02): the authorization server enforces any scope generically — a ceiling, add-only, shown in plain words on the approval page — and each host registers its own names and labels. YourPHR uses [SMART on FHIR v2](https://hl7.org/fhir/smart-app-launch/scopes-and-launch-context.html) scopes as they are, so a wearable bridge gets `patient/Observation.c` (create only: it cannot read, change or delete); the package offers SMART v2 as an optional preset. ngdpbase keeps its agent-token scopes (permission names)
- __Independent of the order__
  - [#1529](https://github.com/jwilleke/ngdpbase/issues/1529) OIDC UserInfo endpoint, "who is this caller" in the standard shape. Blocks [yourphr#804](https://github.com/jwilleke/yourphr/issues/804)
  - [#1533](https://github.com/jwilleke/ngdpbase/issues/1533) Communication channels as a user profile setting, with consent, for sign-in links and notices. Requirements: [channel-preferences-requirements.md](channel-preferences-requirements.md)
  - [#1546](https://github.com/jwilleke/ngdpbase/issues/1546) Session idle timeout
  - [#1549](https://github.com/jwilleke/ngdpbase/issues/1549) __[EPIC] SMS / RCS transports__ for sign-in messages and notices: [#1547](https://github.com/jwilleke/ngdpbase/issues/1547) Twilio Messaging (own number, RCS-capable, US registration) and [#1548](https://github.com/jwilleke/ngdpbase/issues/1548) Android gateway (hobby sites), both help wanted. Twilio Verify ([#1528](https://github.com/jwilleke/ngdpbase/issues/1528)) is an __auth provider, not an SMS transport__ — it delivers and checks its own code — so it sits outside it
- __The authorization server__ for #1526 and #1529 is [node-oidc-provider](https://github.com/panva/node-oidc-provider), embedded through the [oidc-auth-server](https://github.com/jwilleke/oidc-auth-server) package (its own repo, so YourPHR and other apps use the same server) (operator, 2026-10-02): MIT, OpenID Certified; RFC 8628, UserInfo, refresh rotation, PKCE, dynamic registration and CIMD for MCP clients. Every sign-in and approval inside it is ours (`AuthManager`, factors, step-up, the approval page); no new service. activescott/auth's #83 hardening list is the review checklist. __How it is embedded__ (operator, 2026-10-03, option B; epic [#1578](https://github.com/jwilleke/ngdpbase/issues/1578)): an optional, config-gated core `OidcManager` mounted at `<base-url>/oidc`, so each instance that enables it is an OpenID Connect provider whose sign-in, factors, audit and storage are ngdpbase's. With `oidc-auth-server.enabled` false the package is never loaded. Not an add-on. The standalone server at oidc.example.com is the package's own epic (oidc-auth-server#31)
  - __Mounted at `<host>/oidc`__ (operator, 2026-10-03), by a config-gated core `OidcManager` — not an addon, so the security core keeps src/ invariants ([#1578](https://github.com/jwilleke/ngdpbase/issues/1578)): inside the ngdpbase process, no separate service or image, and off unless `oidc-auth-server.enabled` is set. The issuer is `ngdpbase.application.base-url` + `/oidc`, the configured host and never the request's, so it stays off until that key is set explicitly — the magic link and passkey rule ([#642](https://github.com/jwilleke/ngdpbase/issues/642)). Each instance is its own issuer, with discovery at `<base-url>/oidc/.well-known/openid-configuration`. The standalone server at `oidc.example.com` is a separate track, outside ngdpbase ([oidc-auth-server#31](https://github.com/jwilleke/oidc-auth-server/issues/31))
  - __What ngdpbase supplies__ to the package: sign-in via its `interactionUrl` (`AuthManager`, the factors, the computed `acr`, step-up when approving a device), account claims via `findAccount` (`UserManager`), audit via `recordAuditEvent` into `AuditManager`, and storage through an adapter behind a manager of its own (one door per resource). Behind a TLS-terminating proxy it sets `oidc-auth-server.trust-proxy`
  - __`oidc-auth-server` is a reserved configuration namespace__ here (operator, 2026-10-03), for this package and anything doing the same job. Its `oidc-auth-server.*` keys sit in ngdpbase's merged configuration as they are, with the package's `config/app-default-config.json` as their defaults, the way an addon's defaults merge. Its secret keys (`oidc-auth-server.jwks`, `oidc-auth-server.cookie-keys`) are environment-only and belong in `ngdpbase.config.sensitive-values` (as `secret`) and `ngdpbase.config.env-keys` like ngdpbase's own
  - __Before integrating__: three of the package's audit event names collide with this registry's (`token-revoke`, `authorization-allow`, `authorization-deny` mean other things here) and are being renamed ([oidc-auth-server#33](https://github.com/jwilleke/oidc-auth-server/issues/33)); a path-mounted issuer is getting its own tests ([oidc-auth-server#32](https://github.com/jwilleke/oidc-auth-server/issues/32))
- __A separate epic__: [#1545](https://github.com/jwilleke/ngdpbase/issues/1545) Account recovery

### The configuration shape (decided)

Decided on [#1523](https://github.com/jwilleke/ngdpbase/issues/1523) (operator, 2026-09-30 to 2026-10-02); its body states the design, its comments the record of each decision.

`ngdpbase.auth.factors` (renamed from `required-factors`) lists the methods __offered__; what is __required__ lives on each role (`required-aal`). Decided 2026-10-02:

```json
"ngdpbase.auth.factors": [
  { "authproviderid": "passkey",      "primary": true,  "amr": ["swk", "user"], "aal": 2, "acr": "phr",  "enabled": true },
  { "authproviderid": "security-key", "primary": true,  "amr": ["hwk", "pin"],  "aal": 3, "acr": "phrh", "enabled": true },
  { "authproviderid": "google",       "primary": true,  "amr": ["trust"],                                     "enabled": true },
  { "authproviderid": "password",     "primary": true,  "amr": ["pwd"],         "aal": 1,                "enabled": true },
  { "authproviderid": "totp",         "primary": false, "amr": ["otp"],         "aal": 1,                "enabled": true },
  { "authproviderid": "email-link",   "primary": false, "amr": ["email"],       "aal": 1,                "enabled": true },
  { "authproviderid": "twilio-verify","primary": false, "amr": ["sms"],         "aal": 1,                "enabled": true },
  { "authproviderid": "web-push",     "primary": false, "amr": ["push"],        "aal": 1,                "enabled": true },
  { "authproviderid": "known-device", "primary": false, "amr": [],              "aal": 0, "carry-forward": "24h", "remember": "30d", "enabled": true }
]
```

- `authproviderid` — the registered provider; one provider may give several `amr` values, several providers the same one
- `primary: true` — the provider can start a sign-in; exactly one primary starts each sign-in. Every enabled provider can also be an additional factor except the one that started
- `amr`, `aal`, `acr` — what the provider gives, as declared in its __code__; config may __lower__ them (be stricter), never raise them. An overstated value is lowered to the truth with a warning (log, admin dashboard, posture report). Type (know / have / are) and device-boundness (`hwk` / `swk`) are derived from `amr`
- `"amr": ["trust"]` — planned as the switch to take an identity provider's reported `amr` / `acr`; superseded by the provider entry's `trust-mfa` ([#1633](https://github.com/jwilleke/ngdpbase/issues/1633)), because the shipped factors list already carried `"trust"` and honouring it would have trusted those providers on every install. `"trust"` is now ignored, no longer shipped, and warned about at start when a site's config still carries it (Q10 on [#1523](https://github.com/jwilleke/ngdpbase/issues/1523)). The rule is in the [authentication developer guide](../guides/authentication-developer-guide.md#standing-rules)
- `enabled` — off is never offered; a provider that is not fully available (SMS without a transport) counts as off
- No `factors` count: requirements are per role. Second factors are offered by `preference` (lower first, operator 2026-10-11), after those that reach the person's required level with the first step (operator 2026-10-31, Q2 on [#1523](https://github.com/jwilleke/ngdpbase/issues/1523)); this replaced "strongest first"
- A second factor delivered by message carries __one link, no code__ (operator, 2026-10-02, replacing "link plus code"): it opens the approval page ([#1532](https://github.com/jwilleke/ngdpbase/issues/1532)), whose button press approves the waiting sign-in. The __email link and the magic link are one provider__: starting a sign-in or confirming one is just the role it plays. Its id stays `magic-link`, and `email-link` is read as it (operator 2026-10-31, Q3 on [#1523](https://github.com/jwilleke/ngdpbase/issues/1523)), since accounts' `allowedAuthMethods` and sites' configs already store `magic-link`
- Which channel the message goes by — email, SMS or another — is the __person's preference__ in their profile ([#1533](https://github.com/jwilleke/ngdpbase/issues/1533)), not a fixed provider; SMS needs an operator-configured transport ([#1549](https://github.com/jwilleke/ngdpbase/issues/1549))
- The BIP39 recovery words are __not__ a factor and have no entry: they are only for account recovery after a lost password or lost keys (operator, 2026-10-02; [#1545](https://github.com/jwilleke/ngdpbase/issues/1545))

__Factor types__ (operator, 2026-10-02). Every factor is classified by its NIST SP 800-63 type: __know__ (knowledge), __have__ (possession) or __are__ (inherence). Exactly one primary starts the sign-in; MFA means the factors satisfied cover __two or more distinct types__, not merely two providers. Each provider declares the types it gives; an OIDC identity provider reports what it did through RFC 8176 `amr` values.

| NIST SP 800-63B authenticator | Example | Type(s) |
| --- | --- | --- |
| Password | password, passphrase | know |
| Look-up secret | backup codes | have |
| Out-of-band device | link or code to a phone | have (email is not accepted as out-of-band) |
| Single-factor OTP | TOTP app | have |
| Multi-factor OTP | OTP device unlocked by PIN or biometric | have + know or are |
| Single-factor cryptographic | security key without PIN | have |
| Multi-factor cryptographic | passkey with user verification; key with PIN | have + know or are — MFA on its own |

__How a factor is described__ (operator, 2026-10-02): each factor declares its RFC 8176 `amr` value(s) and whether it is phishing-resistant; its type and whether it is device-bound (`hwk` vs `swk`) are derived from `amr`. An email link uses the unregistered `"email"` ([Email Magic Link](https://jminim4.example.com:3000/view/Email%20Magic%20Link)); an SMS link the registered `sms`. A sign-in carries the combined `amr` array and one computed `acr`.

__`acr` follows NIST strictly__ (operator, 2026-10-02). A sign-in's `acr` is computed by SP 800-63B, strongest first — `phrh`, `phr`, AAL2, AAL1 — and is what we __claim__ (session, audit, UserInfo); it never overstates. Email is never phishing-resistant and never lifts a sign-in above AAL1 (§5.1.3.1 bars email as out-of-band): password plus an email link is AAL1, and reaches AAL2 only when the other factors do so without it. Our MFA rule — two or more distinct types — is what we __require__, and is separate: password plus an email link satisfies it. Only WebAuthn and smart cards (PIV) are phishing-resistant. Sign-in factors never change IAL, which is identity proofing at enrolment.

__`acr` follows NIST strictly__ (operator, 2026-10-02). A sign-in's `acr` is computed by SP 800-63B, strongest first — `phrh`, `phr`, AAL2, AAL1 — and is what we __claim__ (session, audit, UserInfo); it never overstates. Email is never phishing-resistant and never lifts a sign-in above AAL1 (§5.1.3.1 bars email as out-of-band): password plus an email link is AAL1. Our MFA rule — two or more distinct types — is what we __require__, and is separate: password plus an email link satisfies it. Only WebAuthn and smart cards (PIV) are phishing-resistant. Sign-in factors never change IAL, which is identity proofing at enrolment.

__The required level is per role__ (operator, 2026-10-02). Each role declares the assurance level its holders must reach — AAL1, AAL2, AAL3, with phishing resistance as an extra — and a person must meet the __highest__ among their roles. The sign-in's computed `acr` is compared with it; short of it, the next factor is asked for. "Admins need a second factor" becomes the `admin` role's level. Shipped defaults (approved for the catalogue): `admin` and `user-admin` AAL2; `editor`, `contributor`, `reader`, `vault-owner`, `demo-admin` AAL1; `anonymous` none. There is __no "MFA" step__ (operator, 2026-10-02): the levels are NIST's only, so password plus an email link (AAL1) never meets a role at AAL2. Still open: how a known device meets a role above AAL1.

__When a role's level cannot be reached__ (operator, 2026-10-08: "whenever there is no way to be aal2 then aal1 must be set"; an account allowed a passkey but without one is nagged on every page until it adds one). The rule and its cases are standing practice now: [authentication-developer-guide.md](../guides/authentication-developer-guide.md#when-a-roles-level-cannot-be-reached) ([#1690](https://github.com/jwilleke/ngdpbase/issues/1690)).

__Known devices and misclassification__ (operator, 2026-10-02):

- A known device is `{ "authproviderid": "known-device", "amr": [], "aal": 0, "carry-forward": "24h", "remember": "30d", "enabled": true }`. On re-entry of the primary factor it carries the level the device last reached for at most 24 hours (NIST allows an AAL2 re-authentication with one factor plus the session secret within that window); after that it only skips the prompt, and the sign-in reports what was entered
- Over-limit security settings are __lowered with a warning__ (log, admin dashboard, posture report), not refused. Config may lower a provider's `amr` / `aal` / `acr`, never raise it; the truth is in the provider's code. Refusing to start is only for a required level no available factor can reach
- Known devices are rows in the credentials store ([#1524](https://github.com/jwilleke/ngdpbase/issues/1524)), kind `device`, storing the `amr` of the sign-in that created them — never a level, which is recomputed at use. The person sees and removes them; a password change or sign-out-everywhere clears them
- Tamper protection: each row is signed with a key from the environment and references the audit record of the sign-in that created it, anchored by the hash-chained audit log. A row that fails either check is treated as unknown and recorded as a security event. Config changes are already audited (security-posture D19)

__Link approval__ (operator, 2026-10-02; [#1532](https://github.com/jwilleke/ngdpbase/issues/1532)): on every channel the message says a sign-in request for the __site__ (`ngdpbase.application-name`) was sent at a __date and time__ (the person's own time zone), from which browser and device and roughly where, and asks them to __approve or deny__ — for example:

> A sign-in request for __{site name}__ was sent at __2 Oct 2026, 14:02 EDT__ from Chrome on Windows, near Columbus OH.
> Was this you? Open to __approve or deny__: {link}

One link opens a page on the server with a green __Approve__ and a red __Deny__ button (operator, 2026-10-02) — the same on every channel. Opening the page changes nothing; the press is the reply. Audited as one trail: the request, each open (device, IP, browser, scanner or not), the press, and every timeout or failure — expiry unanswered, a message that could not be sent, a delivery reported failed, an abandoned pending sign-in, throttling. No number matching — it only guards unsolicited approvals, and an email link never satisfies an AAL2 role. One pending request at a time, short-lived, repeats throttled; several "wasn't me" answers or a burst of requests alert the person.

One link opens the approval page; __the button press (POST) is the approval__ — opening a link changes nothing, because scanners and chat previews open links on their own. The server records the device, known-device cookie, IP and browser of both the open and the press. __An approval from an unknown device is always flagged__ (audit, sign-in record, a notice to the person): accepted for a role at AAL1; for a role at AAL2 it does not count toward AAL2 and step-up asks for another factor. __Every step is audited__ — request, each open, the press, the unknown-device flag, step-up and its outcome, expiry, throttling — tied to the one pending sign-in, so the approval reads as one trail.

__Prompting and the admin default__ (operator, 2026-10-02):

- __Admins require a second factor by default.__ A role may raise the factor count, and the shipped default does so for `admin`
- __A known device is not a factor__ — it is a prompt-skipping policy. A remembered browser skips the second-factor prompt; a new or forgotten device prompts. The sign-in reports only the factors actually used (`amr: ["pwd"]`, AAL1) with a known-device flag, and a policy needing AAL2 or phishing resistance (step-up, a regulated posture) still prompts. The remembered period is configuration (NIST expects AAL2 re-authentication at least every 24 hours). A device holding a bound key is a real factor: a passkey today, Device Bound Session Credentials later
- __A factor is disabled until it is truly available__ — its provider registered and fully configured (SMS with its transport, for example); listed but unavailable is never offered. __The server refuses to start__ when the required policy cannot be met: an unknown provider, or a requirement such as the admin second factor that no available factor can satisfy ([#1194](https://github.com/jwilleke/ngdpbase/issues/1194) is the precedent)
- __The sign-in result says how__ (part of [#1523](https://github.com/jwilleke/ngdpbase/issues/1523)). `AuthResult` carries the provider, the factors satisfied each with its time, and the known-device flag; they go into the session for step-up, the admin default and the audit record
- __No constant prompting.__ A second factor is asked for only on a new or forgotten device, and step-up only for rare sensitive actions ([#1525](https://github.com/jwilleke/ngdpbase/issues/1525)). A passkey is the sign-in and adds no prompt
- __An account is only as strong as its weakest way in.__ A passkey protects only the passkey path; while the password alone can still sign the account in, a stolen password still works. The admin default closes that for admins, and passkeys are encouraged so their honest record is `["swk", "user"]` at `phr`

Account recovery — a lost password, passkey, second factor, known device or private-store keys — is its own epic, [#1545](https://github.com/jwilleke/ngdpbase/issues/1545).

### External identity providers (decided 2026-10-10)

Signing in through an outside OpenID Connect provider ("external identity provider"). Operator decisions, 2026-10-10; the work is [#1743](https://github.com/jwilleke/ngdpbase/issues/1743).

__What it is for.__ Signing in. It gives people another way into an account here, and is not organisation sign-in. Not in scope: GitHub (OAuth 2 only, not OpenID Connect), organisation or workforce sign-in (multi-tenant Microsoft Entra, Google Workspace groups), and SAML.

__One generic provider.__ The admin configures any OpenID Connect issuer, found by discovery (`/.well-known/openid-configuration`). Presets fill in the issuer and each provider's quirks:

| Preset | Notes |
| --- | --- |
| Google | Today's `GoogleOIDCProvider` moves onto the generic provider; its `ngdpbase.auth.google-oidc.*` keys keep working. The ID token carries no groups. |
| Apple | The client secret is a JWT the server signs with an Apple key and renews within six months. The callback arrives as a POST (`form_post`), so its state cookie and CSRF handling differ. The name is sent only on the first sign-in, and the email may be a private-relay address. No groups. |
| Microsoft | Personal Microsoft accounts only, through the `consumers` endpoint, whose issuer is fixed. No organisation tenants. No groups. |

Any other OpenID Connect issuer works without a preset, for example Yahoo, LinkedIn, PayPal, Login.gov, or a self-hosted authentik. Not OpenID Connect, so not supported: Facebook on the web, X (plain OAuth 2.0 / 1.0a, no ID token; identity comes from its `/2/users/me` API), Amazon, Discord.

__Creating accounts is a setting, per provider and for the whole instance, and the instance always overrides the provider__ (operator, 2026-10-10). `auto-provision` is set for the instance and per provider. Off, an outside sign-in only signs in a person who already has an account here. On, it may create the account, through `UserManager.createUser` like every other sign-up. Decided (operator, 2026-10-10):

- __The instance setting is a ceiling.__ Instance off: no provider creates an account. Instance on: each provider's own setting still decides, so a provider can say no. For example, Google may create accounts while Apple, with its relay addresses, doesn't.
- __The instance default is off.__ A freshly installed site creates no account from an outside sign-in until an admin allows it, for the instance and then per provider. (Today Google sign-in creates accounts: `ngdpbase.auth.google-oidc.auto-provision` is `true`.)

__Connecting an identity to an account:__

- __The identity is the issuer plus the subject__ (`iss` + `sub`), stored against the account. OpenID Connect Core §5.7 makes these two, together, the only claims a client can rely on as a stable identifier for the person. Only an `iss` + `sub` already connected signs a person in by itself.
- __Email is not ignored; it finds and checks, it doesn't unlock__ (operator, 2026-10-10):
  - __Finding the account to connect.__ An outside sign-in whose identity isn't connected yet, but whose verified email matches an account here, is asked to sign in to that account once, with a password or passkey, to connect it. From then on the identity signs them in directly. The email finds the account; the normal sign-in proves it's theirs.
  - __No duplicate accounts.__ Where account creation is on, an outside sign-in whose verified email already belongs to an account gets the same "sign in to connect" step, not a second account.
  - __A warning when they differ.__ Connecting an identity whose email differs from the account's says so, to catch connecting the wrong account.
  - __Kept and refreshed.__ The provider's email is stored on the connection, updated at each sign-in, and shown in Sign-in methods. Notices go to the account's own email.
  - __`login_hint`__ (OIDC Core §3.1.2.1). When the site knows the email, it passes it to the provider to pre-fill its sign-in.
  - __Verified email only__, and only from a provider whose verification can be trusted: Google and Apple yes; personal Microsoft accounts need care.
  - __Why email never signs anyone in on its own:__ whoever controls the address at the provider would get the account. That can happen with an unverified address, one the provider recycles (Yahoo reuses abandoned addresses), or a company domain that expired and was re-registered.
- __Where accounts are not created, the person connects first.__ A registered person, already signed in, chooses Profile → Connect (provider) and signs in there. Connecting is an `account-security` change, so it asks for a fresh sign-in (step-up, #1525). An admin can also connect an identity on a person's behalf.
- __An outside identity that isn't connected is refused__ with a neutral message that doesn't reveal whether an account exists.
- __A person can disconnect__ a provider, but not their last way to sign in.
- __Each change is audited and told to the person__ (identity connected, disconnected, a refused external sign-in), through the account notices of #1699.

__External providers give no roles__ (operator, 2026-10-10). An outside sign-in says who the person is, never what they may do here. Roles are given only here, by an admin. A provider's groups or roles claims are ignored.

__The one exception is a single "instance provider"__ (operator, 2026-10-10). One provider per instance may be designated as the instance's own identity provider, for example the organisation's self-hosted authentik. Only that provider's groups can give roles, through a mapping an admin writes in configuration:

```json
"groups": { "claim": "groups", "map": { "club-board": ["board"] } }
```

- Groups are read only from the verified ID token. A group that isn't mapped grants nothing.
- A mapped role is still subject to its `required-aal`.
- The site remembers which roles came from the instance provider, kept apart from roles an admin gave by hand. A role is removed when its group no longer comes with the person's sign-in; a hand-given role is never touched.
- This narrows #1588's receiving side from "every incoming provider" to the instance provider alone.

__Not login providers, so outside this design for now__ (operator, 2026-10-10). Both stay as they are:

- `AuthentikBearerAuthProvider` checks an authentik access token on an API request, from an agent or script using the `client_credentials` grant. No person signs in through it. On only where configured (`ngdpbase.auth.authentik-bearer.enabled`, default off).
- `CloudflareAccessAuthProvider` trusts the signed header Cloudflare Access adds in front of a site. Off by default (`ngdpbase.auth.cloudflare-access.enabled`).

Each still finds a person by email, may create an account, and maps groups to roles with its own `group-map`. The rules above (`iss` + `sub`, no roles from outside, one instance provider) apply to login providers. If either of these ever becomes a way for people to sign in, it comes under them first.

__Sign-in level.__ An external sign-in is AAL1. It counts as more (to whatever level the provider reports, up to AAL3) only when the admin trusts that provider's own second factor (its entry's `trust-mfa`, #1633), which is off by default. It carries no key material, so it cannot unlock an encrypted private store, the same as a magic link (#1594, #1701).

__Security.__ Keep `GoogleOIDCProvider`'s protections:

- single-use state bound to an HTTP-only cookie (#1630), PKCE S256 and a nonce;
- checks on the ID token's signature, issuer, audience and expiry;
- refused attempts throttled like password failures;
- client secrets and the Apple key only as environment variables;
- no access or refresh tokens stored, since nothing needs them.

__Sign-out__ ends the session here. ngdpbase sessions are server-side, so signing out ends them at once. That's the defect YourPHR has with its stateless tokens ([yourphr#814](https://github.com/jwilleke/yourphr/issues/814)), which its port of this work must not repeat. The outside provider's session is left alone: Google and Apple have no sign-out endpoint.

__Account recovery through a connected identity__ (signing back in with Google after losing a password, which makes the outside account a recovery route) is decided on [#1545](https://github.com/jwilleke/ngdpbase/issues/1545), not here.

__No move-over of existing Google accounts is needed__ (operator, 2026-10-10: there are no Google-created accounts). It would have mattered because today's Google sign-in recognises a person by verified email and never stored Google's issuer + subject. Under the new rule an account it had created, which has no password, couldn't be recognised and its owner would be locked out.

__Later, not in #1743__ (operator, 2026-10-10): an __email-first sign-in page__. The person types their email, and the site shows the methods that apply, or goes straight to their provider. It would use an admin mapping of email domains to configured providers (for example `@example.org` → "Club login"), plus OpenID Connect issuer discovery by WebFinger (OIDC Discovery 1.0 §2, RFC 7033) for domains that support it. Google, Apple and Microsoft don't serve WebFinger for their consumer addresses.

Decided (operator, 2026-10-10):

- __Any number of outside identities per account, from configured providers only__ (operator, 2026-10-10), for example Ann's Google and her Apple, so she can sign in with either. Only a provider the admin has configured and enabled can be connected or used to sign in. A connection to a provider that is later disabled or removed is kept but can't sign in, until the provider is enabled again.
- __Where connections live and how they come together__: the credentials store (#1524) keeps one signed row per way in (the password, each passkey). Each connected identity is one more row: provider, `iss` + `sub`, the provider's email, when connected and last used. An `iss` + `sub` pair is unique across the site. Nothing is merged: the account's own name and email stay as they are, and what a provider says is shown next to its connection, never copied over. The sign-in level is the level of the identity used. Profile → Sign-in methods lists them all, each with Disconnect.
- __Each outside identity belongs to exactly one account.__ Connecting one that's already connected elsewhere is refused. Otherwise "Sign in with Google" couldn't tell whom to sign in.
- __A separate admin page, "Sign-in providers"__: add, edit, enable or disable a provider (issuer, client id, the environment variable holding the secret, auto-provision), with a Test button that checks discovery answers and the settings are complete. Its own piece of work alongside #1743.

__Login-page buttons__ (operator, 2026-10-10): each provider's own icon and button, as its brand rules ask, as long as they fit our constraints. That means a local asset, not a script or image loaded from the provider; within the CSP (#1489); readable in light and dark themes; and accessible (a text label, not an icon alone). A provider whose required button doesn't fit gets a plain button with its name.

---

### AuthManager layout (decided 2026-10-11)

Operator, 2026-10-11: __all auth goes through AuthManager; each provider is the connection to its auth method.__ It covers every check of a secret, not only sign-in: re-checking a password before a change, an API key, a token. The rule is in the [authentication guide](../guides/authentication-developer-guide.md); the paths that break it are [#1758](https://github.com/jwilleke/ngdpbase/issues/1758) and [#1759](https://github.com/jwilleke/ngdpbase/issues/1759).

```text
AuthManager — the one door. Routes call authenticate(method, …); nothing else checks a secret.
├─ Sign-in providers: start a session, write session.signIn
│   ├─ PasswordAuthProvider   owns the check; the hash stays on the user record (UserManager)
│   ├─ PasskeyAuthProvider    credentials store
│   ├─ MagicLinkAuthProvider  credentials store (verified email)
│   └─ OidcAuthProvider       #1743: one class, one registered instance per configured issuer
│                             (google, apple, microsoft presets; authentik by discovery)
├─ Request credentials: no session, a delegated subject for one request
│   ├─ AgentTokenAuthProvider    person-delegated, scoped tokens; also the Dawarich key (#1759)
│   ├─ OidcBearerAuthProvider    tokens our own /oidc issued to apps
│   ├─ AuthentikBearerAuthProvider  not a login provider (parked, 2026-10-10)
│   └─ CloudflareAccessAuthProvider not a login provider (parked, 2026-10-10)
└─ Stores, read through, owned elsewhere: UserManager (account, password hash),
   the credentials store (passkeys, emails, devices, #1743 connected identities iss+sub),
   environment (client secrets, keys)
```

- __Where a method's data lives stays with the manager that stores it__ (the password hash on the user record, UserManager); __the check is the provider's.__ This restates the 2026-09-21 Manager-SOT line that listed "password hashing" under UserManager.
- __No separate API-key provider.__ A key an outside client presents is an agent token: a person delegates it, it is scoped, revocable and audited. The Dawarich shared key (`ngdpbase.dawarichCompat.apiKey`) becomes one (#1759).
- __An outside client never runs as the system user.__ The system principal is the server acting for itself (boot, jobs); a key on a phone or another server with that authority would bypass every check. Something "with no person behind it" gets a person: the one who created the token.
- __#1743's provider is a registered sign-in provider like the others.__ `/auth/oauth/<name>` and its callback call `authManager.authenticate(...)`; a connected identity is one more credentials-store row. Account creation, the email step and the instance provider's roles are decided inside it.
- __AuthManager writes the authentication audit record itself__ (operator, 2026-10-11), inside `authenticate()`: provider, method, success or failure, user and IP, for every provider, every time. Step-up's records (today in `src/security/freshSignIn.ts`) move in too. Routes write none; today WikiRoutes writes them in 11 places, so a new path could forget. AuditManager stays the store. Part of #1758.
- __AuthManager owns step-up__ (operator, 2026-10-11). Step-up is authentication ("prove it's you again, recently"). AuthManager owns the freshness rule (`stepUpNeeded`), re-authentication (`authenticate()` again), stamping the new sign-in record, and every step-up audit record: prompt, success, failure. The logic in `src/security/freshSignIn.ts` and WikiRoutes' `completeReauth` moves into it. The PDP stays the decider: it asks AuthManager "fresh enough?" as one input, like roles. Configuration still says which permissions need step-up (`"step-up": true`, `ngdpbase.auth.step-up.max-age-minutes`). Routes carry HTTP only, and the refusal goes out through `sendApiError`. Part of #1758.
- __One sign-in completion step__ (operator, 2026-10-11). Every way a sign-in completes (a first sign-in, a second factor, a re-authentication) goes through one AuthManager step. It writes `session.signIn`, records the audit, and hands what the sign-in can unlock with to the vault code: password-derived material, a passkey's PRF output, or "reached AAL2" for the server-held copy (#1594). Today the login route unlocks stores itself with the raw password (`unlockStoresWithPassword`), and the recovery-words route separately, so each method needs its own wiring. With one step, #1594's PRF passkeys and #1743's OIDC unlock through the same path. Unlocking is a key release, not authentication: the owner of the vault keys records it, and AuthManager records the sign-in. That owner is #1382's to settle (today `src/utils/privateStoreUnlock.ts`, called from routes).
- __A role's level is capped at what the account can reach, always — no `require` option__ (operator, 2026-10-11). Today's behaviour (#1690) stays for every role: an account that cannot reach a role's `required-aal` yet (no passkey enrolled) keeps the role at AAL1, with the red banner until it enrols. Many installs are a family or a single person with no IT support, and nobody may be locked out by a missing passkey. The accounting add-on raised that this lets a new `treasurer` act at AAL1 until enrolment; declined. #1761 closed as not planned.
- __Step-up has one site-wide window, 15 minutes__ ([#1767](https://github.com/jwilleke/ngdpbase/issues/1767); operator, 2026-10-11). No per-action window: the configuration entry `ngdpbase.auth.step-up.max-age-minutes` (it already exists) applies to every permission marked `"step-up": true`; a site sets its own in `app-custom-config.json`, and the shipped default changes from 5 to 15. 0 keeps its meaning, step-up off; a site wanting "prove it now" sets 1 minute (YourPHR's case, operator 2026-10-11). YourPHR's request for per-action freshness with 0 is declined.
- __One delegated credential, with a renewal option__ ([#1764](https://github.com/jwilleke/ngdpbase/issues/1764); operator, 2026-10-11). It is a list for the end user, so the idea matters more than the mechanism: each row says plainly whether it is fixed, extendable or refreshable, with its expiry or last refresh. Agent tokens and YourPHR's device grants are one kind of person-delegated credential, in one "My tokens and devices" list, revoked and audited the same way. Its renewal option is one of:
  - __empty__ — fixed: it expires on its date;
  - __`extendable`__ — the person can push the end date out, same key ([#1734](https://github.com/jwilleke/ngdpbase/issues/1734));
  - __`refreshable`__ — renewed automatically with a new value; it __is__ the built-in OIDC server's device grant, not a second mechanism (operator, 2026-10-11). For unattended devices: a short-lived access key plus a refresh key; each refresh issues a new access key and a new refresh key (rotation); a refresh key used twice means it was copied, and the credential is cut off with a notice to the person (reuse detection). Created by either of two ways, both kept (operator, 2026-10-11): device-code approval (RFC 8628, the device shows a code the person enters on a signed-in screen, [#1526](https://github.com/jwilleke/ngdpbase/issues/1526)), or a one-time setup code the site shows the person (QR, link or typed) that the device claims — YourPHR's published contract (`POST /api/device/claim`), which a live device app is built on. Paused after 90 days idle. Scope names are the host's own (YourPHR's SMART on FHIR v2 names, yourphr#862), treated as permission names.
- __proxy-access, in core__ ([#1762](https://github.com/jwilleke/ngdpbase/issues/1762); operator, 2026-10-11). A person may act for another person ("Jim acting for Mom"), with scopes the represented person (or an admin for them) delegates. The request carries both: the __actor__ (who is signed in) and the __subject__ (whom they act for). The PDP decides on the delegation's scopes, never beyond what either holds, and every audit row records both. Mostly PDP and context; sign-in completion may let the person choose whom they act for. YourPHR and add-ons inherit it rather than build their own (yourphr#888 is the first case). Design not started.
- __proxy-access and private stores__ (operator, 2026-10-11). An encrypted private store is reachable by a proxy __only__ when the owner grants proxy-access to that person: the grant, made while the owner's store is unlocked, adds a copy of the owner's vault key wrapped under the proxy's own key material (like #1594's passkey copies). The proxy's own sign-in then unlocks it when acting for the owner. Revoking the grant deletes that copy. The server never holds a key that opens it alone, and there is no server-held copy for proxies.
- __proxy-access and step-up__ (operator, 2026-10-11): when a proxy acts for someone, the __proxy's own__ fresh sign-in satisfies step-up; the represented person's sign-in plays no part.
- __proxy-access and tokens or devices__ (operator, 2026-10-11): a proxy may approve a token or device for the represented person, if that person's grant includes "manage devices and tokens". The credential acts for the represented person, limited by the grant, and records the proxy as approver and the represented person as subject.
- __An admin may "view as" a user (impersonation)__ ([#1763](https://github.com/jwilleke/ngdpbase/issues/1763); operator, 2026-10-11). __Shipped off__; a site turns it on in `app-custom-config.json`. It is an admin tool: caregivers and family members who need another person's records use proxy-access (#1762), which the represented person grants. An admin with enough effort can reach the data anyway; off by default keeps it from being the easy path (YourPHR, one database key, no per-person vault). Confirmed: every action during it is audited as the admin acting as that user (the same actor and subject fields as proxy-access), and it carries no key material, so the user's encrypted private store stays locked unless that user granted the admin proxy-access.
- __One deactivation step__ ([#1765](https://github.com/jwilleke/ngdpbase/issues/1765); operator, 2026-10-11). Disable and delete both go through one AuthManager step for "this account can no longer sign in": every session ends, its tokens and devices stop (suspended while disabled, revoked on delete), proxy grants end in both directions, and one audit record names who did it. On disable the vault keys stay untouched. Delete also removes the account's credentials and, subject to survivorship (#1545), leaves its encrypted store unreadable for good.
- __The person's own sign-in history__ ([#1766](https://github.com/jwilleke/ngdpbase/issues/1766); operator, 2026-10-11). A "Recent sign-in activity" page in the profile: each sign-in (when, how, IP and browser), credential changes (passkey, token, device), proxy actions ("Jim acted for you") and impersonation ("an admin viewed as you") — the last two always shown. Failed attempts are shown grouped ("3 failed attempts from 203.0.113.5 on Oct 11"). Kept as long as the audit log (`ngdpbase.audit.retentiondays`), no second setting. Optional notice on a new sign-in or new device (with #1699's recovery notices).
- __Second factors__ ([#1523](https://github.com/jwilleke/ngdpbase/issues/1523); operator, 2026-10-11). A passkey keeps signing a person in alone, at AAL2 (device plus face, fingerprint or PIN, phishing-resistant). After a password, second factors in this order of preference, which the profile suggests and the sign-in page offers first: passkey, email link (#1532), TOTP (#421), Web Push (#1550), SMS (#1549; weakest, last, optional). Both __which__ second factors a site offers and __their order__ are configuration (operator, 2026-10-11): each entry in `ngdpbase.auth.factors` carries its `enabled` flag and a `preference` number (lower first), because a map's entry order is not kept through the configuration merge. The order above is the shipped default. This answers YourPHR's waiting questions on factor order and passkey-alone.
- __Session limits__ ([#1767](https://github.com/jwilleke/ngdpbase/issues/1767); operator, 2026-10-11): an idle timeout of 7 days and an absolute cap of 30 days by default, both site settings; step-up (15 minutes) still guards sensitive actions. Check what today's cookie lifetime does before building.
- __These are configuration, with the decided values as shipped defaults__ (operator, 2026-10-11). A site can change them: the step-up window (15 min), the session idle timeout (7 days) and absolute cap (30 days), the second-factor order and which factors are offered (`ngdpbase.auth.factors`), the new-sign-in notice (on or off), whether "view as" (impersonation) is available, and whether proxy-access is available. Sign-in history retention follows `ngdpbase.audit.retentiondays`, so it needs no key of its own. Each new key is classified in `ngdpbase.config.sensitive-values` when added (configuration guide).
- __Sign-in throttling stays in memory for now__ ([#1767](https://github.com/jwilleke/ngdpbase/issues/1767); operator, 2026-10-11). Fine for one server process, which every install runs today. If an install is ever set to run more than one copy, warn at startup that each copy counts failures separately; move the count to a shared store only then.
- __Account survivorship__ — what happens to an account and its vault when the owner dies or can no longer act (a successor, a dead-man's switch, an executor) — is to be explored under account recovery, [#1545](https://github.com/jwilleke/ngdpbase/issues/1545) (operator, 2026-10-11).
- __Order:__ #1758 and #1759 first, so #1743 builds onto a clean door. #1594 and #1743 then plug into the sign-in completion step.

## What YourPHR needs

From YourPHR's [authorization-framework.md](https://github.com/jwilleke/yourphr/blob/main/docs/planning/authorization-framework.md) (read 2026-10-01). Each belongs on the ngdpbase issue named; none is there yet.

- __A richer provider result__ — decided (2026-10-02), part of [#1523](https://github.com/jwilleke/ngdpbase/issues/1523): provider, factors satisfied and when
- __Passkeys are bound to the host__ ([#448](https://github.com/jwilleke/ngdpbase/issues/448)). The WebAuthn relying-party id is the `base-url` host; changing it orphans every enrolled passkey. Set once, shown to the operator, and always keep a recovery path (a second passkey, or password plus another factor)
- __Factor-policy rules__ ([#1523](https://github.com/jwilleke/ngdpbase/issues/1523)): an admin account requires a second factor once any are enabled; a role can raise the factor count, never lower it; an unknown or unsatisfiable setting refuses the boot
- __Invariants__ — a provider proves identity and never mints a session; a failed factor is a failed sign-in, never a fall-through to another provider ("any one of" is a policy over __enrolled__ factors, not a loop); delegated credentials carry scopes, never roles; a link never grants anything until the signed-in person acts on the page it opens
- __A sign-in record the account holder can see__ — sign-ins, failures, credential changes and device approvals, with an optional "new sign-in" email. Our audit log records events for administrators; no ngdpbase issue covers the person's own view. Retention is undecided
- __Write scopes inside a consent grant__ ([#1526](https://github.com/jwilleke/ngdpbase/issues/1526)) — decided differently (2026-10-02): no 30-day cap; a device grant lasts until revoked, with add-only scope, a 90-day inactivity pause and rotation where the client supports it

### YourPHR's reply to the AuthManager layout (2026-10-11)

Asked directly (session to session); YourPHR v3.17.0 has no AuthManager (its `SessionsManager` signs in, re-authenticates and audits), a stateless HMAC session token, passkeys in a signed credentials store, person-delegated agent tokens and device grants, one instance-wide SQLCipher key, and no OIDC sign-in, TOTP or per-person vault. No hard conflicts. What it asks:

- __The vault hand-off is optional__ — a no-op when no vault is configured; sign-in completion never depends on vault material. And, if YourPHR ever holds per-person vaults for health records, an instance setting that __refuses__ an AAL2-only sign-in for vault-holding accounts rather than escrowing a server-held copy. Belongs to [#1701](https://github.com/jwilleke/ngdpbase/issues/1701)'s open decision.
- __Step-up freshness per action, 0 allowed__ ("prove it now", no window) — device grant create / extend / resume and adding a passkey always prove now. ngdpbase today has one site-wide window (`ngdpbase.auth.step-up.max-age-minutes`). Fits [#1639](https://github.com/jwilleke/ngdpbase/issues/1639) (step-up settings per permission). __Operator decision pending.__
- __Demo sign-in through the one completion step__ (or as a provider), so it is audited like every other sign-in.
- __Device grants__ — a person-delegated credential with a different life cycle (one-time setup code claimed for a 24 h access key and a refresh token, rotation, reuse detection, host-named scopes moving to SMART v2, lasts until revoked, pauses after 90 days idle). Either AgentToken grows claim / refresh / reuse detection, or a `DeviceGrant` request credential sits beside it; approving the grant is RFC 8628 ([#1526](https://github.com/jwilleke/ngdpbase/issues/1526)). __Operator decision pending.__
- __Audit scope__ — does AuthManager's audit cover a credential's life cycle (mint, revoke, claim) as well as its use? In ngdpbase it already does for the credentials store (`auditCredentialChange`); proposed: both, for every credential AuthManager owns.
- __Caregiver / proxy access__ — person-to-person delegation with scopes: the session or context carries an acting principal and a subject ("Jim acting for Mom"), sign-in completion may choose the subject, and every audit row records both. Mostly PDP and context, not AuthManager. ngdpbase has no such concept. __Operator decision pending.__
- __Consent at sign-in completion__ ([#1603](https://github.com/jwilleke/ngdpbase/issues/1603)) — "accept the current terms or privacy notice before continuing", replacing YourPHR's separate legal-consent check. A step in the one completion step.
- __Audit fields__ — every authentication and access row carries the actor, the subject (proxy access), the credential used (session, agent token id or device grant id), the method and AAL, and the IP. YourPHR shows patients who touched their record, so the credential id and acting-as matter most.
- __Sessions__ — a configurable idle timeout and absolute cap; a "my sessions" list with per-session revoke.
- __Break-glass__ (an emergency read-only view for a designated person) — reserved as an idea, not designed.
- __Throttle state__ in a store, if ngdpbase moves it there.
- __yourphr#814 (stateless sign-out)__ is not waiting on ngdpbase: ngdpbase sessions are already server-side (`express-session` store, `/api/sessions/list`, `DELETE /api/sessions/:id`). It is YourPHR's own design; a session id with a server-side record (or a denylist until expiry) is the fix, modelled on ngdpbase's store.

Decisions YourPHR is waiting on, which belong to our issues: the second-factor order (they recommend passkey, then email, then TOTP, then SMS); whether a passkey may sign in alone from the day passkeys ship; sign-in record retention and whether refusals go in it.

Where YourPHR's document is out of date about ngdpbase (an issue or PR there, not an edit from here): #448 and #421 are no longer `deferred`; authorization is the policy decision point and policy information point, with roles derived from the policies (#1431), not `UserManager.hasPermission` and `ACLManager`; and #1533 superseded "SMS never carries notices".

---

## Delivery channels

How a sign-in link, a code or a notice reaches a person ([#1532](https://github.com/jwilleke/ngdpbase/issues/1532), [#1528](https://github.com/jwilleke/ngdpbase/issues/1528), [#1533](https://github.com/jwilleke/ngdpbase/issues/1533)). Researched 2026-10-01; free tiers and prices change, so check before relying on one.

__Email__ works today: `EmailManager`'s SMTP provider (`ngdpbase.mail.provider: "smtp"`) takes any of these with no code. Send from your own domain with SPF, DKIM and DMARC, or sign-in links land in spam.

| Provider | Free allowance (approximate) |
| --- | --- |
| Brevo | 300 a day |
| Resend | 3,000 a month, 100 a day |
| Mailjet | 6,000 a month, 200 a day |
| SMTP2GO | 1,000 a month |
| Gmail / Google Workspace (app password) | about 500 a day; sends from Gmail, not meant for application mail |

__SMS__ has no real free option in the US:

- Twilio and Vonage trial credit sends only to verified numbers, with a "trial account" prefix — development only
- Textbelt: one free text a day
- Real application-to-person sending needs A2P 10DLC registration (or a verified toll-free number): a few dollars a month in fees, then about a cent a message
- Carrier email-to-SMS gateways are no longer dependable (AT&T shut its own down in 2025)
- Closest to free: an Android phone as the gateway — an app on the phone exposes an HTTP API and sends through the phone's own SIM and plan. Open source and active ([#1548](https://github.com/jwilleke/ngdpbase/issues/1548)): [SMS Gateway for Android](https://github.com/capcom6/android-sms-gateway) (Apache-2.0; app and self-hosted server free, a public cloud relay also offered), [textbee](https://github.com/textbee/textbee) (MIT; self-hosted free; hosted free tier 300 messages a month, Pro $14.99 a month), [httpSMS](https://github.com/NdoleStudio/httpsms) (AGPL-3.0; self-hosted free). The running cost is the phone and its plan. Fine for a handful of messages; the phone must stay on, delivery is not guaranteed, unregistered US application traffic may be filtered, and carriers' terms usually forbid automated sending

__RCS__ (RCS Business Messaging) needs a registered, verified sender approved per carrier, through Google or resellers (Twilio, Sinch, Infobip), is billed per message at SMS prices or more, and falls back to SMS. Not free; heavy paperwork for a self-hosted site.

__Signal__ — the Signal Protocol is an encryption scheme, not a delivery service. The Signal app has no official business API; the usual route is the unofficial open-source `signal-cli` (or `signal-cli-rest-api`) on a registered number. Free and end-to-end encrypted, which suits health data, but unofficial: a Signal change can break it, an automated-looking number can be rate-limited or blocked, and the person must use Signal and share their number.

__Free and dependable__: Web Push (browser notifications to a signed-in device; free, no phone number), the Telegram bot API (official and free; not end-to-end encrypted), ntfy (self-hosted push), Matrix (self-hostable, end-to-end encrypted).

Under [#1533](https://github.com/jwilleke/ngdpbase/issues/1533) each channel is a pluggable provider the person consents to, so any of these can be one. They are notification channels: NIST SP 800-63B does not recognise them as authenticators the way it does passkeys and TOTP, so email links ([#1532](https://github.com/jwilleke/ngdpbase/issues/1532)) and passkeys stay the main second factors, and SMS stays off by default with an operator-supplied transport ([#1528](https://github.com/jwilleke/ngdpbase/issues/1528)).

---

## Prior art: activescott/auth

[activescott/auth](https://github.com/activescott/auth) (MIT, TypeScript; core 5.7.0, 2026-09-29) is direct, passwordless sign-in: email magic link plus a code in the same message, SMS codes, and passkeys via `@simplewebauthn/server`, with an optional OIDC sign-in package. It runs on Fetch `Request`/`Response` and WebCrypto, ships a React Router adapter, and asks the app for three stores (`IdentityStore`, `UserStore`, `ChallengeStore`). Used in production by the author's ramblefeed, tinkerbellbot and fernfiles; fernfiles' [auth plan](https://github.com/activescott/fernfiles/blob/main/docs/specs/003-auth/plan.md) (a private repository) shows a waitlist (pending, approved, blocked) layered on top. Reviewed 2026-10-02.

__Not adopted as a library__ — YourPHR's plan reaches the same conclusion:

- it has no multi-factor: each method is a complete sign-in, its result records no factors or times, and there is no step-up (TOTP was set aside in [auth#76](https://github.com/activescott/auth/issues/76) "since we have passkey support") — the core of [#1522](https://github.com/jwilleke/ngdpbase/issues/1522) is not there
- it brings its own JWT-cookie session with a two-minute user cache, which would compete with ours (Express sessions, sessions ended on password change [#1482](https://github.com/jwilleke/ngdpbase/issues/1482), the private-store key held in the session). Fernfiles had to re-read the user on every request so a block took effect at once
- it is Fetch and React Router, not Express; even its passkey provider depends on its own `AuthProvider` and `IdentityStore`, so [#448](https://github.com/jwilleke/ngdpbase/issues/448) is simpler on `@simplewebauthn/server` directly

__Ideas to take__, each on the issue it belongs to:

- __Identities as rows, linking and merge__ ([#1524](https://github.com/jwilleke/ngdpbase/issues/1524)). An identity is a `(provider, identifier)` row; a passkey is one more row. A signed-in person can link another email or phone after the same proof-of-possession round trip as a sign-in, without revealing whether the address already has an account. If it belongs to another account, a single-use, ten-minute merge ticket (same browser, both accounts proven) lets them combine the two. Removing a method is not built there yet ([auth#71](https://github.com/activescott/auth/issues/71)); ours must also refuse removing the last way in
- __Link and code in one message__ ([#1527](https://github.com/jwilleke/ngdpbase/issues/1527), [#1532](https://github.com/jwilleke/ngdpbase/issues/1532)). activescott/auth's email carries both a link (a confirm page; the POST redeems it) and an autofilled code. Not taken: we send the link only (operator, 2026-10-02)
- __Confirmation wording for linking__ — a message that adds an identifier says "confirm your email", not "sign in", because the recipient did not ask to sign in
- __Twilio Verify is an auth provider, not an SMS transport__ (operator, 2026-10-02; [#1528](https://github.com/jwilleke/ngdpbase/issues/1528)): a code second factor Twilio delivers and checks itself, separate from link approval and the SMS channel — password plus Verify over SMS reaches AAL2 (restricted authenticator), over email never; about $0.058 per US sign-in, no number or registration. __SMS without A2P 10DLC__ ([#1528](https://github.com/jwilleke/ngdpbase/issues/1528)). A hosted verification transport (Twilio Verify) generates, sends and checks the code: no number to buy and no brand or campaign registration, at about 4–6 times the price per sign-in. A messaging transport (your own number) is cheaper at volume and carries RCS through a Twilio Messaging Service. WebOTP lets the phone autofill the code
- __Passkey host binding__ ([#448](https://github.com/jwilleke/ngdpbase/issues/448)). In production the relying-party id and expected origin are derived from the configured site URL, never from the request; conditional UI (passkey autofill) is supported; Safari needs the options fetched before the tap ([auth#150](https://github.com/activescott/auth/issues/150))
- __Abuse guard on the initiate step__ ([#1044](https://github.com/jwilleke/ngdpbase/issues/1044)). A form token, per-IP and per-identifier limits, an optional bot check (Cloudflare Turnstile), and an initiate gate the app controls; a blocked initiate gets the same answer as a sent one, so it reveals nothing. Their [auth#140](https://github.com/activescott/auth/issues/140) found that a per-address send cap lets anyone lock a person out for a day — check our limits for the same denial of service
- __Atomic, shared challenges__ ([#1021](https://github.com/jwilleke/ngdpbase/issues/1021)). [auth#153](https://github.com/activescott/auth/issues/153) makes consuming a challenge atomic (our #1021); [auth#154](https://github.com/activescott/auth/issues/154) adds a database-backed challenge store for more than one instance
- __A reusable authorization server__ ([#1526](https://github.com/jwilleke/ngdpbase/issues/1526), [#1529](https://github.com/jwilleke/ngdpbase/issues/1529)). [auth#83](https://github.com/activescott/auth/issues/83) is a hand-written OAuth 2.1 server (`@activescott/auth-oauth-server`, unmerged): no RFC 8628 and no OIDC yet, and it needs activescott/auth's sessions. Not adopted — we embed node-oidc-provider — but its hardening list (code reuse revokes, S256 PKCE, audience on every token, refresh reuse detection, single-use consent, hashed tokens, SSRF-guarded CIMD) is our review checklist
- __Admin views__ — a read-only users page (each user's identities, created and last used) and a configuration page with secrets removed; an admin allowlist matched against every identity a user owns; a non-admin gets 404, not 403
- __End-to-end tests without a mail server__ — a capture transport records the last link and code per recipient, and a test-only readback route (test mode plus a shared-secret header) hands them to the browser test

---

## Regulated deployments — a guideline

> __Guidance, not legal advice.__ This section describes what a regulated deployment typically configures. It is not legal advice and does not make any deployment compliant: the operator alone is accountable for their configuration and for meeting the rules that apply to them, and should take advice from someone qualified in those rules. When authentication ships, this moves into the Security Posture Recommendations page ([#1146](https://github.com/jwilleke/ngdpbase/issues/1146), [security-posture.md](../security-posture.md) D17), which carries the same disclaimer; until then it lives here.

| Setting | Regulated guideline | Why |
| --- | --- | --- |
| Role `required-aal` | `aal2` for every role that reads regulated data; phishing-resistant for `admin` | HIPAA §164.312(d) person authentication (the 2025 proposed rule makes MFA mandatory); PCI DSS 4.0 Req. 8.4 MFA for all access to card data; NIST 800-171 3.5.3 MFA for privileged access; OMB M-22-09 phishing-resistant MFA |
| Session idle timeout | 15 minutes | PCI DSS 4.0 Req. 8.2.8; NIST SP 800-63B-4 AAL3 (AAL2: 60 minutes); HIPAA §164.312(a)(2)(iii) automatic logoff names no figure |
| Known device `carry-forward` | 12 hours or less | NIST re-authentication limits (12 hours in revision 3, 24 in revision 4) |
| Known device `remember` | 7 days or less | shorter exposure if a device is lost |
| `ngdpbase.audit.retentiondays` | 2190 (six years) | HIPAA keeps required documentation six years (§164.316(b)(2)); PCI DSS keeps audit history one year |
| SMS as a second-factor channel | off | NIST SP 800-63B classes SMS as restricted |
| Email link as a second factor | allowed, but never counted toward AAL2 | email is not an out-of-band authenticator (§5.1.3.1) |

Not covered, by decision (operator, 2026-10-02): __identity proofing (IAL2)__ — checking a real-world identity document at enrolment — is an HR / onboarding process, not an application setting. Sign-in factors never change IAL.

### Settings this needs

- __Session idle timeout — new__, [#1546](https://github.com/jwilleke/ngdpbase/issues/1546). Today a session ends only at `ngdpbase.session.max-age` (24 hours, an absolute lifetime from sign-in), with no inactivity limit. Proposed: `ngdpbase.session.idle-timeout-minutes`, `0` = off, otherwise any number of minutes — no fixed cap, since a value at or above `max-age` simply has no effect (the posture report says so). A role may set a __shorter__ value and a person gets the shortest among their roles — the same never-loosen rule as `required-aal`
- __Audit retention — exists.__ `ngdpbase.audit.retentiondays` (default `90`), in days; six years is `2190`

---

## Questions and answers

Questions the operator asked while the OpenID Connect provider ([#1578](https://github.com/jwilleke/ngdpbase/issues/1578)) was being built, with the answers given at the time.

### Could Authentik (`auth.example.com`) be the OpenID Connect provider instead? (2026-10-04)

Technically yes. Authentik is a full OpenID Connect provider and could issue tokens to apps. But then identity lives in Authentik, not ngdpbase: people, passwords, passkeys and consent would be Authentik's, and ngdpbase would be one more client of it rather than a provider. Per-role `required-aal`, step-down, the credentials store and ngdpbase's audit trail would not apply to app sign-ins, because Authentik has its own versions of each.

The embedded provider stays the default because:

- __Every instance gets one.__ Satellites, Docker installs and test builds do not run Authentik; any instance with an explicit https base-url can serve `/oidc` with no extra service.
- __ngdpbase's sign-in decides.__ Tokens carry what ngdpbase established (`amr`, `acr`: a passkey, AAL2, phishing-resistant), under the same rules as the web sign-in.
- __YourPHR's scopes fit.__ SMART on FHIR scopes and per-person health consent are host-supplied in oidc-auth-server; in Authentik they would be custom scope mappings.

Authentik remains an optional, config-gated choice (the `authentik-bearer` provider accepts its tokens), suited to an organisation wanting one sign-in across many unrelated apps. Both can coexist. Making Authentik the provider for an instance's apps would reverse the #1578 decision and the rule that identity is in-app.

### Can `/oidc` be used by other sites? (2026-10-04)

Yes; that is its purpose. Any website or app can use `https://<base-url>/oidc` as its "Sign in with …" provider, when:

- __the provider is on__ (`oidc-auth-server.enabled`) and the sign-in bridge ([#1572](https://github.com/jwilleke/ngdpbase/issues/1572)) exists;
- __it can be reached__: the user's browser (and, for code exchange, the site's server) must reach the address — a network matter, not an ngdpbase one;
- __the site is registered__ in `oidc-auth-server.clients` with a client ID, its exact return URLs and, for a server-side site, a secret. Unregistered sites are refused; client ID metadata documents (unknown apps identifying by URL) are off by default.

The site reads `/oidc/.well-known/openid-configuration` and any standard OIDC library does the rest. The person signs in on the instance (if not already), sees consent once, and returns signed in. The site learns username, name, email and how strongly they signed in — never roles. Each instance is its own provider with its own users; a site chooses which one it trusts.

### Should apps the operator registers skip the consent screen? (decided 2026-10-04)

No. __Everyone sees consent once per app__, including clients registered in `oidc-auth-server.clients`; the grant is remembered, so a person is asked again only when the app wants more. One click per person per app is little friction, and consent stays the visible check against a misregistered return address, long-lived `offline_access` and health (SMART) scopes. A per-client skip (basic scopes only; never `offline_access`, health scopes or device approval; still recorded and audited) can be added if the friction proves real. Recorded on [#1572](https://github.com/jwilleke/ngdpbase/issues/1572).

### What is the sign-in bridge? (2026-10-04)

The page that joins the provider to ngdpbase's own sign-in ([#1572](https://github.com/jwilleke/ngdpbase/issues/1572)). The provider never signs anyone in; for each pending request it sends the browser to `/oidc/interaction/<uid>`, where ngdpbase:

- sends a signed-out person to `/login` and back;
- reports who signed in and how (`amr`, `acr`) from the session's sign-in record — never more than the session established; a session without a record signs in again;
- shows the consent page under the session and CSRF, Allow or Deny;
- ends the provider's sessions and revokes the account's grants on sign-out, password change or disabling the account.

Device approval waits for step-up ([#1577](https://github.com/jwilleke/ngdpbase/issues/1577), after [#1525](https://github.com/jwilleke/ngdpbase/issues/1525)); audit is [#1575](https://github.com/jwilleke/ngdpbase/issues/1575).

### Who assigns roles to someone signed in through `/oidc`? (decided 2026-10-04)

__The app does.__ The provider says who the person is and how they signed in (`sub`, `amr`, `acr`, profile claims); each app maps that identity onto its own roles. `/oidc` releases no roles: ngdpbase's `admin` is admin of this instance, and is no grant in another app. An app can still require a strong sign-in for its own sensitive actions by checking `acr`.

The exception is an organisation's own provider ("captured": an association or company running one sign-in for its apps), where managing membership once is the point:

- __A `groups` scope, off by default.__ Released only when the operator enables it, the app requests it, and the person consents. It carries only the groups the sign-in's level reaches, so a password-only session never reports a role that needs AAL2. What the groups mean is up to each receiving app.
- __Receiving apps map groups to their own roles.__ ngdpbase does the same as a receiving app: one group-to-role mapping rule for every incoming provider (Authentik and Cloudflare Access each carry their own copy today). Unmapped groups grant nothing, and mapped roles are still subject to `required-aal` on the `acr` the provider reports.

Releasing only what the sign-in reached needs oidc-auth-server to pass the sign-in's `acr` to the host's account lookup, which today receives an account id only. Work: [#1588](https://github.com/jwilleke/ngdpbase/issues/1588), not needed until an organisation uses an instance as its provider.

---

## Open questions and conflicts

Points where an issue disagrees with a later decision, or where nothing is decided yet. Each is settled on its own issue, not here.

- __Passkey storage.__ [#448](https://github.com/jwilleke/ngdpbase/issues/448)'s body still stores passkey fields on the user record. The credentials store ([#1524](https://github.com/jwilleke/ngdpbase/issues/1524)) is built and is where they go; the body needs updating before #448 starts.
- __Admin AAL2 timing — decided 2026-10-03:__ every role ships at AAL1; `admin` and `user-admin` move to AAL2 in the change that ships the first AAL2-capable factor (#448 or #421), with an enrol-now step.
- __Roles a token or UserInfo reports — decided 2026-10-03 ([#1578](https://github.com/jwilleke/ngdpbase/issues/1578)):__ no `roles` claim in ID tokens or UserInfo; `findAccount` sees only an account id, so it cannot know a session's stepped-down roles. When an OIDC access token calls ngdpbase's API ([#1576](https://github.com/jwilleke/ngdpbase/issues/1576)), roles are resolved live and those whose `required-aal` exceeds the token's `acr` are dropped.
- __Communication channels__ — [#1533](https://github.com/jwilleke/ngdpbase/issues/1533) is marked "to be detailed later" for verification, consent records and per-purpose consent.

Settled since the last revision: SMS is Twilio Verify, an auth provider, and our own messages carry a link by the person's channel choice ([#1528](https://github.com/jwilleke/ngdpbase/issues/1528), [#1533](https://github.com/jwilleke/ngdpbase/issues/1533)); YourPHR's plan now points here and no longer uses per-provider factor counts (yourphr 9e41c1a6b); every credential row is signed, not only known devices ([#1524](https://github.com/jwilleke/ngdpbase/issues/1524)).

---

## Standards

Pages on jimstest that define the terms and standards this plan relies on.

- [Identity Assurance Level](https://jminim4.example.com:3000/view/Identity%20Assurance%20Level) — how sure we are a person is who they claim at enrolment (NIST SP 800-63A IAL1–3); what sign-up and account recovery are held to
- [Level Of Assurance](https://jminim4.example.com:3000/view/Level%20Of%20Assurance) — the umbrella term the three NIST levels sit under
- [NIST.SP.800-63](https://jminim4.example.com:3000/view/NIST.SP.800-63) — Digital Identity Guidelines — the standard the factor model is measured against
- [NIST.SP.800-63A](https://jminim4.example.com:3000/view/NIST.SP.800-63A) — enrolment and identity proofing (IAL)
- [NIST.SP.800-63B](https://jminim4.example.com:3000/view/NIST.SP.800-63B) — authentication and authenticators (AAL): why email is not an out-of-band authenticator and SMS is restricted ([#1527](https://github.com/jwilleke/ngdpbase/issues/1527), [#1528](https://github.com/jwilleke/ngdpbase/issues/1528))
- [NIST.SP.800-63C](https://jminim4.example.com:3000/view/NIST.SP.800-63C) — federation (FAL): signing in through Google, Cloudflare Access or Authentik, and an identity provider that already did MFA ([#1523](https://github.com/jwilleke/ngdpbase/issues/1523))
- [Multi-Factor Authentication](https://jminim4.example.com:3000/view/Multi-Factor%20Authentication) — the target of the epic: two or more __independent__ factors
- [Something You Know](https://jminim4.example.com:3000/view/Something%20You%20Know), [Something You Have](https://jminim4.example.com:3000/view/Something%20You%20Have), [Something You Are](https://jminim4.example.com:3000/view/Something%20You%20Are) — the three factor types every factor is classified by; [Something You Do](https://jminim4.example.com:3000/view/Something%20You%20Do) is not a NIST factor type
- [RFC 8176](https://jminim4.example.com:3000/view/RFC%208176) — Authentication Method Reference (`amr`) values, how an identity provider reports the factors it checked
- [Passkeys](https://jminim4.example.com:3000/view/Passkeys) — the factor that is complete on its own ([#448](https://github.com/jwilleke/ngdpbase/issues/448))
- [WebAuthN](https://jminim4.example.com:3000/view/WebAuthN) — the browser API passkeys use ([#448](https://github.com/jwilleke/ngdpbase/issues/448))
- [FIDO2](https://jminim4.example.com:3000/view/FIDO2) — WebAuthn plus CTAP, the passkey standard
- [RFC 6238](https://jminim4.example.com:3000/view/RFC%206238) — TOTP ([#421](https://github.com/jwilleke/ngdpbase/issues/421))
- [RFC 8628](https://jminim4.example.com:3000/view/RFC%208628) — OAuth 2.0 device authorization grant ([#1526](https://github.com/jwilleke/ngdpbase/issues/1526))
- [RFC 6750](https://jminim4.example.com:3000/view/RFC%206750) — bearer tokens in the Authorization header, the shape of agent tokens and UserInfo ([#1529](https://github.com/jwilleke/ngdpbase/issues/1529))
- [OAuth 2.0](https://jminim4.example.com:3000/view/OAuth%202.0) — the framework RFC 8628 and RFC 6750 belong to
- [OpenID Connect](https://jminim4.example.com:3000/view/OpenID%20Connect) — UserInfo ([#1529](https://github.com/jwilleke/ngdpbase/issues/1529)) and the Google sign-in provider
- [JSON Web Token](https://jminim4.example.com:3000/view/JSON%20Web%20Token) — the Cloudflare Access and Authentik bearer credentials
- [Identity Proofing](https://jminim4.example.com:3000/view/Identity%20Proofing) — what IAL measures; relevant to self-registration and recovery
- [Credential Service Provider](https://jminim4.example.com:3000/view/Credential%20Service%20Provider) — the role ngdpbase plays when it issues and checks credentials
- [Mnemonic](https://jminim4.example.com:3000/view/Mnemonic) — the BIP39 recovery words, used for account recovery only ([#1452](https://github.com/jwilleke/ngdpbase/issues/1452), [#1453](https://github.com/jwilleke/ngdpbase/issues/1453))
- [Phishing](https://jminim4.example.com:3000/view/Phishing) — what passkeys and step-up approval are chosen to resist ([#1525](https://github.com/jwilleke/ngdpbase/issues/1525), [#1532](https://github.com/jwilleke/ngdpbase/issues/1532))
- [HIPAA Security Rule](https://jminim4.example.com:3000/view/HIPAA%20Security%20Rule) — the downstream requirement YourPHR brings to this epic

---

## Related

- [AuthManager.md](../managers/AuthManager.md) — the manager and its providers today
- [security-posture.md](../security-posture.md) — P1 (every call carries a context) and P2 (allow and deny are permissions)
- [security-developer-guide.md](../guides/security-developer-guide.md) — how a route or manager authorises
- [private-stores.md](../private-stores.md) — keys that follow sign-in, and the recovery words
- [sharing.md](../sharing.md) — share links, the other delegated credential
- [#1557](https://github.com/jwilleke/ngdpbase/issues/1557) — people see their own notifications; where an approval request, a new-sign-in alert or the idle-timeout warning will appear
- [#1560](https://github.com/jwilleke/ngdpbase/issues/1560), [#1561](https://github.com/jwilleke/ngdpbase/issues/1561) — secret files owner-only, and backups encrypted with an `.env` key; the user store and credentials store are in every backup
- [#1556](https://github.com/jwilleke/ngdpbase/issues/1556) — MarqueePlugin `fetch=` runs any manager method from page text; the planned admin issue banner waits on it
