# Changelog

## 0.4.2

No more Rename button: editing a conversation's name now renames it directly.

- The Rename button is gone. The conversation row is just the default radio, the name, View
  and Delete. Editing the name and leaving the field (or pressing Enter) sends the rename;
  an unchanged name does nothing, silently, so tapping through the list never produces
  noise or accidental renames.
- An emptied name is refused and the field reverts to the old one; a refused rename
  (a duplicate title, a conversation that vanished) surfaces its error on the status line,
  and the re-rendered list carries the old name.
- Hint text now says so: "Edit a name to rename it."
- Tests: 85 (was 81), all green. The fake page bridge's fire() now takes an event argument,
  so the Enter key path is tested, not just blur.

## 0.4.1

Transcript viewer in settings: the stored conversations are finally readable off the watch.

- New get_transcript settings request: a read-only copy of one conversation's stored history
  (title, updatedAt, and every message with its role). Purely local: no network call, no
  storage write, and it refuses ids that no longer exist like every other conversation action.
- Settings page: a View button per conversation opens its transcript right under the row, with
  role labels (You / Mistral). View toggles closed; opening another conversation closes the
  first; any state-changing action rebuilds the list and closes the viewer. An empty
  conversation says "No messages yet."
- Message content is rendered as text only, never parsed as HTML: model output is untrusted.
  Pinned by a test that feeds the viewer a hostile <img onerror> / <script> string.
- No host-contract change: get_transcript is a config message like status or test, invisible
  to the watch side. Nothing new leaves the phone.
- Tests: 81 (was 72), all green.

## 0.4.0

Phase 3: the model, system prompt and answer length are settings.

- Model picker: settings lists the key's chat-capable models, read live from /v1/models and
  filtered (embeddings, moderation, OCR, the Voxtral audio family and fill-in-the-middle code
  models are not chat models; verified live, 38 of 71 ids). The chosen model answers
  everywhere. set_model validates it live before storing and refuses ids the key cannot use
  or that are not chat models, so a broken model never enters storage.
- System prompt setting (at most 500 characters). Empty restores the built-in short-answer
  prompt: an unconstrained model answers in long markdown the watch cannot show.
- max_tokens setting, whole numbers 50-1000 (default 500). Longer answers cost more and can
  outlast the host's action limit.
- All three live in one plain-storage record; corrupt storage degrades to the defaults, and a
  stale out-of-range max_tokens is clamped on load. Every send and the settings test message
  use the stored values; the test button reports which model answered.
- Settings page: model select, prompt textarea, length input, one Save button. The model is
  re-validated against /v1/models only when it changed.
- Tests: 72 (was 63), all green. Live-verified against the API: the chat-model filter, model
  listing, switching to a non-default model, a round trip on the chosen model (180 ms), and
  the refusal of a non-chat model id.

## 0.3.2

Fixed spoken routing without the word "chat".

- "Tell cat, what did we talk about" (or "ask cat what we talked about", "tell cat to meow",
  "tell cat: status?") now routes to the conversation named cat. Before, only
  "tell the <name> chat to ..." was recognized, so a sentence like this went whole to the
  default conversation, which answered it literally ("I can't message your cat...").
- The loose form is resolved, not just parsed: it routes only when the spoken name matches
  exactly one conversation (exact title, then a unique partial). Nothing matches and the whole
  message stays a plain message for the default conversation ("tell me a joke"); several match
  and it is refused, naming the problem like every other resolution. grok-bot's trap
  "ask about the login chat bug" still never routes.
- The explicit "chat" form is unchanged and still errors on unknown names.
- Tests: 63 (was 57), all green. New suites: parseTellChatLoose units (comma, colon, "to",
  first-word split, non-names), resolveSpokenName resolution order and refusals, end-to-end
  routing with only the prompt stored, plain-message fallthrough, ambiguity refusal, and the
  login-chat-bug trap.

## 0.3.1

Replies name the conversation that answered.

- send_to_agent receipts and read_mistral text are prefixed with the conversation's name:
  "Mistral [pebble]: ..." The conversation titled Mistral keeps the plain "Mistral: ..." of
  earlier versions, so single-conversation users see no change. semanticResult keeps the full
  title.
- Long names are cut at a word boundary past 16 chars ("Mistral [What sound does…]: ..."),
  so the prefix stays shorter than the reply on the watch's screen.
- Tests: 57 (was 54), all green. New suites: chatLabel unit cases (built-in title, bracketing,
  word-boundary cut, no-space and at-cap names), receipt and read prefixes end-to-end, and the
  long-first-message title flow.

## 0.3.0

Phase 2: multiple conversations.

- chat_id resolution, ported from grok-bot's targetBot: exact id, then exact title, then a
  unique partial title; unknown or ambiguous names are refused with a message that says which,
  rather than guessed at. read_mistral resolves chat_id the same way.
- New conversations: chat_id "new", or the spoken "start a new chat ...", begins one titled by
  its first message (cut at a word boundary, 40 chars), like chat apps do. The spoken
  "tell the <name> chat to ..." routes by title when the host passed no chat_id (grok-bot's
  parseTellBot pattern; "ask about the login chat bug" stays a message). The implicit first
  conversation is still "main", titled Mistral.
