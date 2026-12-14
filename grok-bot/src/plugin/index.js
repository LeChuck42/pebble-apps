// Grok Bot plugin. Talks to the user's Grok Bot over the same private HTTPS API the Grok Bot apps
// use: a Cursor access token (from the browser sign-in) asks Cursor's backend where the user's box
// is, lists and reads bots with `POST {gatewayUrl}/api/<method>` on that box, and sends through
// Cursor's GrokBotService/SendGrokBotUserMessage.
// Unofficial and undocumented: method names and shapes come from the Grok Bot client.

var KEY = "grokbot.connection.v1";
// Last bot list for agent/chats, in plain storage: it isn't secret and must never fail a request.
var BOTS_KEY = "grokbot.bots.v1";
var BOTS_TTL_MS = 5 * 60 * 1000;
var POLL_URL = "https://api2.cursor.sh/auth/poll";
var ENSURE_URL = "https://api2.cursor.sh/aiserver.v1.GrokBotService/EnsureSandBox";
var SEND_URL = "https://api2.cursor.sh/aiserver.v1.GrokBotService/SendGrokBotUserMessage";
// The Grok Bot desktop app version whose request headers apiHeaders() copies.
var CLIENT_VERSION = "1.0.1";
var BOX_URL = /^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)*\.cursorvm\.com$/i;
var MAX_MESSAGE = 16000;
var MAX_NICKNAME = 40;
// Whole-request budgets, under the host's 20s limit per plugin request.
var SEND_BUDGET_MS = 19000;
var READ_BUDGET_MS = 18000;
// The settings page's sign-in milestones, the only step names traceSignIn logs.
var SIGN_IN_STEPS = ["cancelled", "opened", "timeout", "done"];
// Below this much time left, a send is refused rather than risk an unknown delivery. A cold box
// takes ~9s to answer EnsureSandBox and ~10.5s with the bot list; 8000 here refused every such send (MOB-18002).
var SEND_MIN_LEFT_MS = 5000;
var HOSTS = ["cursor.sh", "cursorvm.com"];
// Apps without Pebble.permissions fail a request to a domain the user hasn't allowed the same way
// as a dead network, so there a failed request is all we know.
var PROBES = [["cursor.sh", "https://cursor.sh/"]];
var BLOCKED_KEY = "grok-bot.blocked.v1";

class PluginError extends Error {
  constructor(code, message, status) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function within(deadline, promise) {
  if (deadline - Date.now() <= 0) {
    return Promise.reject(new PluginError("PLUGIN_UNAVAILABLE", "Grok Bot took too long to respond. Try again shortly."));
  }
  return promise;
}

function nonce() {
  return Date.now().toString(36) + "-" + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
}

function cleanHeaders(raw) {
  var out = {};
  if (!raw || typeof raw !== "object") return out;
  Object.keys(raw).forEach(function (name) {
    var value = raw[name];
    if (/^[a-z0-9-]{1,64}$/i.test(name) && typeof value === "string" && value && !/[\r\n]/.test(value))
      out[name.toLowerCase()] = value;
  });
  return out;
}

var BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** The Cursor user a token belongs to (its JWT `sub`), or null when it isn't a readable JWT. */
function tokenUser(token) {
  var part = String(token).split(".")[1];
  if (!part) return null;
  var bits = 0, value = 0, text = "";
  for (var i = 0; i < part.length; i++) {
    var c = BASE64URL.indexOf(part[i]);
    if (c < 0) return null;
    value = ((value << 6) | c) & 0xffffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      text += String.fromCharCode((value >> bits) & 0xff);
    }
  }
  try {
    var sub = JSON.parse(text).sub;
    return typeof sub === "string" && sub ? sub : null;
  } catch (e) {
    return null;
  }
}

/** Text of a bot reply, or null for anything else in the transcript (prompts, tool calls...). */
function replyText(entry) {
  if (!entry || typeof entry !== "object") return null;
  if (entry.kind === "send-message") {
    var m = entry.message;
    var text = m && typeof m === "object" ? m.content : entry.text;
    return typeof text === "string" && text ? text : null;
  }
  if (entry.role === "assistant" && typeof (entry.text || entry.content) === "string") return entry.text || entry.content;
  return null;
}




