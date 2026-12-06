---
name: ChannelManager
description: The ways the site reaches a person — the channel registry, verifying an address, sending to a verified row, and each account's sign-in channel (#2663)
dateModified: '2026-12-06'
category: managers
code: src/managers/ChannelManager.ts
---

# ChannelManager

Part of [#2629](https://github.com/jwilleke/ngdpbase/issues/2629), slice [#2663](https://github.com/jwilleke/ngdpbase/issues/2663). The design is `docs/planning/channel-preferences-design.md`. No route or screen uses it yet; this page grows with the follow-up slices.

## Responsibilities

- __Registry__ — `register(provider)`, `get(id)`, `list()`. Core registers `EmailChannel` and `InAppChannel` (`src/channels/`).
- __Verifying an address__ — `sendVerification(ctx, channel, rawAddress)` is the only call that takes a raw address. `confirmVerification(ctx, token)` stores the row through `AuthManager.addChannelAddress`.
- __Sending__ — `send(username, addressId, message)` takes a credentials row id, never an address.
- __Sign-in channel__ — `getSignInChannel` / `setSignInChannel`, one owner-only file per account under `${FAST_STORAGE}/channels`.
- __State__ — `stateOf(username, row, purpose)` answers `off`, `waiting` or `on`.

Settings are `ngdpbase.channels.*` in `config/app-default-config.json`.
