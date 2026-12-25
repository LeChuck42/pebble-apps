# Changelog

## 0.1.0

Phase 0 scaffold:

- Manifest: Mistral agent plugin with `send_to_agent` and `read_mistral` actions,
  `agent/chats` and `agent/configured` sources, Internet permission scoped to api.mistral.ai.
- Plugin skeleton: action, source and config handlers wired to a testable `createService`,
  key storage in `Pebble.secureStorage`, conversation cache with corruption fallback.
- Settings page placeholder (Phase 3 ports the full flow).
- Unit tests for the manifest invariants and unconfigured behavior.
