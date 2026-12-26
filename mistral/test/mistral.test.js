var test = require("node:test");
var assert = require("node:assert");
var manifest = require("../package.json");
var plugin = require("../src/plugin/index.js");

function makeStubs() {
  var secure = {};
  var local = {};
  return {
    secureCache: {
      getItem: function (k) { return Object.prototype.hasOwnProperty.call(secure, k) ? secure[k] : null; },
      setItem: function (k, v) { secure[k] = String(v); },
      removeItem: function (k) { delete secure[k]; }
    },
    localStorage: {
      getItem: function (k) { return Object.prototype.hasOwnProperty.call(local, k) ? local[k] : null; },
      setItem: function (k, v) { local[k] = String(v); },
      removeItem: function (k) { delete local[k]; }
    },
    fetch: function () { throw new Error("network disabled in unit tests"); },
    savedConversations: local
  };
}

// A fetch stub that answers chat completions with the given content.
function okChat(content) {
  return function () {
    return Promise.resolve({
      ok: true,
      status: 200,
      text: function () {
        return Promise.resolve(JSON.stringify({ choices: [{ message: { content: content } }] }));
      }
    });
  };
}

function httpError(status, body) {
  return function () {
    return Promise.resolve({
      ok: false,
      status: status,
      text: function () { return Promise.resolve(JSON.stringify(body || {})); }
    });
  };
}

test("manifest declares the mistral agent contract", function () {
  assert.equal(manifest.name, "mistral");
  var actions = manifest.pebble.plugin.actions.map(function (a) { return a.name; }).sort();
  assert.deepEqual(actions, ["read_mistral", "send_to_agent"]);
  var sources = manifest.pebble.plugin.sources.map(function (s) { return s.category + "/" + s.items.join("/"); }).sort();
  assert.deepEqual(sources, ["agent/chats", "agent/configured"]);
  var domains = [];
  manifest.pebble.usesPermissions.forEach(function (p) { domains = domains.concat(p.parameters.domains); });
  assert.deepEqual(domains, ["api.mistral.ai"]);
  assert.notEqual(manifest.pebble.uuid, "80ee6780-856f-411f-954b-4553ba7f2af8", "must not reuse grok-bot's uuid");
});

test("no leftover grok bot references in the manifest", function () {
  var raw = JSON.stringify(manifest).toLowerCase();
  assert.ok(raw.indexOf("grok") === -1, "manifest must not mention grok");
  assert.ok(raw.indexOf("cursor") === -1, "manifest must not mention cursor");
});

// --- the host's action invocation shape ---
// The plugin guide and both official agent plugins (grok-bot, claude) invoke actions with
// { action, args }. 0.2.2 read the parameters flat, so every host send failed with
// BAD_REQUEST before ever reaching the network. These tests pin the host shape.

test("host invokes actions with { action, args }, not flat parameters", async function () {
  var stubs = makeStubs();
  var service = plugin.createService(stubs.secureCache, okChat("Host-shaped reply."), stubs.localStorage);
  await stubs.secureCache.setItem("mistral.connection.v1", "k");
  // The exact request shape the phone sends.
  var receipt = await service.action({ action: "send_to_agent", args: { message: "hello?" } });
  assert.equal(receipt.reply, "Host-shaped reply.");
  // Flat requests (direct callers, older code) still work.
  var flat = await service.action({ action: "send_to_agent", message: "again" });
  assert.equal(flat.reply, "Host-shaped reply.");
  // read_mistral takes its limit from args too.
  var read = await service.action({ action: "read_mistral", args: { limit: 1 } });
  assert.deepEqual(read.replies, ["Host-shaped reply."]);
});

test("an empty host-shaped args object fails as BAD_REQUEST, not NOT_CONFIGURED", async function () {
  var stubs = makeStubs();
  var service = plugin.createService(stubs.secureCache, okChat("x"), stubs.localStorage);
  await stubs.secureCache.setItem("mistral.connection.v1", "k");
  await assert.rejects(
    service.action({ action: "send_to_agent", args: {} }),
    function (err) { return err.code === "BAD_REQUEST"; }
  );
});

test("send receipt speaks the reply through the host's text field", async function () {
  var stubs = makeStubs();
  var service = plugin.createService(stubs.secureCache, okChat("About 6 grams."), stubs.localStorage);
  await stubs.secureCache.setItem("mistral.connection.v1", "k");
  var receipt = await service.action({ action: "send_to_agent", args: { message: "protein in an egg?" } });
  assert.equal(typeof receipt.text, "string", "the receipt must have a text field (what the watch shows)");
  assert.equal(receipt.text, "Mistral: About 6 grams.");
  var semantic = JSON.parse(receipt.semanticResult);
  assert.equal(semantic.type, "MESSAGE_SENT");
  assert.equal(semantic.recipientName, "Mistral");
  assert.equal(semantic.contactId, "main");
  assert.equal(semantic.text, "protein in an egg?");
  assert.equal(typeof receipt.ms, "number");
});

test("the first send refreshes agent/chats, later sends do not", async function () {
  var stubs = makeStubs();
  var service = plugin.createService(stubs.secureCache, okChat("x"), stubs.localStorage);
  await stubs.secureCache.setItem("mistral.connection.v1", "k");
  var first = await service.action({ action: "send_to_agent", args: { message: "one" } });
  assert.deepEqual(first.refreshed, ["agent/chats"]);
  var second = await service.action({ action: "send_to_agent", args: { message: "two" } });
  assert.equal(second.refreshed, undefined);
});

test("read_mistral returns its replies through the host's text field", async function () {
  var stubs = makeStubs();
  var service = plugin.createService(stubs.secureCache, okChat("A reply."), stubs.localStorage);
  await stubs.secureCache.setItem("mistral.connection.v1", "k");
  await service.action({ action: "send_to_agent", args: { message: "hi" } });
  var read = await service.action({ action: "read_mistral", args: {} });
  assert.equal(read.text, "Mistral: A reply.");
  assert.deepEqual(read.replies, ["A reply."]);
});

test("read_mistral with no replies says so in text", async function () {
  var stubs = makeStubs();
  var service = plugin.createService(stubs.secureCache, stubs.fetch, stubs.localStorage);
  await stubs.secureCache.setItem("mistral.connection.v1", "k");
  var read = await service.action({ action: "read_mistral", args: {} });
  assert.equal(read.text, "Mistral has no replies yet.");
});

test("unconfigured sends fail cleanly with NOT_CONFIGURED", async function () {
  var stubs = makeStubs();
  var service = plugin.createService(stubs.secureCache, stubs.fetch, stubs.localStorage);
  await assert.rejects(
    service.action({ action: "send_to_agent", args: { message: "hello" } }),
    function (err) { return err.code === "NOT_CONFIGURED"; }
  );
  await assert.rejects(
    service.action({ action: "read_mistral" }),
    function (err) { return err.code === "NOT_CONFIGURED"; }
  );
});

test("unknown actions and source items fail cleanly", async function () {
  var stubs = makeStubs();
  var service = plugin.createService(stubs.secureCache, stubs.fetch, stubs.localStorage);
  await assert.rejects(
    service.action({ action: "nope" }),
    function (err) { return err.code === "UNKNOWN_ACTION"; }
  );
  await assert.rejects(service.source({ item: "nope" }), function (err) { return err.code === "UNKNOWN_ITEM"; });
});

test("send stores the exchange and returns the answer in the receipt", async function () {
  var stubs = makeStubs();
  var service = plugin.createService(stubs.secureCache, okChat("About 6 grams."), stubs.localStorage);
  await service.config({ type: "save_key", key: "k" });
  var receipt = await service.action({ action: "send_to_agent", message: "protein in an egg?" });
  assert.equal(receipt.sent, true);
  assert.equal(receipt.reply, "About 6 grams.");
  assert.equal(receipt.conversationId, "main");
  var read = await service.action({ action: "read_mistral" });
  assert.deepEqual(read.replies, ["About 6 grams."]);
});

test("transport request shape: model, system, history, max_tokens", async function () {
  var stubs = makeStubs();
  var seen = [];
  var fetch = function (url, options) {
    seen.push({ url: url, options: options });
    return Promise.resolve({
      ok: true, status: 200,
      text: function () { return Promise.resolve(JSON.stringify({ choices: [{ message: { content: "ok" } }] })); }
    });
  };
  var service = plugin.createService(stubs.secureCache, fetch, stubs.localStorage);
  await service.config({ type: "save_key", key: "k" });
  await service.action({ action: "send_to_agent", message: "first" });
  await service.action({ action: "send_to_agent", message: "second" });
  var last = seen[seen.length - 1];
  assert.equal(last.url, "https://api.mistral.ai/v1/chat/completions");
  assert.equal(last.options.headers.Authorization, "Bearer k");
  var body = JSON.parse(last.options.body);
  assert.equal(body.model, plugin.DEFAULT_MODEL);
  assert.equal(body.max_tokens, 500);
  var roles = body.messages.map(function (m) { return m.role; });
  assert.deepEqual(roles, ["system", "user", "assistant", "user"]);
  assert.equal(body.messages[3].content, "second");
});

