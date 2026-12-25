# Mistral

A Pebble plugin that sends messages to [Mistral](https://api.mistral.ai) and reads its answers back,
built on the standard agent plugin contract (`send_to_agent`, `read_mistral`, `agent/chats`,
`agent/configured`), so watchapps like agent_chat, WISP and the Index assistant can use it.

Users bring their own Mistral API key (stored in `Pebble.secureStorage`, validated live in settings,
never shipped in the pbw and never returned from an action). Conversations live on the phone:
chat.mistral.ai has no public API, so history is kept locally and `read_mistral` serves the replies.

Forked from the Grok Bot plugin, whose send-then-read pattern works around the host's 20-second
per-action limit.

## Status

Phase 1: real transport (chat/completions), local conversation store, send returns the answer in
the receipt, settings page with API-key entry. Model picker, default-conversation selection and
nicknames arrive next.

| Area | Status |
| --- | --- |
| Manifest and agent contract | done |
| Transport (chat/completions, models) | done (verified live) |
| Conversation store, send/read actions | done (single conversation) |
| Settings page | API key entry done; model picker, nicknames Phase 2-3 |
| Publish | Phase 5 |

## Build and test

    npm test
    pebble build

Install on the emulator with `pebble install --emulator emery`. CI uploads the built pbw as an
artifact on every push to `mistral-plugin`.
