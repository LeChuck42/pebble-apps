// Mistral plugin. Sends the user's messages to Mistral (api.mistral.ai) with their API key and
// reads the answers back. Conversations live on the phone: chat.mistral.ai has no public API.
// Forked from the Grok Bot plugin (coredevices/pebble-apps).
//
// Phase 2: multiple conversations. chat_id resolves exact id > exact title > unique partial
// title (grok-bot's targetBot pattern); "new" (or the spoken "start a new chat ...") creates a
// fresh conversation; without a chat_id the default conversation from settings, else the most
// recently used one, answers. Settings manage conversations: rename, default, delete, create.
//
// Phase 3: model, system prompt and max_tokens are settings too, in one plain-storage record;
// the model is validated live against /v1/models before it is saved, and every send and the
// settings test message use all three.
//
// 0.4.1: settings can also show a conversation's transcript (get_transcript), read-only.
//
// Host contract (per the plugin guide and grok-bot/claude):
// - actions are invoked with { action, args }; the receipt's "text" is what the watch shows.
// - source handlers answer { validUntilMs, instances: [{ instanceId, properties: {<shape>: ...}}] }.
// - console.log lines surface in `pebble logs` (and the phone app's developer logs).

var API_URL = "https://api.mistral.ai";
var CHAT_URL = API_URL + "/v1/chat/completions";
var MODELS_URL = API_URL + "/v1/models";
// The user's API key, in secure storage. Never returned from an action or an error message.
var KEY = "mistral.connection.v1";
// Conversations, in plain storage: not secret, and a broken cache must never fail a request.
var CONVERSATIONS_KEY = "mistral.conversations.v1";
// The default conversation's id, in plain storage; cleared when the conversation disappears.
var DEFAULT_KEY = "mistral.default.v1";
// The Phase 1 implicit conversation, kept as the first one's id for continuity.
var DEFAULT_CONVERSATION_ID = "main";
var DEFAULT_CONVERSATION_TITLE = "Mistral";
// The magic chat_id that starts a new conversation, and the prefix of generated ids.
var NEW_ID = "new";
var NEW_PREFIX = "c";
// Messages kept per conversation, oldest dropped. Bounds request size and cost.
var HISTORY_CAP = 20;
var MAX_MESSAGE = 16000;
var MAX_TITLE = 60;
// A conversation's name in a receipt is cut at a word boundary past this, so the prefix stays
// shorter than the reply on the watch's small screen.
var PREFIX_NAME_CAP = 16;
var DEFAULT_MODEL = "mistral-5-flash";
var DEFAULT_MAX_TOKENS = 500;
var DEFAULT_SYSTEM_PROMPT = "You are a voice assistant on a smartwatch. Answer in at most 3 short sentences, plain text only, no markdown, no lists, no emoji.";
// Phase 3 settings, one plain-storage record: none of it is secret, and corrupt or missing
// storage degrades to these defaults rather than failing a request.
var SETTINGS_KEY = "mistral.settings.v1";
var MAX_SYSTEM_PROMPT = 500;
var MIN_MAX_TOKENS = 50;
var MAX_MAX_TOKENS = 1000;
// The settings page's test message: one word, so the round trip is quick and the outcome obvious.
var TEST_MESSAGE = "Reply with the single word: ready.";
// Whole-request budgets, under the host's 20s limit per plugin request. Measured completion
// latency at max_tokens=500: 0.8-1.4s typical, ~9s worst case.
var SEND_BUDGET_MS = 19000;
var READ_BUDGET_MS = 18000;

class PluginError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function safeError(error) {
  if (error instanceof PluginError) return error;
  var message = error && error.message ? String(error.message) : "";
  // Never echo anything that could contain the request headers (and so the key).
  if (message) message = message.replace(/(Bearer|authorization)[^\s]*/gi, "$1");
  return new PluginError("PLUGIN_FAILED", "Something went wrong. Try again shortly.");
}

// --- conversation store ---

// Strictly increasing, so conversations created in the same millisecond (or in tests) still get
// distinct ids and a stable most-recent-first order. Purely a monotonicity guard, not state.
var lastStamp = 0;
function nowStamp() {
  var t = Date.now();
  if (t <= lastStamp) t = lastStamp + 1;
  lastStamp = t;
  return t;
}

function emptyConversation(id, title) {
  var stamp = nowStamp();
  return { id: id, title: title, createdAt: stamp, updatedAt: stamp, history: [] };
}

