## 0.5.6

- Recognize a Business workspace Dot when the room uses your workspace member ID.
- Added **Sign in with browser** under Account for passkeys and other logins that don't work in the in-app window (needs the `auth.openai.com` permission and device code login enabled in ChatGPT's Security settings).

## 0.5.5

- Sending to a new ChatGPT chat no longer fails with "ChatGPT did not accept a new message (prepare)" when ChatGPT accepts the message without a routing token; it is sent without one.
- The phone log now records the ChatGPT plan of the signed-in account, a line when ChatGPT lists no chats (with how many it returned), and why a sent message was not confirmed. No emails, ids, titles or message text.

## 0.5.4

- "Tell the feed polish session to run the tests" now goes to the Codex or ChatGPT chat whose nickname or title matches "feed polish", with only "run the tests" as the message. Before, it went to the default destination with the whole sentence. It needs "to", ":" or "," after "chat", "session", "task" or "thread"; other messages are unchanged.
- A spoken name with "Codex" or "ChatGPT" in front, or "session" or "chat" after it, finds the chat when the full name matches nothing.
- When several titles match, the most recently active chat wins instead of the send failing. Archived chats were already left out.

## 0.5.3

- When ChatGPT refuses a new message ("ChatGPT did not accept a new message"), it now says which step ChatGPT refused, and the phone log records the shape of what ChatGPT answered and its short reason fields (no tokens, ids or message text), so a bug report can show the cause.

## 0.5.2

- A message to a ChatGPT chat is confirmed as soon as ChatGPT has it, and the confirmation no longer quotes ChatGPT's reply. Read the answer in the ChatGPT app.

## 0.5.1

- Long requests to a ChatGPT chat no longer time out with "plugin did not respond" while ChatGPT writes its reply: a message counts as sent once ChatGPT has saved it, new chats included, without waiting for the whole reply. So the receipt now rarely quotes the reply. If ChatGPT hasn't saved it within about 10 seconds, it waits for the reply as before.

## 0.5.0

- Start a new Codex session on one of your computers: pick a computer and project folder next to "… start a new task …" in settings, then say "start a new task …". A new Codex Cloud task in a chosen environment works the same way.
- Simpler settings: one Hold to speak dropdown (your Dot, a new ChatGPT chat, or any ChatGPT chat, Codex session or Cloud task), then one row per thing you say and where it goes. Sign-in and connecting computers fold under Account.
- Your Dot stays the default until you choose another destination; with no Dot, messages start a new ChatGPT chat instead of failing.
- Settings show that "… tell my *chat name* to …" sends to the chat or Codex session with those words in its title.
- If starting a session provably fails, it says nothing was sent; if the session may have started or the first message may not have arrived, it says to check before sending again.
