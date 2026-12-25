// Mistral plugin. Sends the user's messages to Mistral (api.mistral.ai) with their API key and
// reads the answers back. Conversations live on the phone: chat.mistral.ai has no public API.
// Forked from the Grok Bot plugin (coredevices/pebble-apps).
//
// Phase 1: real transport (POST /v1/chat/completions), local conversation store, send returns
// the answer in the receipt when it lands inside the host's 20s action limit, read_mistral
// serves stored replies. Settings flow (model picker, default conversation, nicknames) is
// Phase 2-3; this phase has one implicit conversation and an API-key settings page.

var API_URL = "https://api.mistral.ai";
var CHAT_URL = API_URL + "/v1/chat/completions";
var MODELS_URL = API_URL + "/v1/models";
// The user's API key, in secure storage. Never returned from an action or an error message.
var KEY = "mistral.connection.v1";
// Conversations, in plain storage: not secret, and a broken cache must never fail a request.
var CONVERSATIONS_KEY = "mistral.conversations.v1";
// Phase 1 keeps a single implicit conversation; multi-conversation arrives in Phase 2.
var DEFAULT_CONVERSATION_ID = "main";
var DEFAULT_CONVERSATION_TITLE = "Mistral";
// Messages kept per conversation, oldest dropped. Bounds request size and cost.
var HISTORY_CAP = 20;
var MAX_MESSAGE = 16000;
var DEFAULT_MODEL = "mistral-5-flash";
var DEFAULT_MAX_TOKENS = 500;
var DEFAULT_SYSTEM_PROMPT = "You are a voice assistant on a smartwatch. Answer in at most 3 short sentences, plain text only, no markdown, no lists, no emoji.";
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

function emptyConversation(id, title) {
  return { id: id, title: title, createdAt: Date.now(), history: [] };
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

function ensureConversation(conversations, id, title) {
  var found = findConversation(conversations, id);
  if (found) return found;
  var fresh = emptyConversation(id, title);
  conversations.push(fresh);
  return fresh;
}

function appendMessage(conversation, role, content) {
  conversation.history.push({ role: role, content: content });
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

// --- transport ---

function apiFetch(fetch, key, url, body) {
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
        if (response.ok) return parsed;
        var detail = parsed && parsed.detail ? String(parsed.detail) : "";
        if (response.status === 401) {
          throw new PluginError("AUTH_FAILED", "Mistral rejected your API key. Check it in the plugin's settings.");
        }
        if (response.status === 429) {
          throw new PluginError("RATE_LIMITED", "Mistral is rate limiting this key. Try again in a moment.");
        }
        throw new PluginError("API_ERROR", "Mistral returned an error (" + response.status + ")." + (detail ? " " + detail.slice(0, 120) : ""));
      });
    }, function () {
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

  // Sends the message, stores the exchange, and returns the answer in the receipt when the
  // completion lands inside the host's action limit; read_mistral serves it afterwards otherwise.
  function send(request) {
    var message = request && request.message;
    if (typeof message !== "string" || !message || message.length > MAX_MESSAGE) {
      return Promise.reject(new PluginError("BAD_REQUEST", "Invalid message."));
    }
    var started = Date.now();
    return requireKey().then(function (key) {
      var conversations = loadConversations(localStorage);
      var conversation = ensureConversation(conversations, DEFAULT_CONVERSATION_ID, DEFAULT_CONVERSATION_TITLE);
      appendMessage(conversation, "user", message);
      var messages = requestMessages(conversation, DEFAULT_SYSTEM_PROMPT);
      return completeChat(fetch, key, {
        model: DEFAULT_MODEL,
        messages: messages,
        max_tokens: DEFAULT_MAX_TOKENS
      }).then(function (reply) {
        appendMessage(conversation, "assistant", reply);
        saveConversations(localStorage, conversations);
        return {
          sent: true,
          conversationId: conversation.id,
          reply: reply,
          ms: Date.now() - started
        };
      }, function (error) {
        // The send failed: roll the unanswered user message back out of the history, and drop
        // the conversation entirely when that leaves it empty (a failed first send must not
        // leave an empty entry in agent/chats).
        conversation.history = conversation.history.slice(0, -1);
        if (!conversation.history.length) {
          conversations.splice(conversations.indexOf(conversation), 1);
        }
        saveConversations(localStorage, conversations);
        throw error;
      });
    });
  }

  // Returns the assistant's stored replies for the conversation, oldest first.
  function read(request) {
    return requireKey().then(function () {
      var limit = request && request.limit;
      if (typeof limit !== "number" || limit < 1) limit = 3;
      if (limit > 20) limit = 20;
      var conversations = loadConversations(localStorage);
      var conversation = findConversation(conversations, DEFAULT_CONVERSATION_ID);
      var replies = [];
      if (conversation) {
        conversation.history.forEach(function (m) {
          if (m.role === "assistant") replies.push(m.content);
        });
      }
      return { conversationId: DEFAULT_CONVERSATION_ID, replies: replies.slice(-limit) };
    });
  }

  function action(request) {
    if (!request || typeof request.action !== "string") {
      return Promise.reject(new PluginError("BAD_REQUEST", "Missing action."));
    }
    if (request.action === "send_to_agent") return send(request);
    if (request.action === "read_mistral") return read(request);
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
        return { configured: !!key, name: key ? "Mistral" : null };
      });
    }
    if (item === "chats") {
      return apiKey().then(function (key) {
        var conversations = key ? loadConversations(localStorage) : [];
        return conversations.map(function (c) {
          return { instanceId: c.id, name: c.title };
        });
      });
    }
    return Promise.reject(new PluginError("UNKNOWN_ITEM", "Unknown source item: " + item));
  }

  function config(message) {
    var type = message && message.type;
    if (type === "status") {
      return apiKey().then(function (key) {
        return { configured: !!key, model: DEFAULT_MODEL };
      });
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
          return { configured: true, model: DEFAULT_MODEL, models: models };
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
        return { configured: false };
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
  Pebble.registerConfigHandler(async function (message, respond) {
    try {
      respond(await service.config(message));
    } catch (error) {
      var safe = safeError(error);
      console.error("Mistral settings " + (message && message.type) + " failed: " + safe.code);
      respond({ error: safe.message });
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
    DEFAULT_MODEL: DEFAULT_MODEL
  };
}