test("history is capped at 20 messages", async function () {
  var stubs = makeStubs();
  var service = plugin.createService(stubs.secureCache, okChat("x"), stubs.localStorage);
  await service.config({ type: "save_key", key: "k" });
  for (var i = 0; i < 15; i++) {
    await service.action({ action: "send_to_agent", message: "m" + i });
  }
  var conversations = plugin.loadConversations(stubs.localStorage);
  assert.equal(conversations[0].history.length, 20);
});

test("a failed send rolls the user message back out of the history", async function () {
  var stubs = makeStubs();
  await stubs.secureCache.setItem("mistral.connection.v1", "k");
  var service = plugin.createService(stubs.secureCache, httpError(429), stubs.localStorage);
  await assert.rejects(
    service.action({ action: "send_to_agent", args: { message: "hello" } }),
    function (err) { return err.code === "RATE_LIMITED"; }
  );
  var conversations = plugin.loadConversations(stubs.localStorage);
  assert.equal(conversations.length, 0);
});

test("error mapping: 401, 429, malformed choices, network", async function () {
  var stubs = makeStubs();
  await stubs.secureCache.setItem("mistral.connection.v1", "k");
  var service401 = plugin.createService(stubs.secureCache, httpError(401), stubs.localStorage);
  await assert.rejects(service401.action({ action: "send_to_agent", args: { message: "x" } }), function (e) { return e.code === "AUTH_FAILED"; });
  var service429 = plugin.createService(stubs.secureCache, httpError(429), stubs.localStorage);
  await assert.rejects(service429.action({ action: "send_to_agent", args: { message: "x" } }), function (e) { return e.code === "RATE_LIMITED"; });
  var malformed = function () {
    return Promise.resolve({ ok: true, status: 200, text: function () { return Promise.resolve(JSON.stringify({ choices: [] })); } });
  };
  var serviceBad = plugin.createService(stubs.secureCache, malformed, stubs.localStorage);
  await assert.rejects(serviceBad.action({ action: "send_to_agent", args: { message: "x" } }), function (e) { return e.code === "API_ERROR"; });
  var serviceNet = plugin.createService(stubs.secureCache, stubs.fetch, stubs.localStorage);
  await assert.rejects(serviceNet.action({ action: "send_to_agent", args: { message: "x" } }), function (e) { return e.code === "NETWORK"; });
});

test("read_mistral clamps the limit and returns oldest first", async function () {
  var stubs = makeStubs();
  var n = 0;
  var fetch = function () {
    n += 1;
    return Promise.resolve({
      ok: true, status: 200,
      text: function () { return Promise.resolve(JSON.stringify({ choices: [{ message: { content: "answer " + n } }] })); }
    });
  };
  await stubs.secureCache.setItem("mistral.connection.v1", "k");
  var service = plugin.createService(stubs.secureCache, fetch, stubs.localStorage);
  for (var i = 0; i < 4; i++) {
    await service.action({ action: "send_to_agent", message: "q" + i });
  }
  var read = await service.action({ action: "read_mistral", limit: 99 });
  assert.deepEqual(read.replies, ["answer 1", "answer 2", "answer 3", "answer 4"].slice(-20).slice(-20));
  var read2 = await service.action({ action: "read_mistral", limit: 2 });
  assert.deepEqual(read2.replies, ["answer 3", "answer 4"]);
  var read3 = await service.action({ action: "read_mistral", limit: 0 });
  assert.equal(read3.replies.length, 3);
});

// --- the host's source result shape ---
// Sources answer { validUntilMs, instances: [...] } with manifest-declared property shapes;
// anything else is dropped by the host (the plugin guide's contract, grok-bot's shape).

function configuredBoolean(sourceResult) {
  return sourceResult.instances[0].properties.configured.boolean.value;
}

test("agent/configured answers the instances shape with a boolean", async function () {
  var stubs = makeStubs();
  var good = function () {
    return Promise.resolve({ ok: true, status: 200, text: function () { return Promise.resolve(JSON.stringify({ data: [] })); } });
  };
  var service = plugin.createService(stubs.secureCache, good, stubs.localStorage);
  var before = await service.source({ category: "agent", item: "configured" });
  assert.ok(Array.isArray(before.instances) && before.instances.length === 1, "one instance");
  assert.ok(typeof before.validUntilMs === "number");
  assert.equal(configuredBoolean(before), false);
  assert.equal(before.instances[0].properties.configured.shortText.text, "Add your API key in settings");
  await service.config({ type: "save_key", key: "k" });
  var after = await service.source({ category: "agent", item: "configured" });
  assert.equal(configuredBoolean(after), true);
  assert.equal(after.instances[0].properties.name.shortText.text, "Mistral");
  await service.config({ type: "sign_out" });
  var cleared = await service.source({ category: "agent", item: "configured" });
  assert.equal(configuredBoolean(cleared), false);
});

test("agent/chats answers the instances shape, only when configured", async function () {
  var stubs = makeStubs();
  var service = plugin.createService(stubs.secureCache, okChat("x"), stubs.localStorage);
  stubs.localStorage.setItem("mistral.conversations.v1", JSON.stringify([{ id: "main", title: "Mistral", history: [] }]));
  var before = await service.source({ category: "agent", item: "chats" });
  assert.deepEqual(before.instances, []);
  await service.config({ type: "save_key", key: "k" });
  var after = await service.source({ category: "agent", item: "chats" });
  assert.deepEqual(after.instances, [
    { instanceId: "main", properties: { name: { shortText: { text: "Mistral" } } } }
  ]);
  assert.ok(typeof after.validUntilMs === "number");
});

test("corrupt conversation storage degrades to an empty instances list", async function () {
  var stubs = makeStubs();
  await stubs.secureCache.setItem("mistral.connection.v1", "k");
  var service = plugin.createService(stubs.secureCache, stubs.fetch, stubs.localStorage);
  stubs.localStorage.setItem("mistral.conversations.v1", "{not json");
  assert.deepEqual((await service.source({ item: "chats" })).instances, []);
  stubs.localStorage.setItem("mistral.conversations.v1", JSON.stringify([{ id: 5, title: "nope", history: "yes" }]));
  assert.deepEqual((await service.source({ item: "chats" })).instances, []);
});

test("save_key validates with Mistral and stores only accepted keys", async function () {
  var stubs = makeStubs();
  var good = function () {
    return Promise.resolve({ ok: true, status: 200, text: function () { return Promise.resolve(JSON.stringify({ data: [{ id: "mistral-5-flash" }] })); } }); };
  var service = plugin.createService(stubs.secureCache, good, stubs.localStorage);
  var saved = await service.config({ type: "save_key", key: "  good-key  " });
  assert.equal(saved.configured, true);
  assert.equal(stubs.secureCache.getItem("mistral.connection.v1"), "good-key");
  var bad = plugin.createService(stubs.secureCache, httpError(401), stubs.localStorage);
  await assert.rejects(
    bad.config({ type: "save_key", key: "bad-key" }),
    function (err) { return err.code === "BAD_KEY"; }
  );
  assert.equal(stubs.secureCache.getItem("mistral.connection.v1"), "good-key", "rejected key must not replace the good one");
});

// --- the settings page's test round trip ---

test("settings test message runs a real completion and reports timing", async function () {
  var stubs = makeStubs();
  var seen = [];
  var fetch = function (url, options) {
    seen.push({ url: url, options: options });
    return Promise.resolve({
      ok: true, status: 200,
      text: function () { return Promise.resolve(JSON.stringify({ choices: [{ message: { content: "ready" } }] })); }
    });
  };
  await stubs.secureCache.setItem("mistral.connection.v1", "k");
  var service = plugin.createService(stubs.secureCache, fetch, stubs.localStorage);
  var result = await service.config({ type: "test" });
  assert.equal(result.ok, true);
  assert.equal(result.reply, "ready");
  assert.equal(result.model, plugin.DEFAULT_MODEL);
  assert.ok(typeof result.ms === "number");
  assert.equal(seen[0].url, "https://api.mistral.ai/v1/chat/completions");
  var body = JSON.parse(seen[0].options.body);
  assert.deepEqual(body.messages.map(function (m) { return m.role; }), ["system", "user"]);
});

test("settings test message fails with NOT_CONFIGURED and no key stored", async function () {
  var stubs = makeStubs();
  var service = plugin.createService(stubs.secureCache, stubs.fetch, stubs.localStorage);
  await assert.rejects(
    service.config({ type: "test" }),
    function (err) { return err.code === "NOT_CONFIGURED"; }
  );
});

test("consecutive same-role history messages merge into one request message", function () {
  var out = plugin.requestMessages(
    { history: [
      { role: "user", content: "one" },
      { role: "user", content: "two" },
      { role: "assistant", content: "hi" }
    ] },
    "sys"
  );
  assert.deepEqual(out, [
    { role: "system", content: "sys" },
    { role: "user", content: "one\n\ntwo" },
    { role: "assistant", content: "hi" }
  ]);
});

test("safeError never leaks the key or raw transport detail", async function () {
  var stubs = makeStubs();
  var leaky = function () { return Promise.reject(new Error("Bearer sk-leaky-key failed")); };
  await stubs.secureCache.setItem("mistral.connection.v1", "sk-secret");
  var service = plugin.createService(stubs.secureCache, leaky, stubs.localStorage);
  await assert.rejects(service.action({ action: "send_to_agent", args: { message: "x" } }), function (e) {
    assert.ok(e.message.indexOf("sk-leaky-key") === -1);
    assert.ok(e.message.indexOf("sk-secret") === -1);
    return e.code === "NETWORK";
  });
});