// Corrupt or unexpected storage degrades to an empty list instead of failing the request.
function loadConversations(localStorage) {
  try {
    var raw = localStorage.getItem(CONVERSATIONS_KEY);
    if (!raw) return [];
    var parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(function (c) {
      return c && typeof c.id === "string" && typeof c.title === "string" && Array.isArray(c.history);
    }).map(function (c) {
      return {
        id: c.id,
        title: c.title,
        createdAt: typeof c.createdAt === "number" ? c.createdAt : 0,
        updatedAt: typeof c.updatedAt === "number" ? c.updatedAt : (typeof c.createdAt === "number" ? c.createdAt : 0),
        history: c.history.filter(function (m) {
          return m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string";
        })
      };
    });
  } catch (e) {
    return [];
  }
}

function saveConversations(localStorage, conversations) {
  try {
    localStorage.setItem(CONVERSATIONS_KEY, JSON.stringify(conversations));
  } catch (e) { /* never fail a request because the cache would not write */ }
}

function findConversation(conversations, id) {
  for (var i = 0; i < conversations.length; i++) {
    if (conversations[i].id === id) return conversations[i];
  }
  return null;
}

function loadDefaultId(localStorage) {
  try {
    return localStorage.getItem(DEFAULT_KEY) || null;
  } catch (e) {
    return null;
  }
}

function saveDefaultId(localStorage, id) {
  try {
    if (id) localStorage.setItem(DEFAULT_KEY, id);
    else localStorage.removeItem(DEFAULT_KEY);
  } catch (e) { /* a default that won't persist just falls back to the latest */ }
}

// Titles name one conversation, like grok-bot's nicknames: a new one with a taken name gets a
// numbered suffix instead of creating an ambiguity the resolver would have to refuse.
function uniqueTitle(conversations, title) {
  var taken = function (t) {
    return conversations.some(function (c) { return c.title.toLowerCase() === t.toLowerCase(); });
  };
  if (!taken(title)) return title;
  for (var n = 2; n < 100; n++) {
    var candidate = title + " " + n;
    if (!taken(candidate)) return candidate;
  }
  return title + " " + Date.now().toString(36);
}

function createConversation(conversations, id, title) {
  var fresh = emptyConversation(id || NEW_PREFIX + nowStamp().toString(36), uniqueTitle(conversations, title || "New chat"));
  conversations.push(fresh);
  return fresh;
}

// A new conversation is titled by its first message, like chat apps do, cut at a word boundary.
function titleFromMessage(message) {
  var t = String(message).replace(/\s+/g, " ").trim();
  if (t.length > 40) t = t.slice(0, 40).replace(/\s+\S*$/, "");
  return t || "New chat";
}

// The label shown before a reply, so the watch names the conversation that answered. The
// built-in title stays plain "Mistral" (Phase 1's verified look, and never "Mistral [Mistral]");
// any other name is bracketed and cut at a word boundary to PREFIX_NAME_CAP.
function chatLabel(title) {
  if (title === DEFAULT_CONVERSATION_TITLE) return DEFAULT_CONVERSATION_TITLE;
  var name = String(title);
  if (name.length > PREFIX_NAME_CAP) {
    name = name.slice(0, PREFIX_NAME_CAP + 1).replace(/\s+\S*$/, "");
    if (name.length > PREFIX_NAME_CAP) name = name.slice(0, PREFIX_NAME_CAP);
    name = name.trim() + "…";
  }
  return DEFAULT_CONVERSATION_TITLE + " [" + name + "]";
}

function appendMessage(conversation, role, content) {
  conversation.history.push({ role: role, content: content });
  conversation.updatedAt = nowStamp();
  while (conversation.history.length > HISTORY_CAP) conversation.history.shift();
}

// The host gives plugins no timers, so a slow completion can be killed at the 20s limit after the
// user message was already stored. Merging consecutive same-role messages keeps the next send valid.
function requestMessages(conversation, systemPrompt) {
  var out = [];
  if (systemPrompt) out.push({ role: "system", content: systemPrompt });
  for (var i = 0; i < conversation.history.length; i++) {
    var m = conversation.history[i];
    var last = out[out.length - 1];
    if (last && last.role === m.role) last.content += "\n\n" + m.content;
    else out.push({ role: m.role, content: m.content });
  }
  return out;
}

// --- chat_id resolution (grok-bot's targetBot pattern) ---

