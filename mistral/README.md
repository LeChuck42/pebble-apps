# Mistral

A Pebble plugin that sends messages to [Mistral](https://api.mistral.ai) and reads its answers back,
built on the standard agent plugin contract (`send_to_agent`, `read_mistral`, `agent/chats`,
`agent/configured`), so watchapps like agent_chat, WISP and the Index assistant can use it.

Users bring their own Mistral API key (stored in `Pebble.secureStorage`, validated live in settings,
never shipped in the pbw and never returned from an action). Conversations live on the phone:
chat.mistral.ai has no public API, so history is kept locally and `read_mistral` serves the replies.

Forked from the Grok Bot plugin, whose send-then-read pattern works around the host's 20-second
per-action limit.

## Host contract

Pinned by tests, taken from the plugin guide and grok-bot/claude:

- Actions are invoked with `{ action, args }`; the receipt's `text` is what the watch shows or
  speaks, `semanticResult` carries the structured `MESSAGE_SENT` record.
- Source handlers answer `{ validUntilMs, instances: [{ instanceId, properties: {<shape>} }] }`
  with only the shapes the manifest declares (the host drops the rest).
- `Pebble.secureStorage` is asynchronous: every read resolves through a Promise, every write is
  awaited before the plugin answers.
- `console.log` lines surface in `pebble logs`, beside PKJS logs. The plugin logs paths, statuses,
  byte counts and timings only: never the key, the message or the reply.
- The settings page's "Send test message" button runs a real round trip and shows the reply with
  timing (or the error and its code) in the status line.

## Using it

- No conversation named: the default conversation (picked in settings) answers, else the most
  recently used one.
- Replies name the conversation that answered: "Mistral [pebble]: ...". The conversation titled
  Mistral keeps the plain "Mistral: ..."; long names are cut at a word boundary.
- "start a new chat ..." (or chat_id "new") begins a conversation titled by its first message.
- "tell the <name> chat to ..." routes by title: exact, then a unique partial. Ambiguous or
  unknown names are refused with a message that says which. Without the word "chat",
  "tell <name>, ..." (or "ask <name>: ...") routes only when <name> matches exactly one
  conversation; otherwise the sentence is a plain message, and several matches are refused.
- Settings: rename conversations by editing their name (titles are unique), pick the
  default, delete, create; pick
  the model (validated live against your key), set the system prompt and the answer length.
- View in settings shows a conversation's transcript: the stored history is the only copy of
  the conversation (chat.mistral.ai has no public API), so the settings page is the only place
  it can be re-read off the watch.

## Status

Phase 3 done, plus the settings transcript viewer: real transport, multiple conversations
(chat_id resolution, spoken forms, default picker), and settings for the model (validated
live), the system prompt and the answer length.

| Area | Status |
| --- | --- |
| Manifest and agent contract | done (host shapes verified live) |
| Transport (chat/completions, models) | done (verified live) |
| Conversation store, send/read actions | done (multi-conversation) |
| Settings page | done (key entry, test button, conversation manager, model picker, system prompt, max_tokens, transcript viewer) |
| Publish | Phase 5 |

## Build and test

    npm test
    pebble build

Install on the emulator with `pebble install --emulator emery`. CI uploads the built pbw as an
artifact on every push to `mistral-plugin`.