test("reasoning-model content arrays parse to their text parts", async function () {
  var stubs = makeStubs();
  var reasoning = function () {
    return Promise.resolve({
      ok: true, status: 200,
      text: function () {
        return Promise.resolve(JSON.stringify({ choices: [{ message: { content: [
          { type: "thinking", thinking: [{ type: "text", text: "internal deliberation" }] },
          { type: "text", text: " Visible answer. " }
        ] } }] }));
      }
    });
  };
  var service = plugin.createService(stubs.secureCache, reasoning, stubs.localStorage);
  await stubs.secureCache.setItem("mistral.connection.v1", "k");
  var receipt = await service.action({ action: "send_to_agent", args: { message: "hi" } });
  assert.equal(receipt.reply, "Visible answer.");
});

test("settings page script parses as a classic script (no top-level await)", function () {
  var fs = require("fs");
  var html = fs.readFileSync(__dirname + "/../src/config.html", "utf8");
  var match = html.match(/<script>([\s\S]*)<\/script>/);
  assert.ok(match, "config.html must contain a script block");
  // new Function parses a function body: top-level await, stray brackets or bad syntax all throw.
  new Function(match[1]);
});

// --- the host storage contract ---
// Pebble.secureStorage on the phone is asynchronous (Promise-returning); grok-bot wraps it in a
// synchronous cache for exactly this reason. 0.2.1 read it synchronously, so a pending read was
// always truthy and the plugin claimed "configured" with no key. These tests pin the contract.

function makeAsyncStubs() {
  var secure = {};
  var local = {};
  return {
    secureCache: {
      getItem: function (k) { return Promise.resolve(Object.prototype.hasOwnProperty.call(secure, k) ? secure[k] : null); },
      setItem: function (k, v) { return Promise.resolve().then(function () { secure[k] = String(v); }); },
      removeItem: function (k) { return Promise.resolve().then(function () { delete secure[k]; }); }
    },
    localStorage: {
      getItem: function (k) { return Object.prototype.hasOwnProperty.call(local, k) ? local[k] : null; },
      setItem: function (k, v) { local[k] = String(v); },
      removeItem: function (k) { delete local[k]; }
    },
    fetch: function () { throw new Error("network disabled in unit tests"); }
  };
}

test("empty async secureStorage is not reported as configured (Promise truthiness regression)", async function () {
  var stubs = makeAsyncStubs();
  var service = plugin.createService(stubs.secureCache, stubs.fetch, stubs.localStorage);
  assert.equal(configuredBoolean(await service.source({ item: "configured" })), false);
  assert.equal((await service.config({ type: "status" })).configured, false);
});

test("save, status and sign out work against an async secureStorage", async function () {
  var stubs = makeAsyncStubs();
  var good = function () {
    return Promise.resolve({ ok: true, status: 200, text: function () { return Promise.resolve(JSON.stringify({ data: [{ id: "mistral-5-flash" }] })); } });
  };
  var service = plugin.createService(stubs.secureCache, good, stubs.localStorage);
  assert.equal((await service.config({ type: "status" })).configured, false);
  await service.config({ type: "save_key", key: "k" });
  assert.equal((await service.config({ type: "status" })).configured, true);
  assert.equal(configuredBoolean(await service.source({ item: "configured" })), true);
  await service.config({ type: "sign_out" });
  assert.equal((await service.config({ type: "status" })).configured, false);
});

test("sends work against an async secureStorage", async function () {
  var stubs = makeAsyncStubs();
  var chat = okChat("async reply");
  var service = plugin.createService(stubs.secureCache, chat, stubs.localStorage);
  await stubs.secureCache.setItem("mistral.connection.v1", "k");
  var receipt = await service.action({ action: "send_to_agent", args: { message: "hi" } });
  assert.equal(receipt.reply, "async reply");
  assert.equal(receipt.text, "Mistral: async reply");
});

// --- the settings page, end to end against the real page code ---

function loadPage(fakeDocument, fakePebble) {
  var fs = require("fs");
  var html = fs.readFileSync(__dirname + "/../src/config.html", "utf8");
  var match = html.match(/<script>([\s\S]*)<\/script>/);
  if (!match) throw new Error("config.html has no script block");
  new Function("document", "Pebble", match[1])(fakeDocument, fakePebble);
}

function makePageEnv() {
  function makeEl(id) {
    return {
      id: id, hidden: false, disabled: false, textContent: "", value: "", checked: false,
      type: "", name: "", className: "", title: "", listeners: {}, children: [], firstChild: null,
      setAttribute: function () {},
      addEventListener: function (ev, fn) { (this.listeners[ev] = this.listeners[ev] || []).push(fn); },
      fire: function (ev, arg) { (this.listeners[ev] || []).forEach(function (fn) { fn(arg || {}); }); },
      appendChild: function (c) { this.children.push(c); c.parent = this; this.firstChild = this.children[0] || null; return c; },
      removeChild: function (c) {
        var i = this.children.indexOf(c);
        if (i >= 0) this.children.splice(i, 1);
        this.firstChild = this.children[0] || null;
        return c;
      }
    };
  }
  var els = {};
  ["signedOut", "signedIn", "key", "save", "test", "signout", "newchat", "conversations", "status", "model", "prompt", "tokens", "apply"].forEach(function (id) { els[id] = makeEl(id); });
  var interactive = [els.save, els.test, els.signout, els.newchat, els.key, els.apply, els.tokens];
  var sent = [];
  var state = { configured: false, defaultId: null, conversations: [], model: "mistral-5-flash", systemPrompt: "", maxTokens: 500 };
  function statusEcho() {
    return Promise.resolve({ configured: state.configured, model: state.model, systemPrompt: state.systemPrompt, maxTokens: state.maxTokens, defaultId: state.defaultId, conversations: state.conversations });
  }
  var fakeDocument = {
    getElementById: function (id) { return els[id]; },
    querySelectorAll: function (sel) { return sel === "button,input" ? interactive : []; },
    createElement: function (tag) { return makeEl("<" + tag + ">"); }
  };
  var fakePebble = {
    sendMessage: function (ns, message) {
      sent.push(message);
      if (message.type === "status") return statusEcho();
      if (message.type === "save_key") { state.configured = true; return Promise.resolve({ configured: true }); }
      if (message.type === "sign_out") { state.configured = false; state.defaultId = null; state.conversations = []; return Promise.resolve({ configured: false }); }
      if (message.type === "test") return Promise.resolve({ ok: true, reply: "ready", ms: 42 });
      if (message.type === "models") return Promise.resolve({ ok: true, models: ["mistral-5-flash", "mistral-5-large"] });
      if (message.type === "set_model") { state.model = message.model; return statusEcho(); }
      if (message.type === "set_system_prompt") { state.systemPrompt = message.systemPrompt; return statusEcho(); }
      if (message.type === "set_max_tokens") { state.maxTokens = message.maxTokens; return statusEcho(); }
      if (message.type === "get_transcript") {
        var conv = (state.conversations || []).filter(function (c) { return c.id === message.id; })[0];
        if (!conv) return Promise.resolve({ error: "That conversation no longer exists. Reopen these settings.", code: "INVALID_ARGS" });
        return Promise.resolve({ ok: true, title: conv.title, updatedAt: conv.updatedAt || 0, messages: (conv.messages || []).slice() });
      }
      if (["create_conversation", "rename", "set_default", "delete_conversation"].indexOf(message.type) >= 0) {
        // Mutations echo back a status payload, like the plugin does.
        return statusEcho();
      }
      return Promise.reject(new Error("unexpected message " + JSON.stringify(message)));
    }
  };
  return { els: els, sent: sent, state: state, fakeDocument: fakeDocument, fakePebble: fakePebble };
}

var tick = function () { return new Promise(function (r) { setTimeout(r, 15); }); };

test("settings page: unconfigured shows the key field, save works and gives feedback", async function () {
  var env = makePageEnv();
  loadPage(env.fakeDocument, env.fakePebble);
  await tick();
  assert.equal(env.els.signedOut.hidden, false, "key section visible when unconfigured");
  assert.equal(env.els.signedIn.hidden, true);
  env.els.key.value = "test-key";
  env.els.save.fire("click");
  await tick();
  assert.ok(env.sent.some(function (m) { return m.type === "save_key" && m.key === "test-key"; }), "save_key was sent");
  assert.equal(env.els.signedIn.hidden, false, "signed-in view after saving");
  assert.equal(env.els.status.textContent, "API key saved.", "success feedback shown");
});

test("settings page: the test button runs a round trip and shows the reply", async function () {
  var env = makePageEnv();
  env.state.configured = true;
  loadPage(env.fakeDocument, env.fakePebble);
  await tick();
  env.els.test.fire("click");
  await tick();
  assert.ok(env.sent.some(function (m) { return m.type === "test"; }), "test message was sent");
  assert.equal(env.els.status.textContent, "Test ok, Mistral answered: ready (42 ms)");
});