// chat_id is a conversation id from agent/chats, its title, or a unique part of its title.
function resolveConversation(conversations, chatId) {
  var query = String(chatId).trim();
  var byId = findConversation(conversations, query);
  if (byId) return byId;
  var q = query.toLowerCase();
  var exact = conversations.filter(function (c) { return c.title.toLowerCase() === q; });
  if (exact.length) return exact[0];
  var partial = conversations.filter(function (c) { return c.title.toLowerCase().indexOf(q) >= 0; });
  if (partial.length === 1) return partial[0];
  var said = query.slice(0, 60).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ");
  throw new PluginError("INVALID_ARGS", partial.length
    ? "Several conversations match \u201c" + said + "\u201d. Use the exact title or the id from agent/chats."
    : "No conversation matches \u201c" + said + "\u201d. Choose one from agent/chats or in settings.");
}

// Without a chat_id: the default conversation from settings, else the most recently used one.
function defaultConversation(conversations, preferredId) {
  if (preferredId) {
    var found = findConversation(conversations, preferredId);
    if (found) return found;
  }
  var latest = null;
  conversations.forEach(function (c) {
    if (!latest || (c.updatedAt || 0) > (latest.updatedAt || 0)) latest = c;
  });
  return latest;
}

// --- spoken forms, parsed only when the host passed no chat_id (grok-bot/claude pattern) ---

// "start a new chat: <prompt>" (or "new conversation ...") spoken as the message itself.
var START_NEW = /^\s*(?:please\s+)?(?:start\s+)?(?:a\s+)?new\s+(?:mistral\s+)?(?:chat|conversation|session)\b[\s:,.-]*/i;
function parseStartNew(message) {
  var match = START_NEW.exec(message);
  var prompt = match ? message.slice(match[0].length).trim() : "";
  return prompt ? { prompt: prompt } : null;
}

// "tell [the] [mistral] <name> chat to <prompt>" (or "... chat: <prompt>"), when the host didn't
// pick a chat_id. "to", ":" or "," must follow the noun, so "ask about the login chat bug" stays a
// message; only the start is searched and the name is capped, so a long message can't be slow.
var TELL_CHAT = /^\s*(?:please\s+)?(?:tell|ask)\s+(?:the\s+)?(?:mistral\s+)?(\S[^\n]{0,59}?)\s+(?:chat|conversation|session)(?:\s+to\s+|\s*[:,]\s*)/i;
// Names that are not a destination: the words the regex could peel off, and the creation word.
var NOT_A_NAME = ["the", "new", "mistral", "chat", "conversation", "session"];
function parseTellChat(message) {
  var match = TELL_CHAT.exec(message.slice(0, 200));
  var name = match ? match[1].trim() : "", prompt = match ? message.slice(match[0].length).trim() : "";
  return prompt && NOT_A_NAME.indexOf(name.toLowerCase()) < 0 ? { name: name, prompt: prompt } : null;
}

// The same request without the "chat" noun: "tell cat, what did we talk about" or
// "ask cat what we talked about". Parsed alone this is too greedy to trust ("tell me a joke",
// "ask about the login chat bug" are plain messages), so send() routes on it only when the
// name matches exactly one conversation; anything else stays a message for the default.
var TELL_LOOSE = /^\s*(?:please\s+)?(?:tell|ask)\s+(?:the\s+)?(\S[\s\S]*)$/i;
var LOOSE_SPLIT = /^(.{0,60}?)\s*(?:,|:|\s+to\s+|\s+that\s+|\s+about\s+|\s+for\s+)\s*(\S[\s\S]*)$/i;

function parseTellChatLoose(message) {
  var head = TELL_LOOSE.exec(message);
  if (!head) return null;
  var rest = head[1];
  var split = LOOSE_SPLIT.exec(rest);
  var name, prompt;
  if (split) { name = split[1]; prompt = split[2]; }
  else {
    // No separator: "tell cat what we did" splits on the first word.
    var words = rest.split(/\s+/);
    if (words.length < 2) return null;
    name = words[0];
    prompt = words.slice(1).join(" ");
  }
  name = name.trim();
  prompt = prompt.trim();
  if (!name || !prompt) return null;
  if (NOT_A_NAME.indexOf(name.toLowerCase()) >= 0) return null;
  return { name: name, prompt: prompt };
}

// Resolves the loose form's name: an exact title wins, then a unique partial. Unlike
// resolveConversation, no match returns null (the words were probably not a name at all);
// several matches are still refused rather than guessed at, like every other resolution.
function resolveSpokenName(conversations, name) {
  var q = String(name).trim().toLowerCase();
  if (!q) return null;
  var exact = conversations.filter(function (c) { return c.title.toLowerCase() === q; });
  if (exact.length) return exact[0];
  var partial = conversations.filter(function (c) { return c.title.toLowerCase().indexOf(q) >= 0; });
  if (partial.length === 1) return partial[0];
  if (partial.length > 1) {
    var said = String(name).slice(0, 60).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ");
    throw new PluginError("INVALID_ARGS", "Several conversations match \u201c" + said + "\u201d. Use the exact title, or say \u201cchat\u201d after the name.");
  }
  return null;
}

