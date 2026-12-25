# Changelog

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