test("settings page: test failures surface with their error code", async function () {
  var env = makePageEnv();
  env.state.configured = true;
  env.fakePebble.sendMessage = function (ns, message) {
    if (message.type === "status") return Promise.resolve({ configured: true, model: "mistral-5-flash" });
    if (message.type === "test") return Promise.resolve({ error: "Could not reach Mistral. Check your phone's connection.", code: "NETWORK" });
    return Promise.reject(new Error("unexpected " + message.type));
  };
  loadPage(env.fakeDocument, env.fakePebble);
  await tick();
  env.els.test.fire("click");
  await tick();
  assert.equal(env.els.status.textContent, "Could not reach Mistral. Check your phone's connection. (NETWORK)");
  assert.equal(env.els.test.disabled, false, "buttons re-enabled after failure");
});

test("settings page: sign out requests the plugin, then returns to the key view", async function () {
  var env = makePageEnv();
  env.state.configured = true; // start signed in
  loadPage(env.fakeDocument, env.fakePebble);
  await tick();
  assert.equal(env.els.signedIn.hidden, false);
  env.els.signout.fire("click");
  await tick();
  assert.ok(env.sent.some(function (m) { return m.type === "sign_out"; }), "sign_out was sent");
  assert.equal(env.els.signedOut.hidden, false, "key view returns after sign out");
  assert.equal(env.els.signout.disabled, false, "buttons re-enabled");
  assert.equal(env.els.status.textContent, "Signed out. Key and conversations removed.");
});

test("settings page: save errors surface in the status line, nothing is silent", async function () {
  var env = makePageEnv();
  env.fakePebble.sendMessage = function (ns, message) {
    if (message.type === "status") return Promise.resolve({ configured: false, model: "" });
    return Promise.reject(new Error("Mistral rejected that API key."));
  };
  loadPage(env.fakeDocument, env.fakePebble);
  await tick();
  env.els.key.value = "bad";
  env.els.save.fire("click");
  await tick();
  assert.equal(env.els.status.textContent, "Mistral rejected that API key.");
  assert.equal(env.els.save.disabled, false, "buttons re-enabled after failure");
});


// --- Phase 3: the settings page's model controls ---

test("settings page: the model select is populated from the plugin's model list", async function () {
  var env = makePageEnv();
  env.state.configured = true;
  loadPage(env.fakeDocument, env.fakePebble);
  await tick();
  assert.ok(env.els.model.children.length >= 2, "options came from the models message");
  assert.equal(env.els.model.children[0].value, "mistral-5-flash");
  assert.equal(env.els.model.value, "mistral-5-flash", "the current model stays selected");
});

test("settings page: model settings save all three values and give feedback", async function () {
  var env = makePageEnv();
  env.state.configured = true;
  loadPage(env.fakeDocument, env.fakePebble);
  await tick();
  env.els.model.value = "mistral-5-large";
  env.els.prompt.value = "Answer as a pirate.";
  env.els.tokens.value = "250";
  env.els.apply.fire("click");
  await tick();
  assert.ok(env.sent.some(function (m) { return m.type === "set_system_prompt" && m.systemPrompt === "Answer as a pirate."; }));
  assert.ok(env.sent.some(function (m) { return m.type === "set_max_tokens" && m.maxTokens === 250; }));
  assert.ok(env.sent.some(function (m) { return m.type === "set_model" && m.model === "mistral-5-large"; }));
  assert.equal(env.els.status.textContent, "Model settings saved. Model: mistral-5-large.");
});

test("settings page: saving with an unchanged model skips the live model check", async function () {
  var env = makePageEnv();
  env.state.configured = true;
  loadPage(env.fakeDocument, env.fakePebble);
  await tick();
  env.els.prompt.value = "Be brief.";
  env.els.apply.fire("click");
  await tick();
  assert.ok(!env.sent.some(function (m) { return m.type === "set_model"; }), "set_model was not sent");
  assert.equal(env.els.status.textContent, "Model settings saved.");
});

// --- Phase 2: chat_id resolution and spoken forms ---

test("parseStartNew: only a new-chat request with a prompt is a destination", function () {
  assert.deepEqual(plugin.parseStartNew("start a new chat: what is 2+2?"), { prompt: "what is 2+2?" });
  assert.deepEqual(plugin.parseStartNew("new conversation, remind me at five"), { prompt: "remind me at five" });
  assert.equal(plugin.parseStartNew("what is a new chat"), null);
  assert.equal(plugin.parseStartNew("start a new chat"), null, "no prompt means it was not parsed");
  assert.equal(plugin.parseStartNew("start a new chat"), null);
});

test("parseTellChat: tell/ask <name> chat to/: <prompt>, and what stays a message", function () {
  assert.deepEqual(plugin.parseTellChat("tell the work chat to remind me at five"), { name: "work", prompt: "remind me at five" });
  assert.deepEqual(plugin.parseTellChat("ask work chat: status?"), { name: "work", prompt: "status?" });
  assert.equal(plugin.parseTellChat("ask about the login chat bug"), null, "no to/:/, after the noun");
  assert.equal(plugin.parseTellChat("tell the new chat to hi"), null, "new is a creation word, not a name");
  assert.equal(plugin.parseTellChat("hello there"), null);
});

function seedConversations(stubs, conversations) {
  stubs.localStorage.setItem("mistral.conversations.v1", JSON.stringify(conversations));
}

test("chat_id resolves exact id, exact title, then unique partial title", async function () {
  var stubs = makeStubs();
  await stubs.secureCache.setItem("mistral.connection.v1", "k");
  seedConversations(stubs, [
    { id: "main", title: "Mistral", createdAt: 1, updatedAt: 1, history: [{ role: "assistant", content: "from main" }] },
    { id: "c1", title: "Work", createdAt: 2, updatedAt: 2, history: [{ role: "assistant", content: "from work" }] },
    { id: "c2", title: "World news", createdAt: 3, updatedAt: 3, history: [] }
  ]);
  var service = plugin.createService(stubs.secureCache, okChat("ok"), stubs.localStorage);
  var byId = await service.action({ action: "read_mistral", args: { chat_id: "c1" } });
  assert.deepEqual(byId.replies, ["from work"]);
  var byTitle = await service.action({ action: "read_mistral", args: { chat_id: "Work" } });
  assert.equal(byTitle.conversationId, "c1");
  var byPartial = await service.action({ action: "read_mistral", args: { chat_id: "world" } });
  assert.equal(byPartial.conversationId, "c2");
  await assert.rejects(
    service.action({ action: "read_mistral", args: { chat_id: "zzz" } }),
    function (e) { return e.code === "INVALID_ARGS" && /No conversation matches/.test(e.message); }
  );
  // "o" is in both "Work" and "World news": ambiguous, refuse rather than guess.
  await assert.rejects(
    service.action({ action: "send_to_agent", args: { message: "hi", chat_id: "o" } }),
    function (e) { return e.code === "INVALID_ARGS" && /Several conversations match/.test(e.message); }
  );
});

test("send resolves chat_id the same way as read", async function () {
  var stubs = makeStubs();
  await stubs.secureCache.setItem("mistral.connection.v1", "k");
  seedConversations(stubs, [
    { id: "main", title: "Mistral", createdAt: 1, updatedAt: 1, history: [] },
    { id: "c1", title: "Work", createdAt: 2, updatedAt: 2, history: [{ role: "assistant", content: "old work reply" }] }
  ]);
  var service = plugin.createService(stubs.secureCache, okChat("sure"), stubs.localStorage);
  var receipt = await service.action({ action: "send_to_agent", args: { message: "status?", chat_id: "work" } });
  assert.equal(receipt.conversationId, "c1");
  var read = await service.action({ action: "read_mistral", args: { chat_id: "c1" } });
  assert.deepEqual(read.replies, ["old work reply", "sure"]);
});

// --- Phase 2: new conversations ---

test("chat_id \"new\" starts a new conversation titled by its first message", async function () {
  var stubs = makeStubs();
  await stubs.secureCache.setItem("mistral.connection.v1", "k");
  var service = plugin.createService(stubs.secureCache, okChat("fresh answer"), stubs.localStorage);
  var receipt = await service.action({ action: "send_to_agent", args: { message: "What is the weather in Berlin?", chat_id: "new" } });
  assert.notEqual(receipt.conversationId, "main");
  assert.deepEqual(receipt.refreshed, ["agent/chats"], "a new conversation refreshes agent/chats");
  var conversations = plugin.loadConversations(stubs.localStorage);
  assert.equal(conversations.length, 1);
  assert.equal(conversations[0].title, "What is the weather in Berlin?");
  var semantic = JSON.parse(receipt.semanticResult);
  assert.equal(semantic.recipientName, "What is the weather in Berlin?");
  assert.equal(semantic.contactId, receipt.conversationId);
  var chats = await service.source({ item: "chats" });
  assert.equal(chats.instances.length, 1);
  assert.equal(chats.instances[0].instanceId, receipt.conversationId);
  assert.equal(chats.instances[0].properties.name.shortText.text, "What is the weather in Berlin?");
});

test("a very long first message is titled at a word boundary", function () {
  var title = plugin.titleFromMessage("This is an extremely long question that goes on and on and should be cut somewhere nice please");
  assert.ok(title.length <= 40);
  assert.ok(/[^\s]$/.test(title), "title must not end mid-word: " + JSON.stringify(title));
});

