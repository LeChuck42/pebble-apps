// Mistral plugin. Sends the user's messages to Mistral (api.mistral.ai) with their API key and
// reads the answers back. Conversations live on the phone: chat.mistral.ai has no public API.
// Forked from the Grok Bot plugin (coredevices/pebble-apps).
// Phase 0 scaffold: the plugin plumbing is in place; the transport arrives in Phase 1 and the
// conversation store in Phase 2.

var API_URL = "https://api.mistral.ai";
var CHAT_URL = API_URL + "/v1/chat/completions";
var MODELS_URL = API_URL + "/v1/models";
// The user's API key, in secure storage. Never returned from an action or an error message.
var KEY = "mistral.connection.v1";
// Conversations, in plain storage: not secret, and a broken cache must never fail a request.
var CONVERSATIONS_KEY = "mistral.conversations.v1";
var MAX_MESSAGE = 16000;
var MAX_NICKNAME = 40;
// Whole-request budgets, under the host's 20s limit per plugin request.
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
  return new PluginError("PLUGIN_FAILED", error && error.message ? String(error.message) : "Something went wrong.");
}

// Phase 2: the local conversation store, replacing Grok Bot's bot-list cache. Corrupt or
// unexpected storage degrades to an empty list instead of failing the request.
function loadConversations(localStorage) {
  try {
    var raw = localStorage.getItem(CONVERSATIONS_KEY);
    if (!raw) return [];
    var parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(function (c) { return c && c.id && typeof c.title === "string"; });
  } catch (e) {
    return [];
  }
}

function saveConversations(localStorage, conversations) {
  try {
    localStorage.setItem(CONVERSATIONS_KEY, JSON.stringify(conversations));
  } catch (e) { /* never fail a request because the cache would not write */ }
}

function createService(secureCache, fetch, localStorage) {
  function apiKey() {
    return Promise.resolve(secureCache.getItem(KEY)).then(function (key) {
      return key ? String(key) : null;
    });
  }

  // Phase 1: POST CHAT_URL with Authorization: Bearer <key>, history from the store,
  // fast-mode timeout under SEND_BUDGET_MS; returns a receipt, or the answer when it lands.
  function send(request) {
    var message = request && request.message;
    if (typeof message !== "string" || !message || message.length > MAX_MESSAGE) {
      return Promise.reject(new PluginError("BAD_REQUEST", "Invalid message."));
    }
    return apiKey().then(function (key) {
      if (!key) throw new PluginError("NOT_CONFIGURED", "Add your Mistral API key in the plugin's settings.");
      throw new PluginError("NOT_IMPLEMENTED", "Sending arrives in Phase 1.");
    });
  }

  // Phase 1: returns the assistant's latest replies for the conversation, from the store.
  function read(request) {
    return apiKey().then(function (key) {
      if (!key) throw new PluginError("NOT_CONFIGURED", "Add your Mistral API key in the plugin's settings.");
      throw new PluginError("NOT_IMPLEMENTED", "Reading replies arrives in Phase 1.");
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

  function source(request) {
    var item = request && request.item;
    var key = secureCache.getItem(KEY);
    if (item === "configured") {
      return { configured: !!key, name: key ? "Mistral" : null };
    }
    if (item === "chats") {
      var conversations = key ? loadConversations(localStorage) : [];
      return conversations.map(function (c) {
        return { instanceId: c.id, name: c.title };
      });
    }
    throw new PluginError("UNKNOWN_ITEM", "Unknown source item: " + item);
  }

  // Phase 3 ports Grok Bot's full settings flow (default conversation, nicknames, reconnect).
  function config(message) {
    var type = message && message.type;
    if (type === "status") {
      return { configured: !!secureCache.getItem(KEY) };
    }
    if (type === "save_key") {
      var key = message.key;
      if (typeof key !== "string" || !key) throw new PluginError("BAD_REQUEST", "Missing API key.");
      secureCache.setItem(KEY, key.trim());
      return { configured: true };
    }
    if (type === "sign_out") {
      secureCache.removeItem(KEY);
      try { localStorage.removeItem(CONVERSATIONS_KEY); } catch (e) {}
      return { configured: false };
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
      console.error("Mistral settings " + (message && message.type) + " failed: " + safeError(error).code);
      respond({ error: safeError(error).message });
    }
  });
}

if (typeof module !== "undefined") {
  module.exports = { createService: createService, safeError: safeError };
}