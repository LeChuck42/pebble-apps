# Mistral

A Pebble plugin that sends messages to [Mistral](https://api.mistral.ai) and reads its answers back,
built on the standard agent plugin contract (`send_to_agent`, `read_mistral`, `agent/chats`,
`agent/configured`), so watchapps like agent_chat, WISP and the Index assistant can use it.

Users bring their own Mistral API key (stored in `Pebble.secureStorage`, never shipped in the pbw
and never returned from an action). Conversations live on the phone: chat.mistral.ai has no public
API, so history is kept locally and `read_mistral` serves the replies.

Forked from the Grok Bot plugin, whose send-then-read pattern works around the host's 20-second
per-action limit.

## Status

Phase 0 scaffold: manifest, plugin skeleton, settings placeholder, unit tests. Upstream `check.yml`
builds and validates the manifest on PRs; `.github/workflows/mistral-artifact.yml` uploads the built
pbw as a downloadable artifact on every push to this branch.

| Area | Status |
| --- | --- |
| Manifest and agent contract | done |
| Transport (chat/completions, models) | Phase 1 |
| Conversation store, send/read actions | Phase 1-2 |
| Settings page | Phase 3 |
| Publish | Phase 5 |

## Build and test

    npm test
    pebble build

Install on the emulator with `pebble install --emulator emery`.