test("spoken \"start a new chat ...\" creates the conversation and sends the prompt", async function () {
  var stubs = makeStubs();
  await stubs.secureCache.setItem("mistral.connection.v1", "k");
  var service = plugin.createService(stubs.secureCache, okChat("four"), stubs.localStorage);
  var receipt = await service.action({ action: "send_to_agent", args: { message: "start a new chat: what is 2+2?" } });
  var conversations = plugin.loadConversations(stubs.localStorage);
  assert.equal(conversations.length, 1);
  assert.equal(conversations[0].title, "what is 2+2?");
  assert.equal(conversations[0].history[0].content, "what is 2+2?");
  assert.equal(receipt.reply, "four");
});

test("spoken \"tell the work chat to ...\" routes without a chat_id", async function () {
  var stubs = makeStubs();
  await stubs.secureCache.setItem("mistral.connection.v1", "k");
  seedConversations(stubs, [
    { id: "main", title: "Mistral", createdAt: 1, updatedAt: 1, history: [] },
    { id: "c1", title: "Work", createdAt: 2, updatedAt: 2, history: [] }
  ]);
  var service = plugin.createService(stubs.secureCache, okChat("noted"), stubs.localStorage);
  var receipt = await service.action({ action: "send_to_agent", args: { message: "tell the work chat to remind me at five" } });
  assert.equal(receipt.conversationId, "c1");
  var conversations = plugin.loadConversations(stubs.localStorage);
  assert.equal(conversations.length, 2, "no new conversation was created");
  assert.equal(conversations[1].history[0].content, "remind me at five");
});

// --- Phase 2: the default conversation ---

test("without a chat_id the default answers, else the most recently used", async function () {
  var stubs = makeStubs();
  await stubs.secureCache.setItem("mistral.connection.v1", "k");
  seedConversations(stubs, [
    { id: "main", title: "Mistral", createdAt: 1, updatedAt: 10, history: [] },
    { id: "c1", title: "Work", createdAt: 2, updatedAt: 20, history: [] }
  ]);
  var service = plugin.createService(stubs.secureCache, okChat("ok"), stubs.localStorage);
  // No default set: the most recently used conversation answers.
  var latest = await service.action({ action: "send_to_agent", args: { message: "hi" } });
  assert.equal(latest.conversationId, "c1");
  // A chosen default wins.
  await service.config({ type: "set_default", id: "main" });
  var preferred = await service.action({ action: "send_to_agent", args: { message: "hi" } });
  assert.equal(preferred.conversationId, "main");
  // A default pointing at a deleted conversation falls back to the latest.
  await service.config({ type: "delete_conversation", id: "main" });
  var status = await service.config({ type: "status" });
  assert.equal(status.defaultId, null, "the default was cleared with its conversation");
  var after = await service.action({ action: "send_to_agent", args: { message: "hi" } });
  assert.equal(after.conversationId, "c1");
});

test("the very first conversation is still \"main\" titled Mistral", async function () {
  var stubs = makeStubs();
  await stubs.secureCache.setItem("mistral.connection.v1", "k");
  var service = plugin.createService(stubs.secureCache, okChat("ok"), stubs.localStorage);
  var receipt = await service.action({ action: "send_to_agent", args: { message: "hello there" } });
  assert.equal(receipt.conversationId, "main");
  var conversations = plugin.loadConversations(stubs.localStorage);
  assert.equal(conversations[0].title, "Mistral");
  var read = await service.action({ action: "read_mistral", args: {} });
  assert.equal(read.text, "Mistral: ok");
});

// --- Phase 2: replies name the conversation that answered ---

test("chatLabel: the built-in title stays plain, others are bracketed and cut at a word", function () {
  assert.equal(plugin.chatLabel("Mistral"), "Mistral", "never \"Mistral [Mistral]\"");
  assert.equal(plugin.chatLabel("pebble"), "Mistral [pebble]");
  assert.equal(plugin.chatLabel("What sound does a cat make"), "Mistral [What sound does…]");
  // A name with no space to cut at is capped hard, never mid-prefix.
  assert.equal(plugin.chatLabel("abcdefghijklmnopqrstuvwxyz"), "Mistral [abcdefghijklmnop…]");
  // A name exactly at the cap is untouched.
  assert.equal(plugin.chatLabel("0123456789abcdef"), "Mistral [0123456789abcdef]");
});

test("a send receipt names the conversation, and so does read_mistral", async function () {
  var stubs = makeStubs();
  await stubs.secureCache.setItem("mistral.connection.v1", "k");
  seedConversations(stubs, [
    { id: "main", title: "Mistral", createdAt: 1, updatedAt: 1, history: [] },
    { id: "c1", title: "pebble", createdAt: 2, updatedAt: 2, history: [] }
  ]);
  var service = plugin.createService(stubs.secureCache, okChat("About 6 grams."), stubs.localStorage);
  var receipt = await service.action({ action: "send_to_agent", args: { message: "protein?", chat_id: "pebble" } });
  assert.equal(receipt.text, "Mistral [pebble]: About 6 grams.");
  var semantic = JSON.parse(receipt.semanticResult);
  assert.equal(semantic.recipientName, "pebble", "semanticResult keeps the full title");
  var read = await service.action({ action: "read_mistral", args: { chat_id: "c1" } });
  assert.equal(read.text, "Mistral [pebble]: About 6 grams.");
  // The built-in conversation keeps Phase 1's plain prefix.
  var plain = await service.action({ action: "send_to_agent", args: { message: "hi", chat_id: "main" } });
  assert.equal(plain.text, "Mistral: About 6 grams.");
});

test("a conversation titled by a long first message is cut at a word boundary in the receipt", async function () {
  var stubs = makeStubs();
  await stubs.secureCache.setItem("mistral.connection.v1", "k");
  var service = plugin.createService(stubs.secureCache, okChat("Meow."), stubs.localStorage);
  var receipt = await service.action({ action: "send_to_agent", args: { message: "What sound does a cat make when it is hungry?", chat_id: "new" } });
  var conversations = plugin.loadConversations(stubs.localStorage);
  assert.equal(conversations[0].title, "What sound does a cat make when it is");
  assert.equal(receipt.text, "Mistral [What sound does…]: Meow.");
});

// --- Phase 2: spoken routing without the word "chat" ---

test("parseTellChatLoose: name and prompt with or without punctuation", function () {
  assert.deepEqual(plugin.parseTellChatLoose("Tell cat, what did we talk about"), { name: "cat", prompt: "what did we talk about" });
  assert.deepEqual(plugin.parseTellChatLoose("tell cat what we talked about"), { name: "cat", prompt: "what we talked about" });
  assert.deepEqual(plugin.parseTellChatLoose("ask cat: status?"), { name: "cat", prompt: "status?" });
  assert.deepEqual(plugin.parseTellChatLoose("tell cat to meow"), { name: "cat", prompt: "meow" });
  assert.deepEqual(plugin.parseTellChatLoose("tell the cat, meow"), { name: "cat", prompt: "meow" });
  assert.equal(plugin.parseTellChatLoose("tell cat"), null, "no prompt is not routing");
  assert.equal(plugin.parseTellChatLoose("tell the new, hi"), null, "creation words are not names");
  assert.equal(plugin.parseTellChatLoose("hello there"), null);
});

test("resolveSpokenName: exact title wins, unique partial routes, several refuse, none is null", function () {
  var conversations = [
    { id: "main", title: "Mistral", createdAt: 1, updatedAt: 1, history: [] },
    { id: "c1", title: "cat", createdAt: 2, updatedAt: 2, history: [] },
    { id: "c2", title: "cat pictures", createdAt: 3, updatedAt: 3, history: [] }
  ];
  assert.equal(plugin.resolveSpokenName(conversations, "cat").id, "c1", "exact beats partial");
  assert.equal(plugin.resolveSpokenName(conversations, "Mistral").id, "main");
  assert.equal(plugin.resolveSpokenName(conversations, "pict").id, "c2", "unique partial");
  assert.equal(plugin.resolveSpokenName(conversations, "dog"), null, "no match is not a name");
  assert.throws(function () { plugin.resolveSpokenName(conversations, "ca"); }, /Several conversations match/);
});

test("\"tell <name>, ...\" without the word \"chat\" routes when the name resolves", async function () {
  var stubs = makeStubs();
  await stubs.secureCache.setItem("mistral.connection.v1", "k");
  seedConversations(stubs, [
    { id: "main", title: "Mistral", createdAt: 1, updatedAt: 1, history: [] },
    { id: "c1", title: "cat", createdAt: 2, updatedAt: 2, history: [] }
  ]);
  var service = plugin.createService(stubs.secureCache, okChat("We talked about naps."), stubs.localStorage);
  var receipt = await service.action({ action: "send_to_agent", args: { message: "Tell cat, what did we talk about" } });
  assert.equal(receipt.conversationId, "c1");
  assert.equal(receipt.text, "Mistral [cat]: We talked about naps.");
  var conversations = plugin.loadConversations(stubs.localStorage);
  var cat = conversations.filter(function (c) { return c.id === "c1"; })[0];
  assert.equal(cat.history[0].content, "what did we talk about", "only the prompt reached the conversation");
});