- Default conversation: pick it in settings (or via set_default); without one the most recently
  used conversation answers. A default pointing at a deleted conversation falls back cleanly,
  and sign-out clears it.
- Settings manage conversations: list (most recent first), inline rename (titles are unique:
  a taken name is refused, generated ones get numbered), default radio, delete, create.
  Settings changes that alter the list call Pebble.refreshSources so agent/chats subscriptions
  re-read immediately.
- agent/chats lists every conversation; a receipt from a send that created one carries
  refreshed: ["agent/chats"] (as before), and its semanticResult names the conversation.
- Conversation ids and updatedAt are strictly increasing (same-millisecond creations collided
  in id and recency during tests).
- Tests: 54 (was 34), all green. New suites: resolution order and refusals, both spoken forms
  (unit and end-to-end), new-conversation creation and titling, default pick/fallback/cleanup,
  settings conversation management with validation, rollback keeping user-created empty
  conversations, and the settings page's conversation manager (render, rename, default, delete,
  create) against the real config.html. Live-verified against the API: multi-conversation sends,
  partial-title routing and read, chats list, default picker, spoken forms, delete, sign out.

## 0.2.3

Fixed the host's action/source/result contract: WISP's send_to_agent never reached the API.

- 0.2.2 read the action's parameters flat (`request.message`), but the host invokes actions with
  `{ action, args }` (the plugin guide, grok-bot and claude all use this shape), so every WISP
  send failed with BAD_REQUEST before any network call. The two api.mistral.ai accesses the phone
  app listed were the settings page's key validations, not chat requests. Actions now read
  `request.args` (the flat form still works for direct callers and tests).
- Action receipts must carry a `text` field (what the watch shows or speaks); 0.2.2's
  `{sent, conversationId, reply}` was undisplayable even when the API answered. send_to_agent now
  returns `{text: "Mistral: <answer>", semanticResult: MESSAGE_SENT, ...}` and read_mistral
  returns `{text: "Mistral: <replies>"}`, matching grok-bot's result shapes.
- Sources must answer `{validUntilMs, instances: [{instanceId, properties: {<shape>}}]}`;
  0.2.2 returned bare objects and arrays, which the host drops. agent/configured now serves the
  boolean Index keys off, agent/chats serves one instance per conversation. A first send adds
  `refreshed: ["agent/chats"]` to the receipt so subscriptions re-read.
- Logging: paths, statuses, byte counts and timings are logged to `pebble logs` (never the key,
  message or reply text), grok-bot style.
- Settings: a "Send test message" button runs a real chat/completions round trip and shows the
  reply with timing (or the error and its code) right in the status line: the on-watch
  request/response log. Config errors now carry their code to the page.
- Tests: 34 (was 24), all green. New suites pin the host invocation shape (`{action, args}`),
  the receipt/result `text` contract, the instances source shape, the settings test round trip,
  and the test button's success/error rendering. Live-verified against the API with
  Promise-returning storage: save, test, two-turn send, read, sources, sign out.

## 0.2.2

Fixed configured-state handling against the host's asynchronous secureStorage.

- 0.2.1 read `Pebble.secureStorage.getItem` synchronously, so a pending (Promise) read was
  always truthy: the plugin reported "configured" with no key, the settings page showed only
  the signed-in view, and sign-out appeared to do nothing. Every storage read now resolves
  through a Promise and every write is awaited before the plugin answers.
- Settings page: every action now reports its outcome in the status line ("API key saved.",
  "Signed out. Key and conversations removed.", or the error); silence is treated as a bug.
- Tests: an async-secureStorage contract suite (the Promise-truthiness regression), and a
  behavioral settings-page suite that runs the real config.html against a fake DOM and Pebble
  bridge, covering the unconfigured view, the save flow, sign-out, and error feedback.
  24 tests, all green; live-verified against the API with Promise-returning storage.

## 0.2.1

Fixed the settings page: its script ended with a top-level await, which is a syntax error in a
classic script block, so the whole script (and every button listener) never ran. The initial
status load now runs in an async IIFE with an error message if the plugin is unreachable.
A unit test parses the settings page's script so this cannot ship again.

## 0.2.0

Phase 1: the plugin talks to Mistral for real.

- Transport: POST /v1/chat/completions with the stored key; 401/429/API/network errors mapped
  to distinct codes; reasoning-model content arrays parsed to their text parts (verified live
  against the API).
- Conversation store: local history, capped at 20 messages, consecutive same-role turns merged;
  a failed send rolls the user message back and drops a conversation left empty by it.
- send_to_agent returns the answer in the receipt when the completion lands inside the host's
  action limit (measured: 0.8-1.6s typical, ~9s worst at max_tokens=500); read_mistral serves
  stored replies (limit 1-20, default 3).
- Settings: API key entry with live validation against /v1/models; rejected keys never replace
  a working one; sign out removes key and conversations.
- Defaults: model mistral-5-flash, max_tokens 500, a short-answer system prompt.
- 17 unit tests, all green.

## 0.1.0

Phase 0 scaffold: manifest, plugin skeleton, settings placeholder, first tests.