/** Resolves with the first domain whose request fails, or null once every request has answered. */
function unreachableHost(request) {
  return new Promise(function (resolve) {
    var answered = 0;
    PROBES.forEach(function (probe) {
      Promise.resolve().then(function () { return request(probe[1]); })
        .then(function () { if (++answered === PROBES.length) resolve(null); }, function () { resolve(probe[0]); });
    });
  });
}
/** { host, sure }: the first domain not allowed (sure) or not reachable (not sure), or null. */
async function blockedHost(request, query) {
  if (query === undefined) query = (typeof Pebble !== "undefined" && Pebble.permissions) || null;
  if (query) {
    for (var host of HOSTS) {
      if (await query.query("Internet/" + host) !== "granted") return { host: host, sure: true };
    }
    return null;
  }
  var unreachable = await unreachableHost(request);
  return unreachable && { host: unreachable, sure: false };
}
async function checkReach(storage, request, query) {
  var blocked = await blockedHost(request, query);
  try {
    if (blocked) storage.setItem(BLOCKED_KEY, JSON.stringify(blocked));
    else storage.removeItem(BLOCKED_KEY);
  } catch (e) {}
  return blocked;
}
function lastBlocked(storage) {
  try {
    return JSON.parse(storage.getItem(BLOCKED_KEY)) || null;
  } catch (e) {
    return null;
  }
}
/** The declared domain a NotAllowedError's URL falls under, as { host, sure: true }, or null. */
function notAllowedHost(error) {
  var match = error && error.name === "NotAllowedError" && /^fetch not allowed: https?:\/\/([^/?#:\s]+)/i.exec(String(error.message));
  if (!match) return null;
  var hostname = match[1].toLowerCase();
  for (var host of HOSTS) {
    if (hostname === host || hostname.endsWith("." + host)) return { host: host, sure: true };
  }
  return null;
}
function blockedMessage(blocked) {
  var host = blocked.host;
  return "Grok Bot doesn't have permission to connect to " + host + ". Turn on \"Connect to " + host + "\" in Grok Bot's Permissions" +
    (blocked.sure ? "." : ", or check your internet connection.");
}

function createService(storage, fetch, cache) {
  function load() {
    var raw = storage.getItem(KEY);
    return raw ? JSON.parse(raw) : null;
  }
  function save(value) {
    storage.setItem(KEY, JSON.stringify(value));
  }
  function required() {
    var state = load();
    if (!state) throw new PluginError("AUTH_REQUIRED", "Sign in to Grok Bot in plugin settings.");
    return state;
  }

  // Cache entries belong to one sign-in; connections saved before 0.2.0 have no signIn id.
  function account(state) {
    return state.signIn || "legacy";
  }
  function readCache() {
    try {
      return JSON.parse(cache.getItem(BOTS_KEY));
    } catch (e) {
      return null;
    }
  }
  function cachedBots(state) {
    var entry = readCache();
    return entry && entry.account === account(state) && Array.isArray(entry.bots) ? entry : null;
  }
  /**
   * Drops a list fetched for a sign-in that has since changed (checked against persisted storage,
   * since another session may have signed in again), or older than the cached one.
   */
  async function cacheBots(tag, listedAt, list) {
    try {
      var raw = storage.persisted ? await storage.persisted(KEY) : storage.getItem(KEY);
      if (!raw || account(JSON.parse(raw)) !== tag) return;
      var entry = readCache();
      if (entry && entry.account === tag && entry.listedAt > listedAt) return;
      cache.setItem(BOTS_KEY, JSON.stringify({ account: tag, listedAt: listedAt, bots: list }));
    } catch (e) {}
  }
  function clearBots() {
    try {
      cache.removeItem(BOTS_KEY);
    } catch (e) {}
  }

  // No URLs, host names or token-like strings, so the private box host and tokens never reach logs.
  function redact(text) {
    return String(text || "").replace(/https?:\/\/\S+/gi, "<url>")
      .replace(/\b[\w-]+(\.[\w-]+)+\b/g, "<host>")
      .replace(/[A-Za-z0-9_+/=-]{24,}/g, "<redacted>")
      .replace(/\s+/g, " ").trim()
      .slice(0, 200);
  }

  async function post(url, headers, body, deadline) {
    var text, response;
    var path = url.replace(/^https:\/\/[^/]+/, "");
    try {
      await within(deadline, (async function () {
        response = await fetch(url, { method: "POST", headers: headers, body: JSON.stringify(body || {}) });
        text = await response.text();
      })());
    } catch (e) {
      var what = (e && (e.code || e.name)) || "error";
      var detail = redact(e && e.message);
      console.error("Grok Bot POST " + path + " failed: " + what + (detail ? " (" + detail + ")" : ""));
      throw e;
    }
    if (!response.ok) {
      // Connect's error code and message say why (e.g. an outdated client). Redacted before logging:
      // no URLs, host names or token-like strings. A body that isn't Connect JSON (e.g. the box's
      // edge proxy) is redacted the same way, whole, before it is cut short.
      var reason = String(text || "");
      try {
        var err = JSON.parse(text);
        reason = [err.code, err.message].filter(function (x) { return typeof x === "string"; }).join(": ");
      } catch (e) {}
      reason = redact(reason);
      console.error("Grok Bot POST " + path + " failed: HTTP " + response.status + (reason ? " (" + reason + ")" : ""));
      throw new PluginError("HTTP", "HTTP " + response.status, response.status);
    }
    try {
      return text ? JSON.parse(text) : {};
    } catch (e) {
      throw new PluginError("PLUGIN_UNAVAILABLE", "Grok Bot sent an unreadable response.");
    }
  }

  // ponytail: looks the box up on every request (one extra call, survives box moves and token
  // rotation); cache it in storage if that latency matters.
  // The headers the Grok Bot desktop app sends to Cursor's API (its getSandBackendClientHeaders).
  // Cursor 401s the old 0.20.0 client version this plugin used to claim.
  function apiHeaders(auth) {
    var headers = {
      "content-type": "application/json",
      "connect-protocol-version": "1",
      authorization: "Bearer " + auth.accessToken,
      "user-agent": "Mozilla/5.0 (compatible; android) AppleWebKit/537.36 (KHTML, like Gecko) Sand/" + CLIENT_VERSION + " Safari/537.36",
      "x-cursor-client-type": "sand",
      "x-cursor-client-version": CLIENT_VERSION,
      "x-sand-box-namespace": "prod",
      "x-ghost-mode": "true",
    };
    if (auth.teamId) headers["x-cursor-team-id"] = String(auth.teamId);
    return headers;
  }

  async function box(auth, deadline) {
    var body = await post(ENSURE_URL, apiHeaders(auth), {}, deadline);
    var url = String(body.gatewayUrl || body.gateway_url || "").replace(/\/$/, "");
    var token = body.gatewayToken || body.gateway_token;
    // Names only: which EnsureSandBox fields were set.
    var fields = Object.keys(body).filter(function (k) { return body[k] !== "" && body[k] != null; }).join(",") || "none";
    if (!BOX_URL.test(url) || typeof token !== "string" || !token || /[\r\n]/.test(token)) {
      console.error("Grok Bot EnsureSandBox: no usable box; fields " + fields + "; box URL " + (url ? (BOX_URL.test(url) ? "ok" : "unexpected host") : "missing"));
      throw new PluginError("PLUGIN_UNAVAILABLE", "Your Grok Bot computer is not available. Open Grok Bot to check your plan.");
    }
    var headers = cleanHeaders(body.gatewayHeaders || body.gateway_headers);
    var network = body.anyrunNetworkToken || body.anyrun_network_token || body.networkToken;
    // Boxes without a network token are reached with a port token instead, as the desktop app does
    // (MOB-17409); without either header the box's edge most likely answers 404.
    var port = body.gatewayPortToken || body.gateway_port_token;
    if (!Object.keys(headers).length) {
      if (typeof network === "string" && network) headers = cleanHeaders({ "x-anyrun-network-token": network });
      else if (typeof port === "string") headers = cleanHeaders({ "x-anyrun-port-token": port });
    }
    var sent = Object.keys(headers).join(",") || "none";
    // runState (an enum name) tells a cold box from a slow network; anything else logs as its type.
    var runState = typeof body.runState === "number" || (typeof body.runState === "string" && /^[A-Za-z_]{1,32}$/.test(body.runState))
      ? body.runState : typeof body.runState;
    console.log("Grok Bot box: EnsureSandBox fields " + fields + "; runState " + runState + "; sending " + sent);
    headers["content-type"] = "application/json";
    headers.authorization = "Bearer " + token;
    var call = function (method, args) {
      return post(url + "/api/" + method, headers, args, deadline).catch(function (e) {
        console.error("Grok Bot box /api/" + method + " failed; EnsureSandBox fields " + fields + "; sent " + sent);
        throw e;
      });
    };
    call.host = url.slice("https://".length).toLowerCase();
    return call;
  }

  /** Lists the account's bots, caching them for agent/chats when given the connection. */
  async function bots(call, state) {
    var listedAt = Date.now();
    var data = await call("listAgents", {});
    var raw = Array.isArray(data) ? data : Array.isArray(data.agents) ? data.agents : [];
    var list = raw
      .filter(function (a) { return a && (a.id || a.agentId); })
      .map(function (a) {
        var members = a.memberIds || a.memberAgentIds || [];
        return {
          id: String(a.id || a.agentId),
          name: a.name || a.title || "Untitled bot",
          group: a.isGroup === true || (a.isGroup == null && members.length > 0),
        };
      });
    if (state) await cacheBots(account(state), listedAt, list);
    return list;
  }

  /**
   * Runs [use] on this sign-in's bot list, from the cache while it is fresh: listAgents can be MBs
   * (MOB-18289). A cached list [use] refuses (an unknown or renamed bot) is fetched once more.
   */
  async function withBots(state, deadline, use, call) {
    var cached = cachedBots(state);
    if (cached && Date.now() - cached.listedAt < BOTS_TTL_MS) {
      try {
        return await use(cached.bots);
      } catch (e) {
        if (!(e instanceof PluginError && e.code === "INVALID_ARGS")) throw e;
      }
    }
    return use(await bots(call || await box(state, deadline), state));
  }

  async function tail(call, botId) {
    var data = await call("getAgentTranscriptTail", { id: botId, limit: 60 });
    return Array.isArray(data && data.entries) ? data.entries : [];
  }

  function selectedBot(all, state) {
    var bot = all.find(function (b) { return b.id === state.botId; });
    if (!bot) throw new PluginError("INVALID_ARGS", "The selected Grok Bot is unavailable. Choose a bot in plugin settings.");
    return bot;
  }

  function nickname(state, id) {
    return (state && state.nicknames && state.nicknames[id]) || "";
  }
  /** What the user calls a bot: its nickname when set, else its name. */
  function spoken(state, bot) {
    return nickname(state, bot.id) || bot.name;
  }

  /**
   * chat_id is a bot id from agent/chats, a nickname or a bot name: exact id, then exact nickname,
   * then exact name, then a unique partial nickname or name. With none, the bot chosen in settings.
   */
  function targetBot(all, state, chatId) {
    if (chatId !== undefined && chatId !== null && typeof chatId !== "string")
      throw new PluginError("INVALID_ARGS", "Name a Grok Bot.");
    var query = (chatId || "").trim().toLowerCase();
    if (!query) return selectedBot(all, state);
    var byId = all.find(function (b) { return b.id === chatId.trim(); });
    if (byId) return byId;
    function matching(name) {
      var is = function (text) { return text.toLowerCase() === name; };
      var has = function (text) { return text.toLowerCase().indexOf(name) >= 0; };
      var byNickname = all.filter(function (b) { return is(nickname(state, b.id)); });
      var byName = all.filter(function (b) { return is(b.name); });
      // A bot renamed after the nickname was saved: refuse rather than guess.
      if (byNickname.length && byName.some(function (b) { return byNickname.indexOf(b) < 0; }))
        throw new PluginError("INVALID_ARGS", "\u201c" + name + "\u201d is both a nickname and another bot\u2019s name. Rename one in settings, or use the bot\u2019s id.");
      return byNickname.length ? byNickname : byName.length ? byName
        : all.filter(function (b) { return has(nickname(state, b.id)) || has(b.name); });
    }
    var matches = matching(query);
    // A spoken name carries the product or the noun ("Grok Bot work bot" means "work"): tried only when the
    // full name matches nothing.
    var bare = query.replace(/^grok\s+(?:bot\s+)?/, "").replace(/\s+(?:bot|chat|session)$/, "");
    if (!matches.length && bare && bare !== query) matches = matching(bare);
    if (matches.length === 1) return matches[0];
    // Control characters replaced: the message is logged.
    var said = chatId.trim().slice(0, 60).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ");
    throw new PluginError("INVALID_ARGS", matches.length
      ? "Several Grok Bots match that name. Use the exact nickname, name or id."
      : "No Grok Bot matches \u201c" + said + "\u201d. Choose one from agent/chats.");
  }

  // "tell|ask [the] [grok [bot]] <name> bot|chat|session to|:|, <prompt>" spoken as the message, when the host
  // didn't pick a chat_id. "to", ":" or "," must follow the noun, so "ask about the login bot bug" stays a message;
  // only the start is searched and the name is capped, so a long message can't make the regex slow.
  var TELL_BOT = /^\s*(?:please\s+)?(?:tell|ask)\s+(?:the\s+)?(?:grok\s+(?:bot\s+)?)?(\S[^\n]{0,59}?)\s+(?:bot|chat|session)(?:\s+to\s+|\s*[:,]\s*)/i;
  var NOT_A_NAME = ["the", "new", "grok", "grok bot", "bot"];
  function parseTellBot(message) {
    var match = TELL_BOT.exec(message.slice(0, 200));
    var name = match ? match[1].trim() : "", prompt = match ? message.slice(match[0].length).trim() : "";
    return prompt && NOT_A_NAME.indexOf(name.toLowerCase()) < 0 ? { name: name, prompt: prompt } : null;
  }

  /**
   * Gives bot [id] the nickname [name] (empty clears it). A nickname names one bot, so giving it to
   * another moves it; another bot's id or name is refused because those resolve first.
   */
  function setNickname(state, list, id, name) {
    if (typeof name !== "string" || name.trim().length > MAX_NICKNAME)
      throw new PluginError("INVALID_ARGS", "Use a nickname of at most " + MAX_NICKNAME + " characters.");
    name = name.trim();
    if (!list.some(function (b) { return b.id === id; }))
      throw new PluginError("INVALID_ARGS", "That bot is no longer available. Refresh the list and choose a bot.");
    var clash = list.find(function (b) {
      return b.id !== id && (b.id.toLowerCase() === name.toLowerCase() || b.name.toLowerCase() === name.toLowerCase());
    });
    if (name && clash)
      throw new PluginError("INVALID_ARGS", "“" + name + "” is already another bot’s name. Choose another nickname.");
    var names = state.nicknames || {};
    Object.keys(names).forEach(function (key) {
      if (name && names[key].toLowerCase() === name.toLowerCase()) delete names[key];
    });
    if (name) names[id] = name;
    else delete names[id];
    state.nicknames = names;
  }

  function settings(state, list) {
    if (!state) return { configured: false };
    return {
      configured: true,
      selected: state.botId,
      defaultName: state.botId ? nickname(state, state.botId) || state.botName || "" : "",
      signedInAt: state.signedInAt || null,
      bots: list ? list.map(function (b) {
        return { id: b.id, name: b.name, group: b.group, nickname: nickname(state, b.id) };
      }) : undefined,
    };
  }

  async function connectWith(token, teamId) {
    if (typeof token !== "string" || !token || token.length > 8192 || /[\r\n]/.test(token))
      throw new PluginError("AUTH_REQUIRED", "Grok Bot sign-in returned an invalid session. Please try again.");
    teamId = Number.isSafeInteger(teamId) && teamId > 0 ? teamId : null;
    var call = await box({ accessToken: token, teamId: teamId }, Date.now() + READ_BUDGET_MS);
    var list = await bots(call);
    var account = tokenUser(token) ? "user:" + tokenUser(token) : "box:" + call.host;
    var previous = load();
    // Default and nicknames belong to one account; untagged ones go to the first account to sign in.
    var previousUser = previous && tokenUser(previous.accessToken);
    var previousAccount = previous && (previous.account || (previousUser && "user:" + previousUser));
    if (previousAccount && previousAccount !== account) previous = null;
    var keep = previous && list.some(function (b) { return b.id === previous.botId; });
    var first = list.find(function (b) { return !b.group; }) || list[0];
    var bot = keep ? list.find(function (b) { return b.id === previous.botId; }) : first;
    var nicknames = {};
    if (previous && previous.nicknames)
      list.forEach(function (b) { if (previous.nicknames[b.id]) nicknames[b.id] = previous.nicknames[b.id]; });
    var state = { accessToken: token, teamId: teamId, account: account, signIn: nonce(), signedInAt: Date.now(), nicknames: nicknames,
      botId: bot ? bot.id : null, botName: bot ? bot.name : null };
    save(state);
    clearBots();
    await cacheBots(state.signIn, Date.now(), list);
    return settings(state, list);
  }

  /**
   * Cursor's PKCE login: once the browser side finishes, the poll hands over the access token. One
   * poll per call; the settings page, which has timers, asks again until it does.
   */
  async function pollSignIn(uuid, verifier) {
    if (!/^[0-9a-f-]{36}$/i.test(String(uuid)) || !/^[A-Za-z0-9_-]{43,128}$/.test(String(verifier)))
      throw new PluginError("INVALID_ARGS", "Grok Bot sign-in was not started correctly. Please try again.");
    var url = POLL_URL + "?uuid=" + encodeURIComponent(uuid) + "&verifier=" + encodeURIComponent(verifier);
    var response;
    try {
      response = await fetch(url, { method: "GET" });
    } catch (e) {
      console.error("Grok Bot sign-in poll failed: " + ((e && e.name) || "error"));
      throw e;
    }
    if (response.status !== 200) {
      // 404 means Cursor hasn't tied this login's uuid to a session (yet).
      console.log("Grok Bot sign-in poll: HTTP " + response.status);
      return null;
    }
    var body = await response.json();
    var token = body && typeof body.accessToken === "string" ? body.accessToken : null;
    // Field names only, never values.
    console.log("Grok Bot sign-in poll: HTTP 200, " + (token ? "token" : "no token") + ", fields " + Object.keys(body || {}).sort().join(","));
    return token ? { token: token, teamId: body.selectedTeamId } : null;
  }

  // What the settings page saw during sign-in; never carries a token or the uuid.
  function traceSignIn(message) {
    var step = SIGN_IN_STEPS.indexOf(message.step) >= 0 ? message.step : "unknown";
    console.log("Grok Bot sign-in: " + step + " after " + (Number(message.ms) | 0) + " ms" +
      (message.polls !== undefined ? ", " + (Number(message.polls) | 0) + " polls" : ""));
    return {};
  }

  async function config(message) {
    var deadline = Date.now() + READ_BUDGET_MS;
    switch (message && message.type) {
      case "status":
        return settings(load());
      case "connect":
        return connectWith(message.accessToken);
      case "finishSignIn": {
        var polled;
        try {
          polled = await pollSignIn(message.uuid, message.verifier);
        } catch (e) {
          // Offline or a dropped poll: the settings page asks again until its deadline.
          if (e instanceof PluginError) throw e;
          return { pending: true };
        }
        return polled ? connectWith(polled.token, polled.teamId) : { pending: true };
      }
      case "traceSignIn":
        return traceSignIn(message);
      case "listBots": {
        var current = required();
        if (message.fresh) return settings(current, await bots(await box(current, deadline), current));
        return withBots(current, deadline, function (all) { return settings(current, all); });
      }
      case "selectBot": {
        var s = required();
        return withBots(s, deadline, function (all) {
          var chosen = all.find(function (b) { return b.id === message.id; });
          if (!chosen)
            throw new PluginError("INVALID_ARGS", "That bot is no longer available. Refresh the list and choose a bot.");
          s.botId = chosen.id;
          s.botName = chosen.name;
          save(s);
          return settings(s, all);
        });
      }
      case "saveNickname": {
        var n = required();
        return withBots(n, deadline, function (listed) {
          setNickname(n, listed, message.id, message.nickname);
          save(n);
          return settings(n, listed);
        });
      }
      case "disconnect":
        storage.removeItem(KEY);
        clearBots();
        return settings(null);
      default:
        throw new PluginError("INVALID_ARGS", "Unknown settings request.");
    }
  }

  async function send(args) {
    var started = Date.now();
    var deadline = started + SEND_BUDGET_MS;
    var message = args && args.message;
    // Lengths and timings only, never the text: says where a send that didn't arrive stopped.
    console.log("Grok Bot send: message " + (typeof message === "string" ? message.length + " chars" : typeof message) +
      ", chat_id " + (args && args.chat_id ? "set" : "none"));
    if (typeof message !== "string" || !message.trim() || message.length > MAX_MESSAGE)
      throw new PluginError("INVALID_ARGS", "Provide a message between 1 and 16,000 characters.");
    var state = required();
    var chatId = args.chat_id;
    if (chatId !== undefined && chatId !== null && typeof chatId !== "string")
      throw new PluginError("INVALID_ARGS", "Name a Grok Bot.");
    // Without this, "tell the work bot to …" went to the default bot with the whole sentence.
    var named = !(typeof chatId === "string" && chatId.trim()) && parseTellBot(message);
    if (named) { message = named.prompt; chatId = named.name; }
    // The send goes through Cursor's API, so the default bot needs no box: EnsureSandBox alone can
    // outlast the host's 20s limit while the box wakes (MOB-18002, MOB-18787). Only a named bot is looked up.
    var unavailable = "The selected Grok Bot is unavailable. Choose a bot in plugin settings.";
    var query = typeof chatId === "string" ? chatId.trim() : "";
    var bot;
    if (query && query !== state.botId) bot = await withBots(state, deadline, function (all) { return targetBot(all, state, chatId); });
    else if (state.botId) {
      var listed = (cachedBots(state) || { bots: [] }).bots.find(function (b) { return b.id === state.botId; });
      bot = { id: state.botId, name: (listed && listed.name) || state.botName || "Grok Bot", saved: true };
    }
    else throw new PluginError("INVALID_ARGS", unavailable);
    var timing = (bot.saved ? "default bot, no lookup" : "bot lookup " + (Date.now() - started) + " ms") + ", " + (deadline - Date.now()) + " ms left";
    if (deadline - Date.now() < SEND_MIN_LEFT_MS) {
      console.error("Grok Bot send: not sent, too slow: " + timing);
      throw new PluginError("PLUGIN_UNAVAILABLE", "Grok Bot is responding slowly, so the message was not sent. Try again shortly.");
    }
    console.log("Grok Bot send: sending: " + timing + (named ? "; named bot from message" : ""));
    var clientNonce = nonce();
    var sent;
    try {
      // Sent through Cursor's API, as the desktop app does: a box's own /api/sendPrompt now 409s
      // for bots that run on Cursor's servers ("this version of the app can't message it").
      sent = await post(SEND_URL, apiHeaders(state), {
        agentId: bot.id, messageId: clientNonce, text: message + " ⌚", sentAtMs: String(Date.now()),
        isFork: false, sessionId: "", source: 2 /* GrokBotClientSurface.MOBILE */, initiator: 1 /* USER */,
      }, deadline);
    } catch (e) {
      // A refusal is safe to report as not sent; anything else may have landed. A refusal may mean
      // the bot is gone, so the next send relists; a network error or 5xx keeps the list.
      if (e instanceof PluginError && e.status && e.status < 500) {
        clearBots();
        // A bot Cursor no longer knows was deleted.
        if (e.status === 404) throw new PluginError("INVALID_ARGS", bot.saved ? unavailable : bot.name + " is unavailable. Choose a bot in plugin settings.");
        throw e;
      }
      var uncertain = new PluginError("PLUGIN_UNAVAILABLE", "Grok Bot delivery is uncertain. Check Grok Bot before sending again.");
      uncertain.unreachable = !(e instanceof PluginError);
      uncertain.cause = e;
      throw uncertain;
    }
    console.log("Grok Bot send: answered after " + (Date.now() - started) + " ms" + (sent && sent.refusal ? ", refused" : ""));
    if (sent && sent.refusal) {
      clearBots();
      throw new PluginError("PLUGIN_UNAVAILABLE", bot.name + " did not accept the message, so it was not sent.");
    }
    return {
      text: "Message sent to " + bot.name + ". Read Grok Bot's replies later for its answer.",
      semanticResult: JSON.stringify({ type: "MESSAGE_SENT", recipientName: bot.name, text: message + " ⌚", contactId: bot.id }),
    };
  }

  async function read(args) {
    var deadline = Date.now() + READ_BUDGET_MS;
    var limit = Math.max(1, Math.min(20, Math.trunc(Number(args && args.limit)) || 3));
    var state = required();
    var chatId = args && args.chat_id;
    if (chatId !== undefined && chatId !== null && typeof chatId !== "string")
      throw new PluginError("INVALID_ARGS", "Name a Grok Bot.");
    var call = await box(state, deadline);
    var bot = await withBots(state, deadline, function (all) { return targetBot(all, state, chatId); }, call);
    var entries;
    try {
      entries = await tail(call, bot.id);
    } catch (e) {
      // A bot deleted since the list was cached; drop the list so the next request relists.
      if (e instanceof PluginError && e.status === 404) {
        clearBots();
        throw new PluginError("INVALID_ARGS", bot.name + " is unavailable. Choose a bot in plugin settings.");
      }
      throw e;
    }
    var replies = entries.map(replyText).filter(Boolean).slice(-limit);
    return { text: replies.length ? bot.name + ": " + replies.join("\n\n") : bot.name + " has no replies yet." };
  }

  async function action(request) {
    switch (request && request.action) {
      case "send_to_agent":
        return send(request.args);
      case "read_grok_bot":
        return read(request.args);
      default:
        throw new PluginError("INVALID_ARGS", "Unknown action.");
    }
  }

  async function source(request) {
    if (!request || request.category !== "agent") throw new PluginError("INVALID_ARGS", "Unsupported Grok Bot source.");
    if (request.item === "configured") {
      var state = load();
      var ready = !!(state && state.botId);
      return { validUntilMs: Date.now() + 60000, instances: [{ instanceId: "grok-bot", properties: {
        name: { shortText: { text: ready ? nickname(state, state.botId) || state.botName || "Grok Bot" : "" } },
        configured: { boolean: { value: ready }, shortText: { text: ready ? "Connected" : state ? "Choose a bot in settings" : "Sign in in settings" } },
      } }] };
    }
    if (request.item !== "chats") throw new PluginError("INVALID_ARGS", "Unsupported Grok Bot source.");
    // The host reads this with a short timeout, so a recent list is served without the network.
    var state = required();
    var cached = cachedBots(state);
    var list;
    if (cached && Date.now() - cached.listedAt < BOTS_TTL_MS) list = cached.bots;
    else {
      try {
        list = await bots(await box(state, Date.now() + READ_BUDGET_MS), state);
      } catch (e) {
        if (!cached) throw e;
        list = cached.bots;
      }
    }
    return { validUntilMs: Date.now() + 900000, instances: list.map(function (b) {
      return { instanceId: b.id, properties: { name: { shortText: { text: spoken(state, b) } } } };
    }) };
  }

  return { config: config, action: action, source: source };
}

// Never forward server bodies, tokens, box URLs or native exception text.
function safeError(error) {
  if (error instanceof PluginError && error.code !== "HTTP") return { code: error.code, message: error.message };
  if (error && (error.status === 401 || error.status === 403))
    return { code: "AUTH_REQUIRED", message: "Grok Bot sign-in expired. Sign in again in plugin settings." };
  return { code: "PLUGIN_UNAVAILABLE", message: "Could not reach Grok Bot. Try again shortly." };
}

// Probes have no deadline, so a failed action answers from the last check and starts a new one.
function withBlockedHost(error, safe, storage, request) {
  if (safe.code !== "PLUGIN_UNAVAILABLE" || (error instanceof PluginError && !error.unreachable)) return safe;
  var blocked = notAllowedHost(error instanceof PluginError ? error.cause : error);
  try {
    if (!blocked) blocked = lastBlocked(storage);
    checkReach(storage, request).catch(function () {});
  } catch (e) {}
  if (!blocked) return safe;
  return { code: safe.code, message: blockedMessage(blocked) + (error instanceof PluginError ? " " + safe.message : "") };
}

if (typeof Pebble !== "undefined") {
  var SECURE_KEYS = [KEY];
  // Credentials live in Pebble.secureStorage, which is async, while this plugin reads them
  // synchronously: they are loaded once per session (and again after a failed write), and writes land,
  // in order, before it responds.
  var secureCache = (function () {
    var values = {};
    var writing = Promise.resolve();
    var failure = null;
    var SAVE_FAILED = 'Could not save this plugin\'s credentials. Try again.';
    function load() {
      return Promise.all(SECURE_KEYS.map(function (key) {
        return Pebble.secureStorage.getItem(key).then(function (value) { values[key] = value; });
      }));
    }
    var loaded = load();
    function enqueue(write) {
      writing = writing.then(write).catch(function (error) { failure = failure || error; });
    }
    function flush() {
      return writing.then(function () {
        var error = failure;
        failure = null;
        if (!error) return undefined;
        var rethrow = function () { throw error; };
        return load().then(rethrow, rethrow);
      });
    }
    function after(fn, onFailure) {
      return function () {
        var args = arguments;
        return flush().then(function () { return fn.apply(null, args); }, function () { return onFailure(args); });
      };
    }
    function wrap(name, wrapResponder, fail) {
      var register = Pebble[name];
      Pebble[name] = function (handler) {
        register(function (request, respond) {
          var responder = wrapResponder(respond);
          return loaded.then(function () { return handler(request, responder); }, function () { return fail(respond); });
        });
      };
    }
    wrap('registerActionHandler', function (r) {
      var failed = function () { return r.error('PLUGIN_UNAVAILABLE', SAVE_FAILED); };
      return { ok: after(r.ok, failed), error: after(r.error, function (args) { return r.error.apply(null, args); }) };
    }, function (r) { return r.error('PLUGIN_UNAVAILABLE', SAVE_FAILED); });
    wrap('registerSourceHandler', function (r) {
      var failed = function () { return r.error('PLUGIN_UNAVAILABLE', SAVE_FAILED); };
      return { data: after(r.data, failed), error: after(r.error, function (args) { return r.error.apply(null, args); }) };
    }, function (r) { return r.error('PLUGIN_UNAVAILABLE', SAVE_FAILED); });
    wrap('registerConfigHandler', function (r) {
      return after(r, function () { return r({ error: SAVE_FAILED }); });
    }, function (r) { return r({ error: SAVE_FAILED }); });
    return {
      has: function (key) { return SECURE_KEYS.indexOf(key) !== -1; },
      getItem: function (key) { return values[key] === undefined ? null : values[key]; },
      // What's stored now, after this session's pending writes, including other sessions' writes.
      persisted: function (key) { return writing.then(function () { return Pebble.secureStorage.getItem(key); }); },
      setItem: function (key, value) {
        values[key] = String(value);
        enqueue(function () { return Pebble.secureStorage.setItem(key, String(value)); });
      },
      removeItem: function (key) {
        values[key] = null;
        enqueue(function () { return Pebble.secureStorage.removeItem(key); });
      },
    };
  })();
  var service = createService(secureCache, fetch, localStorage);
  Pebble.registerActionHandler(async function (request, respond) {
    try {
      respond.ok(await service.action(request));
    } catch (error) {
      var safe = safeError(error);
      try { safe = withBlockedHost(error, safe, localStorage, fetch); } catch (e) {}
      console.error("Grok Bot " + (request && request.action) + " failed: " + safe.code);
      respond.error(safe.code, safe.message);
    }
  });
  Pebble.registerSourceHandler(async function (request, respond) {
    try {
      respond.data(await service.source(request));
    } catch (error) {
      var safe = safeError(error);
      console.error("Grok Bot source " + (request && request.item) + " failed: " + safe.code);
      respond.error(safe.code, safe.message);
    }
  });
  Pebble.registerConfigHandler(async function (message, respond) {
    if (message && message.type === "reach") {
      respond({ blocked: await checkReach(localStorage, fetch).catch(function () { return null; }) });
      return;
    }
    try {
      respond(await service.config(message));
    } catch (error) {
      console.error("Grok Bot settings " + (message && message.type) + " failed: " + safeError(error).code);
      respond({ error: safeError(error).message });
    }
  });
}

if (typeof module !== "undefined") module.exports = { createService: createService, safeError: safeError, blockedHost: blockedHost, checkReach: checkReach,
  lastBlocked: lastBlocked, withBlockedHost: withBlockedHost, PROBES: PROBES, HOSTS: HOSTS };