// --- model settings store (Phase 3) ---

// Model, system prompt and max_tokens, one record. Like the conversation store, corrupt
// storage degrades to the defaults; a stored out-of-range max_tokens is clamped on load.
function loadSettings(store) {
  var out = { model: DEFAULT_MODEL, systemPrompt: DEFAULT_SYSTEM_PROMPT, maxTokens: DEFAULT_MAX_TOKENS };
  try {
    var raw = store.getItem(SETTINGS_KEY);
    if (!raw) return out;
    var parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      if (typeof parsed.model === "string" && parsed.model.trim()) out.model = parsed.model.trim();
      if (typeof parsed.systemPrompt === "string" && parsed.systemPrompt.trim()) out.systemPrompt = parsed.systemPrompt;
      if (typeof parsed.maxTokens === "number" && isFinite(parsed.maxTokens)) {
        var n = Math.round(parsed.maxTokens);
        if (n < MIN_MAX_TOKENS) n = MIN_MAX_TOKENS;
        if (n > MAX_MAX_TOKENS) n = MAX_MAX_TOKENS;
        out.maxTokens = n;
      }
    }
  } catch (e) {}
  return out;
}

function saveSettings(store, settings) {
  try { store.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch (e) {}
}

// /v1/models lists everything the key can touch; only chat-capable ids belong in a picker.
// Embeddings, moderation, OCR, the Voxtral audio family (speech and TTS ids carry no "tts")
// and fill-in-the-middle code models are not chat models.
function chatModels(ids) {
  return ids.filter(function (id) {
    return !/(embed|moderation|ocr|tts|asr|transcri|fim|voxtral)/i.test(id);
  });
}

// --- transport ---

// Logs carry paths, statuses, byte counts and timings only: never the key, never message text.
function apiFetch(fetch, key, url, body) {
  var started = Date.now();
  var path = url.replace(/^https:\/\/[^/]+/, "");
  var options = {
    method: body ? "POST" : "GET",
    headers: {
      "Authorization": "Bearer " + key,
      "Content-Type": "application/json"
    }
  };
  if (body) options.body = JSON.stringify(body);
  return Promise.resolve()
    .then(function () { return fetch(url, options); })
    .then(function (response) {
      return Promise.resolve(response.text ? response.text() : "").then(function (text) {
        var parsed = null;
        if (text) {
          try { parsed = JSON.parse(text); } catch (e) { parsed = null; }
        }
        if (response.ok) {
          console.log("Mistral " + path + ": HTTP " + response.status + ", " + text.length + " bytes, " + (Date.now() - started) + " ms");
          return parsed;
        }
        var detail = parsed && parsed.detail ? String(parsed.detail) : "";
        console.error("Mistral " + path + " failed: HTTP " + response.status + (detail ? " (" + detail.slice(0, 120) + ")" : ""));
        if (response.status === 401) {
          throw new PluginError("AUTH_FAILED", "Mistral rejected your API key. Check it in the plugin's settings.");
        }
        if (response.status === 429) {
          throw new PluginError("RATE_LIMITED", "Mistral is rate limiting this key. Try again in a moment.");
        }
        throw new PluginError("API_ERROR", "Mistral returned an error (" + response.status + ")." + (detail ? " " + detail.slice(0, 120) : ""));
      });
    }, function (e) {
      var what = (e && (e.code || e.name)) || "error";
      console.error("Mistral " + path + " failed: " + what);
      throw new PluginError("NETWORK", "Could not reach Mistral. Check your phone's connection.");
    });
}

// Reasoning models return content as an array of typed parts (thinking + text); older and
// non-reasoning models return a plain string. Take the text parts only.
function messageText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    var out = "";
    for (var i = 0; i < content.length; i++) {
      var part = content[i];
      if (part && part.type === "text" && typeof part.text === "string") out += part.text;
    }
    return out;
  }
  return null;
}

function completeChat(fetch, key, body) {
  return apiFetch(fetch, key, CHAT_URL, body).then(function (data) {
    var content = data && data.choices && data.choices[0] && data.choices[0].message
      ? messageText(data.choices[0].message.content) : null;
    if (content === null || content === "") {
      throw new PluginError("API_ERROR", "Mistral's answer was empty or unreadable. Try again.");
    }
    return content.trim();
  });
}

