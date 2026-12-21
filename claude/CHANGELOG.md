## 0.5.9

- Clarify when trusted devices block Duet. A previous refusal no longer labels an explicitly unprotected conversation as restricted.
- Check the current chat turn after loading connectors to reduce conflicts when a reply starts during loading.
- Show available error codes for chat conflicts and offer a separate new chat without retrying. Select the last conflict report under Account to copy it.

## 0.5.8

- Support browsing and replying to chats and Claude Code sessions from Cyberdeck. The phone plugin still installs without a watch app.

## 0.5.7

- New setups now default to "New Claude chat" instead of Claude Duet. Claude Duet stays available to pick in settings, and existing Duet selections are kept.
- Detects when Claude requires trusted devices for Duet, your organization, or a Claude Code session (and remembers if a Duet send is blocked), shows a warning under Hold to speak, and explains the trusted-devices limit on blocked Duet/Code sends instead of pointing to browser sign-in.
- Logs scrubbed error details (Cloudflare status, content type, error code and message without IDs or HTML) when Claude returns HTTP 403 or 409, so bug reports show why a send was refused.

## 0.5.6

- Messages to new and existing Claude chats now carry your enabled Claude connectors and web search, so Claude can use connected tools like Calendar and Linear from the ring.
- Messages to a Claude chat carry the phone's time zone instead of UTC, so "tomorrow" or "at 3pm" means your local time.

## 0.5.5

- "Send a message to the chat app Claude session …" asks the Pebble app more clearly to send to "chat app" instead of dropping the name and sending to the default destination (Claude Duet).

## 0.5.4

- Finding a chat by name skips archived chats and Code sessions, and agent/chats no longer lists them. When several titles match, the one with the latest message wins instead of the send failing.
- "Tell the session to …" with no name goes to the default destination, as before 0.5.2.

## 0.5.3

- A chat named with "Claude" in front or "session" after it, like "Claude chat app session", now finds the session called "chat app" when nothing matches the full name. The full name still wins when it matches.
- "No Claude chat matches" now says which name it looked for.

## 0.5.2

- "Tell the chat app session to run pwd" (or "tell the chat app session: run pwd") now goes to the chat or Code session whose nickname or title matches "chat app", with only "run pwd" as the message. Before, when the Pebble app named no chat, the whole sentence went to the default destination (for example Claude Duet). A name that matches nothing, or more than one chat, sends nothing. Messages without "to", ":" or "," after "session" or "chat", like "ask about the login session bug", still go to the default.

## 0.5.1

- Long requests to a Claude chat no longer time out with "plugin did not respond" while Claude writes its reply: a message counts as sent once Claude has saved it, without waiting for the whole reply. If Claude hasn't saved it within about 12 seconds, it waits for the reply as before.

## 0.5.0

- Start a new Claude Code session on a chosen computer or environment: pick it next to "… start a new task …" in settings, then say "start a new task …".
- Simpler settings: choose your organization first (skipped with only one), then one row per thing you say and where it goes. One dropdown sets where hold to speak and "Tell Claude …" go.
- Claude Duet is the default destination when your account has it and you have not chosen one yet.
- Settings show that "… tell my *session name* to …" sends to the chat or Code session with those words in its title.
- If starting a session fails, it says nothing was sent; if the first message may not have arrived, it says to check before sending again.
- Settings list chats, Code sessions and computers separately, so one failing to load doesn't hide the others, and show nicknames on older chats.
- Clearer wording: drop the "Continue with email" sign-in hint (Google sign-in works) and explain the unofficial API.

## 0.4.1

- Explain why each permission is needed, and mark which are required.

## 0.4.0

- Add Claude Duet as an opt-in message destination in settings, using its existing main conversation.
- Verify Duet availability and delivery acknowledgment without retrying uncertain sends.
- Preserve existing Claude and Claude Code defaults; Duet is disabled until explicitly selected.
- Show Claude Duet only when an existing available conversation is detected after sign-in or when settings reopen.