test("\"tell me a joke\" and other non-names stay plain messages for the default", async function () {
  var stubs = makeStubs();
  await stubs.secureCache.setItem("mistral.connection.v1", "k");
  seedConversations(stubs, [
    { id: "main", title: "Mistral", createdAt: 1, updatedAt: 1, history: [] },
    { id: "c1", title: "cat", createdAt: 2, updatedAt: 2, history: [] }
  ]);
  var service = plugin.createService(stubs.secureCache, okChat("x"), stubs.localStorage);
  await service.config({ type: "set_default", id: "main" });
  var receipt = await service.action({ action: "send_to_agent", args: { message: "tell me a joke" } });
  assert.equal(receipt.conversationId, "main");
  var conversations = plugin.loadConversations(stubs.localStorage);
  var main = conversations.filter(function (c) { return c.id === "main"; })[0];
  assert.equal(main.history[0].content, "tell me a joke", "the whole sentence reached the default conversation");
});

test("an ambiguous spoken name is refused, not guessed", async function () {
  var stubs = makeStubs();
  await stubs.secureCache.setItem("mistral.connection.v1", "k");
  seedConversations(stubs, [
    { id: "main", title: "Mistral", createdAt: 1, updatedAt: 1, history: [] },
    { id: "c1", title: "cat", createdAt: 2, updatedAt: 2, history: [] },
    { id: "c2", title: "cat pictures", createdAt: 3, updatedAt: 3, history: [] }
  ]);
  var service = plugin.createService(stubs.secureCache, okChat("x"), stubs.localStorage);
  await assert.rejects(
    service.action({ action: "send_to_agent", args: { message: "tell ca, hi" } }),
    function (e) { return e.code === "INVALID_ARGS" && /Several conversations match/.test(e.message); }
  );
});

test("\"ask about the login chat bug\" still never routes", async function () {
  var stubs = makeStubs();
  await stubs.secureCache.setItem("mistral.connection.v1", "k");
  seedConversations(stubs, [
    { id: "main", title: "Mistral", createdAt: 1, updatedAt: 1, history: [] },
    { id: "c1", title: "cat", createdAt: 2, updatedAt: 2, history: [] }
  ]);
  var service = plugin.createService(stubs.secureCache, okChat("x"), stubs.localStorage);
  await service.config({ type: "set_default", id: "main" });
  var receipt = await service.action({ action: "send_to_agent", args: { message: "ask about the login chat bug" } });
  assert.equal(receipt.conversationId, "main");
  var conversations = plugin.loadConversations(stubs.localStorage);
  var main = conversations.filter(function (c) { return c.id === "main"; })[0];
  assert.equal(main.history[0].content, "ask about the login chat bug");
});

// --- Phase 3: model, system prompt, max_tokens ---

test("chatModels keeps chat-capable ids and filters the rest out of the picker", function () {
  assert.deepEqual(
    plugin.chatModels(["mistral-5-flash", "mistral-embed-latest", "voxtral-mini-tts-latest", "voxtral-mini-2602", "mistral-code-fim-latest", "mistral-5-large", "mistral-moderation-latest", "mistral-ocr-latest"]),
    ["mistral-5-flash", "mistral-5-large"]
  );
});

test("loadSettings degrades corrupt storage to the defaults and clamps stale values", function () {
  var stubs = makeStubs();
  assert.equal(plugin.loadSettings(stubs.localStorage).model, plugin.DEFAULT_MODEL, "no record yet");
  stubs.localStorage.setItem("mistral.settings.v1", "{not json");
  assert.equal(plugin.loadSettings(stubs.localStorage).model, plugin.DEFAULT_MODEL, "corrupt json degrades");
  stubs.localStorage.setItem("mistral.settings.v1", JSON.stringify({ model: 42, systemPrompt: null, maxTokens: "lots" }));
  var broken = plugin.loadSettings(stubs.localStorage);
  assert.equal(broken.model, plugin.DEFAULT_MODEL, "non-string model falls back");
  assert.ok(broken.systemPrompt.indexOf("smartwatch") >= 0, "null system prompt falls back to the default");
  assert.equal(broken.maxTokens, 500, "non-number maxTokens falls back");
  stubs.localStorage.setItem("mistral.settings.v1", JSON.stringify({ maxTokens: 5000 }));
  assert.equal(plugin.loadSettings(stubs.localStorage).maxTokens, 1000, "out-of-range stored value is clamped on load");
});

test("a send uses the chosen model, system prompt and max_tokens", async function () {
  var stubs = makeStubs();
  await stubs.secureCache.setItem("mistral.connection.v1", "k");
  var bodies = [];
  var fetch = function (url, options) {
    if (url.indexOf("/v1/models") >= 0) {
      return Promise.resolve({ ok: true, status: 200, text: function () { return Promise.resolve(JSON.stringify({ data: [{ id: "mistral-5-flash" }, { id: "mistral-5-large" }] })); } });
    }
    bodies.push(JSON.parse(options.body));
    return Promise.resolve({ ok: true, status: 200, text: function () { return Promise.resolve(JSON.stringify({ choices: [{ message: { content: "ok" } }] })); } });
  };
  var service = plugin.createService(stubs.secureCache, fetch, stubs.localStorage);
  await service.config({ type: "set_model", model: "mistral-5-large" });
  await service.config({ type: "set_system_prompt", systemPrompt: "Answer as a pirate." });
  await service.config({ type: "set_max_tokens", maxTokens: 250 });
  var status = await service.config({ type: "status" });
  assert.equal(status.model, "mistral-5-large");
  assert.equal(status.systemPrompt, "Answer as a pirate.");
  assert.equal(status.maxTokens, 250);
  await service.action({ action: "send_to_agent", args: { message: "hi" } });
  var chat = bodies[bodies.length - 1];
  assert.equal(chat.model, "mistral-5-large");
  assert.equal(chat.max_tokens, 250);
  assert.equal(chat.messages[0].role, "system");
  assert.equal(chat.messages[0].content, "Answer as a pirate.");
});

test("set_model refuses a model the key cannot use, and keeps the previous one", async function () {
  var stubs = makeStubs();
  await stubs.secureCache.setItem("mistral.connection.v1", "k");
  var fetch = function (url) {
    var models = url.indexOf("/v1/models") >= 0
      ? { data: [{ id: "mistral-5-flash" }, { id: "mistral-5-large" }] }
      : { choices: [{ message: { content: "ok" } }] };
    return Promise.resolve({ ok: true, status: 200, text: function () { return Promise.resolve(JSON.stringify(models)); } });
  };
  var service = plugin.createService(stubs.secureCache, fetch, stubs.localStorage);
  await service.config({ type: "set_model", model: "mistral-5-large" });
  await assert.rejects(
    service.config({ type: "set_model", model: "gpt-4" }),
    function (e) { return e.code === "INVALID_ARGS" && /not an available chat model/.test(e.message); }
  );
  // A non-chat model that does exist for the key (TTS) is refused too: it would break sends.
  await assert.rejects(
    service.config({ type: "set_model", model: "mistral-embed-latest" }),
    function (e) { return e.code === "INVALID_ARGS"; }
  );
  var status = await service.config({ type: "status" });
  assert.equal(status.model, "mistral-5-large", "the refusal did not change the stored model");
});

test("set_system_prompt: empty restores the default, long is refused", async function () {
  var stubs = makeStubs();
  await stubs.secureCache.setItem("mistral.connection.v1", "k");
  var service = plugin.createService(stubs.secureCache, stubs.fetch, stubs.localStorage);
  await service.config({ type: "set_system_prompt", systemPrompt: "Be brief." });
  var status = await service.config({ type: "status" });
  assert.equal(status.systemPrompt, "Be brief.");
  var restored = await service.config({ type: "set_system_prompt", systemPrompt: "   " });
  assert.ok(restored.systemPrompt.indexOf("smartwatch") >= 0, "empty restores the built-in prompt");
  await assert.rejects(
    service.config({ type: "set_system_prompt", systemPrompt: "x".repeat(501) }),
    function (e) { return e.code === "INVALID_ARGS" && /at most 500 characters/.test(e.message); }
  );
});

test("set_max_tokens refuses non-integers and out-of-range values", async function () {
  var stubs = makeStubs();
  await stubs.secureCache.setItem("mistral.connection.v1", "k");
  var service = plugin.createService(stubs.secureCache, stubs.fetch, stubs.localStorage);
  var bad = ["500", 49, 1001, 100.5, NaN];
  for (var i = 0; i < bad.length; i++) {
    await assert.rejects(
      service.config({ type: "set_max_tokens", maxTokens: bad[i] }),
      function (e) { return e.code === "INVALID_ARGS" && /whole number between 50 and 1000/.test(e.message); }
    );
  }
  var status = await service.config({ type: "set_max_tokens", maxTokens: 100 });
  assert.equal(status.maxTokens, 100);
});

// --- Phase 2: settings conversation management ---