function listModels(fetch, key) {
  return apiFetch(fetch, key, MODELS_URL).then(function (data) {
    var out = [];
    if (data && Array.isArray(data.data)) {
      data.data.forEach(function (m) {
        if (m && typeof m.id === "string") out.push(m.id);
      });
    }
    return out;
  });
}

// --- service ---

function createService(secureCache, fetch, localStorage) {
  function apiKey() {
    return Promise.resolve(secureCache.getItem(KEY)).then(function (key) {
      return key ? String(key) : null;
    });
  }

  function requireKey() {
    return apiKey().then(function (key) {
      if (!key) throw new PluginError("NOT_CONFIGURED", "Add your Mistral API key in the plugin's settings.");
      return key;
    });
  }

  // Sends the message, stores the exchange, and returns the reply in the receipt's text when the
  // completion lands inside the host's action limit; read_mistral serves it afterwards otherwise.
  // Lengths and timings are logged, never the message or reply text.
  function send(args) {
    var message = args && args.message;
    var chatId = args && args.chat_id;
    if (typeof message !== "string" || !message || message.length > MAX_MESSAGE) {
      return Promise.reject(new PluginError("BAD_REQUEST", "Invalid message."));
    }
    if (chatId !== undefined && chatId !== null && typeof chatId !== "string") {
      return Promise.reject(new PluginError("INVALID_ARGS", "Name a conversation."));
    }
    chatId = chatId ? chatId.trim() : "";
    console.log("Mistral send: message " + message.length + " chars, chat_id " + (chatId ? "set" : "none"));
    var started = Date.now();
    return requireKey().then(function (key) {
      var conversations = loadConversations(localStorage);
      // Spoken forms, only when the host didn't pass a chat_id: "start a new chat ..." and
      // "tell the <name> chat to ..." went to the default conversation with the whole sentence
      // in grok-bot until these were parsed out (MOB lessons ported from grok-bot/claude).
      if (!chatId) {
        var spokenNew = parseStartNew(message);
        if (spokenNew) { chatId = NEW_ID; message = spokenNew.prompt; }
        else {
          var spokenNamed = parseTellChat(message);
          if (spokenNamed) { chatId = spokenNamed.name; message = spokenNamed.prompt; }
          else {
            var loose = parseTellChatLoose(message);
            if (loose) {
              var spokenTarget = resolveSpokenName(conversations, loose.name);
              if (spokenTarget) { chatId = spokenTarget.id; message = loose.prompt; }
              // No match: the words were not a name. The whole message goes to the default
              // conversation, exactly as before this form existed.
            }
          }
        }
      }
      var isNew = false, conversation;
      if (chatId === NEW_ID) {
        conversation = createConversation(conversations, null, titleFromMessage(message));
        isNew = true;
      } else if (chatId) {
        conversation = resolveConversation(conversations, chatId);
      } else {
        conversation = defaultConversation(conversations, loadDefaultId(localStorage));
        if (!conversation) {
          // The implicit first conversation keeps the Phase 1 name; conversations started with
          // "new" take their title from the first message, like chat apps do.
          conversation = createConversation(conversations, DEFAULT_CONVERSATION_ID, DEFAULT_CONVERSATION_TITLE);
          isNew = true;
        }
      }
      appendMessage(conversation, "user", message);
      var settings = loadSettings(localStorage);
      var messages = requestMessages(conversation, settings.systemPrompt);
      return completeChat(fetch, key, {
        model: settings.model,
        messages: messages,
        max_tokens: settings.maxTokens
      }).then(function (reply) {
        appendMessage(conversation, "assistant", reply);
        saveConversations(localStorage, conversations);
        console.log("Mistral send: reply " + reply.length + " chars after " + (Date.now() - started) + " ms");
        // The receipt the host contract expects: "text" is what the watch shows or speaks,
        // "semanticResult" the structured MESSAGE_SENT record grok-bot and claude also emit.
        var receipt = {
          text: chatLabel(conversation.title) + ": " + reply,
          semanticResult: JSON.stringify({
            type: "MESSAGE_SENT",
            recipientName: conversation.title,
            text: message,
            contactId: conversation.id
          }),
          sent: true,
          conversationId: conversation.id,
          reply: reply,
          ms: Date.now() - started
        };
        // A new conversation changed the agent/chats list, so its subscriptions re-read.
        if (isNew) receipt.refreshed = ["agent/chats"];
        return receipt;
      }, function (error) {
        // The send failed: roll the unanswered user message back out of the history. A
        // conversation this send created is dropped again, so a failed first send leaves no
        // empty entry in agent/chats; one the user made in settings survives to be retried.
        conversation.history = conversation.history.slice(0, -1);
        if (!conversation.history.length && isNew) {
          conversations.splice(conversations.indexOf(conversation), 1);
        }
        saveConversations(localStorage, conversations);
        throw error;
      });
    });
  }

  // Returns the conversation's stored replies, oldest first, in the host's result shape:
  // "text" is what the watch shows or speaks.
  function read(args) {
    var limit = args && args.limit;
    var chatId = args && args.chat_id;
    if (chatId !== undefined && chatId !== null && typeof chatId !== "string") {
      return Promise.reject(new PluginError("INVALID_ARGS", "Name a conversation."));
    }
    return requireKey().then(function () {
      if (typeof limit !== "number" || limit < 1) limit = 3;
      if (limit > 20) limit = 20;
      var conversations = loadConversations(localStorage);
      var conversation = null;
      if (chatId && chatId.trim()) conversation = resolveConversation(conversations, chatId);
      else conversation = defaultConversation(conversations, loadDefaultId(localStorage));
      var replies = [];
      if (conversation) {
        conversation.history.forEach(function (m) {
          if (m.role === "assistant") replies.push(m.content);
        });
      }
      var tail = replies.slice(-limit);
      console.log("Mistral read: " + tail.length + " repl" + (tail.length === 1 ? "y" : "ies") + " of " + replies.length);
      return {
        text: tail.length ? chatLabel(conversation.title) + ": " + tail.join("\n\n") : "Mistral has no replies yet.",
        conversationId: conversation ? conversation.id : null,
        replies: tail
      };
    });
  }

  function action(request) {
    if (!request || typeof request.action !== "string") {
      return Promise.reject(new PluginError("BAD_REQUEST", "Missing action."));
    }
    // The host invokes actions with { action, args } (the plugin guide's and grok-bot's shape);
    // a flat request is accepted for direct callers and the unit tests.
    var args = (request.args && typeof request.args === "object") ? request.args : request;
    if (request.action === "send_to_agent") return send(args);
    if (request.action === "read_mistral") return read(args);
    return Promise.reject(new PluginError("UNKNOWN_ACTION", "Unknown action: " + request.action));
  }

  // The host's Pebble.secureStorage is asynchronous (Promise-returning); grok-bot wraps it in a
  // synchronous cache for exactly this reason. Every read here goes through apiKey(), which
  // resolves both Promise-returning and synchronous storage, so a pending read can never be
  // mistaken for a stored key.
  function source(request) {
    var item = request && request.item;
    if (item === "configured") {
      return apiKey().then(function (key) {
        // The instances shape the host checks against the manifest; a missing or malformed
        // property is dropped, and the guide says Index keys off this boolean.
        return {
          validUntilMs: Date.now() + 60000,
          instances: [{
            instanceId: "mistral",
            properties: {
              name: { shortText: { text: DEFAULT_CONVERSATION_TITLE } },
              configured: {
                boolean: { value: !!key },
                shortText: { text: key ? "Connected" : "Add your API key in settings" }
              }
            }
          }]
        };
      });
    }
    if (item === "chats") {
      return apiKey().then(function (key) {
        var conversations = key ? loadConversations(localStorage) : [];
        return {
          validUntilMs: Date.now() + 900000,
          instances: conversations.map(function (c) {
            return { instanceId: c.id, properties: { name: { shortText: { text: c.title } } } };
          })
        };
      });
    }
    return Promise.reject(new PluginError("UNKNOWN_ITEM", "Unknown source item: " + item));
  }

  // What the settings page shows: the connection state plus the conversation list, most
  // recently used first, with the default already resolved to a live conversation.
  function statusPayload(key) {
    var conversations = key ? loadConversations(localStorage) : [];
    var defaultId = loadDefaultId(localStorage);
    if (defaultId && !findConversation(conversations, defaultId)) defaultId = null;
    var settings = loadSettings(localStorage);
    return {
      configured: !!key,
      model: settings.model,
      systemPrompt: settings.systemPrompt,
      maxTokens: settings.maxTokens,
      defaultId: defaultId,
      conversations: conversations.map(function (c) {
        return { id: c.id, title: c.title, createdAt: c.createdAt, updatedAt: c.updatedAt };
      }).sort(function (a, b) { return (b.updatedAt || 0) - (a.updatedAt || 0); })
    };
  }

  function checkTitle(title) {
    if (typeof title !== "string" || !title.trim()) {
      throw new PluginError("INVALID_ARGS", "Enter a conversation name.");
    }
    title = title.trim();
    if (title.length > MAX_TITLE) {
      throw new PluginError("INVALID_ARGS", "Use a name of at most " + MAX_TITLE + " characters.");
    }
    return title;
  }

  function config(message) {
    var type = message && message.type;
    if (type === "status") {
      return apiKey().then(statusPayload);
    }
    if (type === "save_key") {
      var key = message.key;
      if (typeof key !== "string" || !key) throw new PluginError("BAD_REQUEST", "Missing API key.");
      key = key.trim();
      // Validate before saving: a rejected key never enters storage.
      return listModels(fetch, key).then(function (models) {
        // Await the host's write: with an async secureStorage, the status read that follows
        // must not race an unfinished setItem.
        return Promise.resolve(secureCache.setItem(KEY, key)).then(function () {
          return statusPayload(key);
        });
      }, function (error) {
        // Only an authentication failure means the key itself is bad; rate limits,
        // API errors and network problems pass through with their own codes.
        if (error instanceof PluginError && error.code === "AUTH_FAILED") {
          throw new PluginError("BAD_KEY", "Mistral rejected that API key. Check it and try again.");
        }
        throw error;
      });
    }
    if (type === "sign_out") {
      return Promise.resolve(secureCache.removeItem(KEY)).then(function () {
        try { localStorage.removeItem(CONVERSATIONS_KEY); } catch (e) {}
        saveDefaultId(localStorage, null);
        return statusPayload(null);
      });
    }
    if (type === "test") {
      // The settings page's on-watch request/response log: one real round trip whose outcome
      // (reply or error, with timing) is shown right in the page.
      return requireKey().then(function (key) {
        var settings = loadSettings(localStorage);
        var started = Date.now();
        return completeChat(fetch, key, {
          model: settings.model,
          messages: [
            { role: "system", content: settings.systemPrompt },
            { role: "user", content: TEST_MESSAGE }
          ],
          max_tokens: settings.maxTokens
        }).then(function (reply) {
          return { ok: true, reply: reply, ms: Date.now() - started, model: settings.model };
        });
      });
    }
    // Phase 3 settings: the model picker (validated live against /v1/models, like the key
    // itself), the system prompt and max_tokens. An invalid value never enters storage.
    if (type === "models") {
      return requireKey().then(function (key) {
        return listModels(fetch, key).then(function (models) {
          return { ok: true, models: chatModels(models) };
        });
      });
    }
    if (type === "set_model") {
      return requireKey().then(function (key) {
        var model = message.model;
        if (typeof model !== "string" || !model.trim()) throw new PluginError("INVALID_ARGS", "Pick a model.");
        model = model.trim();
        return listModels(fetch, key).then(function (models) {
          // Only chat-capable ids are storable: a TTS or embeddings model would exist for the
          // key but break every later chat completion.
          var pickable = chatModels(models);
          if (pickable.indexOf(model) < 0) {
            throw new PluginError("INVALID_ARGS", "\u201c" + model + "\u201d is not an available chat model. Pick one from the list.");
          }
          var settings = loadSettings(localStorage);
          settings.model = model;
          saveSettings(localStorage, settings);
          return statusPayload(key);
        });
      });
    }
    if (type === "set_system_prompt") {
      return requireKey().then(function (key) {
        var prompt = message.systemPrompt === undefined || message.systemPrompt === null ? "" : String(message.systemPrompt);
        prompt = prompt.trim();
        if (prompt.length > MAX_SYSTEM_PROMPT) {
          throw new PluginError("INVALID_ARGS", "Use a system prompt of at most " + MAX_SYSTEM_PROMPT + " characters.");
        }
        var settings = loadSettings(localStorage);
        // Empty restores the built-in short-answer prompt: on a watch, an unconstrained
        // model produces long markdown replies the screen cannot show.
        settings.systemPrompt = prompt || DEFAULT_SYSTEM_PROMPT;
        saveSettings(localStorage, settings);
        return statusPayload(key);
      });
    }
    if (type === "set_max_tokens") {
      return requireKey().then(function (key) {
        var n = message.maxTokens;
        if (typeof n !== "number" || !isFinite(n) || Math.round(n) !== n || n < MIN_MAX_TOKENS || n > MAX_MAX_TOKENS) {
          throw new PluginError("INVALID_ARGS", "Enter a whole number between " + MIN_MAX_TOKENS + " and " + MAX_MAX_TOKENS + ".");
        }
        var settings = loadSettings(localStorage);
        settings.maxTokens = n;
        saveSettings(localStorage, settings);
        return statusPayload(key);
      });
    }
    // 0.4.1 transcript viewer: a read-only copy of the stored history, the only place a
    // conversation can be re-read off the watch. Purely local: no network, no storage write.
    if (type === "get_transcript") {
      return requireKey().then(function () {
        var conversations = loadConversations(localStorage);
        var target = findConversation(conversations, message.id);
        if (!target) throw new PluginError("INVALID_ARGS", "That conversation no longer exists. Reopen these settings.");
        return {
          ok: true,
          title: target.title,
          updatedAt: target.updatedAt,
          messages: target.history.map(function (m) {
            return { role: m.role, content: m.content };
          })
        };
      });
    }
    // Conversation management from settings: create, rename, pick the default, delete.
    if (type === "create_conversation" || type === "rename" || type === "set_default" || type === "delete_conversation") {
      return requireKey().then(function (key) {
        var conversations = loadConversations(localStorage);
        if (type === "create_conversation") {
          var title = message.title === undefined || message.title === null ? "New chat" : checkTitle(message.title);
          createConversation(conversations, null, title);
        } else {
          var target = findConversation(conversations, message.id);
          if (!target) throw new PluginError("INVALID_ARGS", "That conversation no longer exists. Reopen these settings.");
          if (type === "rename") {
            var renamed = checkTitle(message.title);
            // A title names one conversation, like grok-bot's nicknames; a taken name is refused
            // rather than creating an ambiguity the resolver would have to guess around.
            var clash = conversations.some(function (c) {
              return c !== target && c.title.toLowerCase() === renamed.toLowerCase();
            });
            if (clash) throw new PluginError("INVALID_ARGS", "\u201c" + renamed + "\u201d is already another conversation\u2019s name. Choose another.");
            target.title = renamed;
          } else if (type === "set_default") {
            saveDefaultId(localStorage, target.id);
          } else {
            conversations.splice(conversations.indexOf(target), 1);
            if (loadDefaultId(localStorage) === target.id) saveDefaultId(localStorage, null);
          }
        }
        saveConversations(localStorage, conversations);
        return statusPayload(key);
      });
    }
    throw new PluginError("UNKNOWN_CONFIG", "Unknown settings request: " + type);
  }

  return { action: action, source: source, config: config };
}