test("settings: create, rename, default, delete manage the conversation list", async function () {
  var stubs = makeStubs();
  await stubs.secureCache.setItem("mistral.connection.v1", "k");
  var service = plugin.createService(stubs.secureCache, stubs.fetch, stubs.localStorage);
  var created = await service.config({ type: "create_conversation" });
  assert.equal(created.conversations.length, 1);
  assert.equal(created.conversations[0].title, "New chat");
  var id = created.conversations[0].id;
  // A second "New chat" gets a numbered title instead of an ambiguity.
  var second = await service.config({ type: "create_conversation" });
  assert.deepEqual(second.conversations.map(function (c) { return c.title; }), ["New chat 2", "New chat"]);
  await service.config({ type: "rename", id: id, title: "  Projects  " });
  var renamed = await service.config({ type: "status" });
  assert.ok(renamed.conversations.some(function (c) { return c.title === "Projects"; }), "rename trims and applies");
  await service.config({ type: "set_default", id: id });
  assert.equal((await service.config({ type: "status" })).defaultId, id);
  await service.config({ type: "delete_conversation", id: second.conversations[0].id });
  var final = await service.config({ type: "status" });
  assert.deepEqual(final.conversations.map(function (c) { return c.title; }), ["Projects"]);
  assert.equal(final.defaultId, id, "deleting the other conversation kept the default");
});

test("settings: conversation edits validate their input", async function () {
  var stubs = makeStubs();
  await stubs.secureCache.setItem("mistral.connection.v1", "k");
  var service = plugin.createService(stubs.secureCache, stubs.fetch, stubs.localStorage);
  await service.config({ type: "create_conversation" });
  var id = (await service.config({ type: "status" })).conversations[0].id;
  await assert.rejects(service.config({ type: "rename", id: id, title: "   " }), function (e) { return e.code === "INVALID_ARGS"; });
  await assert.rejects(service.config({ type: "rename", id: id, title: "x".repeat(61) }), function (e) { return e.code === "INVALID_ARGS"; });
  await assert.rejects(service.config({ type: "rename", id: "ghost", title: "Nope" }), function (e) { return e.code === "INVALID_ARGS"; });
  await assert.rejects(service.config({ type: "set_default", id: "ghost" }), function (e) { return e.code === "INVALID_ARGS"; });
  await assert.rejects(service.config({ type: "delete_conversation", id: "ghost" }), function (e) { return e.code === "INVALID_ARGS"; });
  // A taken name is refused rather than creating an ambiguity.
  await service.config({ type: "rename", id: id, title: "Projects" });
  await service.config({ type: "create_conversation", title: "Other" });
  var other = (await service.config({ type: "status" })).conversations.find(function (c) { return c.title === "Other"; });
  await assert.rejects(service.config({ type: "rename", id: other.id, title: "projects" }), function (e) {
    return e.code === "INVALID_ARGS" && /already another/.test(e.message);
  });
});

test("a failed send to a settings-created conversation keeps the conversation", async function () {
  var stubs = makeStubs();
  await stubs.secureCache.setItem("mistral.connection.v1", "k");
  var service = plugin.createService(stubs.secureCache, httpError(429), stubs.localStorage);
  await service.config({ type: "create_conversation" });
  await assert.rejects(
    service.action({ action: "send_to_agent", args: { message: "hi", chat_id: "New chat" } }),
    function (e) { return e.code === "RATE_LIMITED"; }
  );
  var conversations = plugin.loadConversations(stubs.localStorage);
  assert.equal(conversations.length, 1, "the user-created empty conversation survives a failed send");
  assert.equal(conversations[0].history.length, 0);
});

test("sign out clears the default conversation too", async function () {
  var stubs = makeStubs();
  await stubs.secureCache.setItem("mistral.connection.v1", "k");
  var service = plugin.createService(stubs.secureCache, okChat("x"), stubs.localStorage);
  await service.action({ action: "send_to_agent", args: { message: "hi" } });
  await service.config({ type: "set_default", id: "main" });
  assert.equal(stubs.localStorage.getItem("mistral.default.v1"), "main");
  await service.config({ type: "sign_out" });
  assert.equal(stubs.localStorage.getItem("mistral.default.v1"), null);
  assert.equal(stubs.localStorage.getItem("mistral.conversations.v1"), null);
});

test("agent/chats lists every conversation, most recent not required", async function () {
  var stubs = makeStubs();
  await stubs.secureCache.setItem("mistral.connection.v1", "k");
  seedConversations(stubs, [
    { id: "main", title: "Mistral", createdAt: 1, updatedAt: 1, history: [] },
    { id: "c1", title: "Work", createdAt: 2, updatedAt: 2, history: [] }
  ]);
  var service = plugin.createService(stubs.secureCache, stubs.fetch, stubs.localStorage);
  var chats = await service.source({ item: "chats" });
  assert.deepEqual(chats.instances.map(function (i) { return i.instanceId; }), ["main", "c1"]);
  assert.deepEqual(chats.instances[1].properties.name.shortText.text, "Work");
});

// --- Phase 2: the settings page's conversation manager ---

function rows(env) {
  return env.els.conversations.children.filter(function (c) { return c.className === "convrow"; });
}

test("settings page: conversations render with the default marked", async function () {
  var env = makePageEnv();
  env.state.configured = true;
  env.state.defaultId = "c1";
  env.state.conversations = [
    { id: "main", title: "Mistral", createdAt: 1, updatedAt: 2 },
    { id: "c1", title: "Work", createdAt: 3, updatedAt: 4 }
  ];
  loadPage(env.fakeDocument, env.fakePebble);
  await tick();
  assert.equal(rows(env).length, 2, "one row per conversation");
  var row0 = rows(env)[0];
  assert.equal(row0.children[0].checked, false);
  assert.equal(row0.children[1].value, "Mistral");
  assert.equal(rows(env)[1].children[0].checked, true, "the default's radio is checked");
});

test("settings page: leaving an edited name renames the conversation", async function () {
  var env = makePageEnv();
  env.state.configured = true;
  env.state.conversations = [{ id: "main", title: "Mistral", createdAt: 1, updatedAt: 2 }];
  loadPage(env.fakeDocument, env.fakePebble);
  await tick();
  var row = rows(env)[0];
  row.children[1].value = "Everyday";
  row.children[1].fire("blur");
  await tick();
  assert.ok(env.sent.some(function (m) { return m.type === "rename" && m.id === "main" && m.title === "Everyday"; }));
  assert.equal(env.els.status.textContent, "Renamed to \u201cEveryday\u201d.");
});

test("settings page: Enter commits an edited name, like leaving the field", async function () {
  var env = makePageEnv();
  env.state.configured = true;
  env.state.conversations = [{ id: "main", title: "Mistral", createdAt: 1, updatedAt: 2 }];
  loadPage(env.fakeDocument, env.fakePebble);
  await tick();
  var input = rows(env)[0].children[1];
  input.value = "Everyday";
  input.fire("keydown", { key: "Enter" });
  await tick();
  assert.ok(env.sent.some(function (m) { return m.type === "rename" && m.title === "Everyday"; }));
  assert.equal(env.els.status.textContent, "Renamed to \u201cEveryday\u201d.");
});

test("settings page: leaving an unchanged name does nothing, silently", async function () {
  var env = makePageEnv();
  env.state.configured = true;
  env.state.conversations = [{ id: "main", title: "Mistral", createdAt: 1, updatedAt: 2 }];
  loadPage(env.fakeDocument, env.fakePebble);
  await tick();
  rows(env)[0].children[1].fire("blur"); // untouched field
  await tick();
  assert.ok(!env.sent.some(function (m) { return m.type === "rename"; }), "no rename was sent");
  assert.equal(env.els.status.textContent, "", "no status noise for a no-op");
});

test("settings page: an emptied name is refused and the field reverts", async function () {
  var env = makePageEnv();
  env.state.configured = true;
  env.state.conversations = [{ id: "main", title: "Mistral", createdAt: 1, updatedAt: 2 }];
  loadPage(env.fakeDocument, env.fakePebble);
  await tick();
  var input = rows(env)[0].children[1];
  input.value = "   ";
  input.fire("blur");
  await tick();
  assert.ok(!env.sent.some(function (m) { return m.type === "rename"; }), "nothing was sent");
  assert.equal(input.value, "Mistral", "the old name is back in the field");
  assert.equal(env.els.status.textContent, "A conversation needs a name.");
});

test("settings page: a refused rename surfaces its error and the field reverts on re-render", async function () {
  var env = makePageEnv();
  env.state.configured = true;
  env.state.conversations = [{ id: "main", title: "Mistral", createdAt: 1, updatedAt: 2 }];
  env.fakePebble.sendMessage = function (ns, message) {
    if (message.type === "status") return Promise.resolve({ configured: true, model: "mistral-5-flash", conversations: env.state.conversations, defaultId: null });
    if (message.type === "rename") {
      return Promise.resolve({ error: "\u201cEveryday\u201d is already another conversation\u2019s name. Choose another.", code: "INVALID_ARGS" });
    }
    return Promise.reject(new Error("unexpected " + message.type));
  };
  loadPage(env.fakeDocument, env.fakePebble);
  await tick();
  var input = rows(env)[0].children[1];
  input.value = "Everyday";
  input.fire("blur");
  await tick();
  assert.equal(env.els.status.textContent, "\u201cEveryday\u201d is already another conversation\u2019s name. Choose another. (INVALID_ARGS)");
  assert.equal(rows(env)[0].children[1].value, "Mistral", "the rebuilt list carries the old name");
});

test("settings page: the default radio sends set_default", async function () {
  var env = makePageEnv();
  env.state.configured = true;
  env.state.conversations = [{ id: "main", title: "Mistral", createdAt: 1, updatedAt: 2 }];
  loadPage(env.fakeDocument, env.fakePebble);
  await tick();
  rows(env)[0].children[0].fire("change");
  await tick();
  assert.ok(env.sent.some(function (m) { return m.type === "set_default" && m.id === "main"; }));
  assert.equal(env.els.status.textContent, "Default conversation: Mistral");
});

test("settings page: delete and new conversation send their messages", async function () {
  var env = makePageEnv();
  env.state.configured = true;
  env.state.conversations = [{ id: "main", title: "Mistral", createdAt: 1, updatedAt: 2 }];
  loadPage(env.fakeDocument, env.fakePebble);
  await tick();
  rows(env)[0].children[3].fire("click"); // Delete (View sits between name and Delete)
  await tick();
  assert.ok(env.sent.some(function (m) { return m.type === "delete_conversation" && m.id === "main"; }));
  assert.equal(env.els.status.textContent, "Deleted \u201cMistral\u201d.");
  env.els.newchat.fire("click");
  await tick();
  assert.ok(env.sent.some(function (m) { return m.type === "create_conversation"; }));
  assert.equal(env.els.status.textContent, "New conversation created.");
});

test("settings page: an empty conversation list explains itself", async function () {
  var env = makePageEnv();
  env.state.configured = true;
  env.state.conversations = [];
  loadPage(env.fakeDocument, env.fakePebble);
  await tick();
  assert.equal(rows(env).length, 0);
  assert.equal(env.els.conversations.children.length, 1, "an explanatory hint");
  assert.ok(/No conversations yet/.test(env.els.conversations.children[0].textContent));
});


// --- 0.4.1: the transcript viewer ---

test("get_transcript returns the stored history, oldest first, without rewriting storage", async function () {
  var stubs = makeStubs();
  var service = plugin.createService(stubs.secureCache, stubs.fetch, stubs.localStorage);
  await stubs.secureCache.setItem("mistral.connection.v1", "k");
  var stored = [
    { id: "main", title: "Mistral", createdAt: 1, updatedAt: 2, history: [
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi there" }
    ] }
  ];
  stubs.localStorage.setItem("mistral.conversations.v1", JSON.stringify(stored));
  var t = await service.config({ type: "get_transcript", id: "main" });
  assert.equal(t.ok, true);
  assert.equal(t.title, "Mistral");
  assert.deepEqual(t.messages, [
    { role: "user", content: "hello" },
    { role: "assistant", content: "hi there" }
  ]);
  assert.equal(stubs.localStorage.getItem("mistral.conversations.v1"), JSON.stringify(stored), "storage untouched");
});

test("get_transcript refuses unconfigured reads and unknown ids", async function () {
  var stubs = makeStubs();
  var service = plugin.createService(stubs.secureCache, stubs.fetch, stubs.localStorage);
  await assert.rejects(service.config({ type: "get_transcript", id: "main" }), function (e) {
    return e.code === "NOT_CONFIGURED";
  });
  await stubs.secureCache.setItem("mistral.connection.v1", "k");
  await assert.rejects(service.config({ type: "get_transcript", id: "ghost" }), function (e) {
    return e.code === "INVALID_ARGS";
  });
});

test("get_transcript reflects a real send round trip", async function () {
  var stubs = makeStubs();
  var service = plugin.createService(stubs.secureCache, okChat("second"), stubs.localStorage);
  await stubs.secureCache.setItem("mistral.connection.v1", "k");
  await service.action({ action: "send_to_agent", args: { message: "first" } });
  var t = await service.config({ type: "get_transcript", id: "main" });
  assert.deepEqual(t.messages, [
    { role: "user", content: "first" },
    { role: "assistant", content: "second" }
  ]);
});

function details(env) {
  return env.els.conversations.children.filter(function (c) { return c.className === "transcript"; });
}

test("settings page: View opens a conversation's transcript with role labels", async function () {
  var env = makePageEnv();
  env.state.configured = true;
  env.state.conversations = [{ id: "main", title: "Mistral", createdAt: 1, updatedAt: 2, messages: [
    { role: "user", content: "hello" },
    { role: "assistant", content: "hi there" }
  ] }];
  loadPage(env.fakeDocument, env.fakePebble);
  await tick();
  rows(env)[0].children[2].fire("click"); // View
  await tick();
  assert.ok(env.sent.some(function (m) { return m.type === "get_transcript" && m.id === "main"; }), "get_transcript was sent");
  var detail = details(env)[0];
  assert.equal(detail.hidden, false, "the transcript is shown");
  var texts = detail.children.map(function (c) { return c.textContent; });
  assert.deepEqual(texts, ["You", "hello", "Mistral", "hi there"], "role labels alternate with the messages");
  assert.equal(detail.children[0].className, "who");
  assert.equal(detail.children[1].className, "msg");
  assert.equal(env.els.status.textContent, "Showing \u201cMistral\u201d: 2 messages.");
});

test("settings page: View toggles closed and switches to another conversation", async function () {
  var env = makePageEnv();
  env.state.configured = true;
  env.state.conversations = [
    { id: "main", title: "Mistral", createdAt: 1, updatedAt: 2, messages: [{ role: "user", content: "in main" }] },
    { id: "c1", title: "Work", createdAt: 3, updatedAt: 4, messages: [{ role: "assistant", content: "in work" }] }
  ];
  loadPage(env.fakeDocument, env.fakePebble);
  await tick();
  rows(env)[0].children[2].fire("click"); // View main
  await tick();
  assert.equal(details(env)[0].hidden, false);
  rows(env)[0].children[2].fire("click"); // View main again: closed
  await tick();
  assert.equal(details(env)[0].hidden, true, "a second View click closes it");
  assert.equal(env.els.status.textContent, "Transcript closed.");
  rows(env)[1].children[2].fire("click"); // View Work
  await tick();
  assert.equal(details(env)[0].hidden, true, "the first stays closed");
  assert.equal(details(env)[1].hidden, false, "the second one opens");
  var texts = details(env)[1].children.map(function (c) { return c.textContent; });
  assert.deepEqual(texts, ["Mistral", "in work"], "the second conversation's messages are shown");
});

test("settings page: transcript content is rendered as text, never parsed as HTML", async function () {
  var env = makePageEnv();
  env.state.configured = true;
  var hostile = "<img src=x onerror=alert(1)><script>evil()</script>";
  env.state.conversations = [{ id: "main", title: "Mistral", createdAt: 1, updatedAt: 2, messages: [
    { role: "user", content: hostile }
  ] }];
  loadPage(env.fakeDocument, env.fakePebble);
  await tick();
  rows(env)[0].children[2].fire("click");
  await tick();
  var detail = details(env)[0];
  detail.children.forEach(function (c) {
    assert.equal(c.id, "<div>", "only div elements are created, never img or script");
  });
  var msg = detail.children.filter(function (c) { return c.className === "msg"; })[0];
  assert.equal(msg.textContent, hostile, "the hostile string appears verbatim as text");
});

test("settings page: a state-changing action closes the open transcript", async function () {
  var env = makePageEnv();
  env.state.configured = true;
  env.state.conversations = [{ id: "main", title: "Mistral", createdAt: 1, updatedAt: 2, messages: [
    { role: "user", content: "hello" }
  ] }];
  loadPage(env.fakeDocument, env.fakePebble);
  await tick();
  rows(env)[0].children[2].fire("click"); // open
  await tick();
  assert.equal(details(env)[0].hidden, false);
  rows(env)[0].children[1].value = "Everyday";
  rows(env)[0].children[1].fire("blur"); // a rename runs through run(), which re-renders
  await tick();
  assert.ok(details(env).every(function (d) { return d.hidden === true; }), "the rebuilt list starts closed");
});

test("settings page: an empty transcript explains itself", async function () {
  var env = makePageEnv();
  env.state.configured = true;
  env.state.conversations = [{ id: "main", title: "Mistral", createdAt: 1, updatedAt: 2, messages: [] }];
  loadPage(env.fakeDocument, env.fakePebble);
  await tick();
  rows(env)[0].children[2].fire("click");
  await tick();
  var detail = details(env)[0];
  assert.equal(detail.hidden, false);
  assert.equal(detail.children.length, 1);
  assert.equal(detail.children[0].textContent, "No messages yet.");
  assert.equal(env.els.status.textContent, "Showing \u201cMistral\u201d: 0 messages.");
});

test("settings page: transcript failures surface in the status line and close the view", async function () {
  var env = makePageEnv();
  env.state.configured = true;
  env.state.conversations = [{ id: "main", title: "Mistral", createdAt: 1, updatedAt: 2, messages: [] }];
  loadPage(env.fakeDocument, env.fakePebble);
  await tick();
  // The conversation vanished between the status render and the View click.
  env.state.conversations = [];
  rows(env)[0].children[2].fire("click");
  await tick();
  assert.equal(env.els.status.textContent, "That conversation no longer exists. Reopen these settings. (INVALID_ARGS)");
  assert.ok(details(env).every(function (d) { return d.hidden === true; }), "nothing is left half-open");
});