if (typeof Pebble !== "undefined") {
  var service = createService(Pebble.secureStorage, fetch, localStorage);
  Pebble.registerActionHandler(async function (request, respond) {
    try {
      respond.ok(await service.action(request));
    } catch (error) {
      var safe = safeError(error);
      console.error("Mistral " + (request && request.action) + " failed: " + safe.code);
      respond.error(safe.code, safe.message);
    }
  });
  Pebble.registerSourceHandler(async function (request, respond) {
    try {
      respond.data(await service.source(request));
    } catch (error) {
      var safe = safeError(error);
      console.error("Mistral source " + (request && request.item) + " failed: " + safe.code);
      respond.error(safe.code, safe.message);
    }
  });
  // Settings changes that alter the conversation list (or access to it) tell the host to re-read
  // agent/chats subscriptions; sends do the same through the receipt's "refreshed" field.
  var CHATS_CHANGING = { save_key: true, sign_out: true, create_conversation: true, rename: true, set_default: true, delete_conversation: true };
  Pebble.registerConfigHandler(async function (message, respond) {
    try {
      respond(await service.config(message));
      if (message && CHATS_CHANGING[message.type] && typeof Pebble.refreshSources === "function") {
        Pebble.refreshSources(["agent/chats"]);
      }
    } catch (error) {
      var safe = safeError(error);
      console.error("Mistral settings " + (message && message.type) + " failed: " + safe.code);
      respond({ error: safe.message, code: safe.code });
    }
  });
}

if (typeof module !== "undefined") {
  module.exports = {
    createService: createService,
    safeError: safeError,
    loadConversations: loadConversations,
    requestMessages: requestMessages,
    completeChat: completeChat,
    listModels: listModels,
    loadSettings: loadSettings,
    chatModels: chatModels,
    resolveConversation: resolveConversation,
    defaultConversation: defaultConversation,
    parseStartNew: parseStartNew,
    parseTellChat: parseTellChat,
    parseTellChatLoose: parseTellChatLoose,
    resolveSpokenName: resolveSpokenName,
    titleFromMessage: titleFromMessage,
    chatLabel: chatLabel,
    PREFIX_NAME_CAP: PREFIX_NAME_CAP,
    DEFAULT_MODEL: DEFAULT_MODEL,
    NEW_ID: NEW_ID
  };
}
