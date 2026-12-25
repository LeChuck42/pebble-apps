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

test("unconfigured sends fail cleanly with NOT_CONFIGURED", async function () {
  var stubs = makeStubs();
  var service = plugin.createService(stubs.secureCache, stubs.fetch, stubs.localStorage);
  await assert.rejects(
    service.action({ action: "send_to_agent", message: "hello" }),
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
  assert.throws(function () { service.source({ item: "nope" }); }, /UNKNOWN_ITEM|Unknown source item/);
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
    service.action({ action: "send_to_agent", message: "hello" }),
    function (err) { return err.code === "RATE_LIMITED"; }
  );
  var conversations = plugin.loadConversations(stubs.localStorage);
  assert.equal(conversations.length, 0);
});

test("error mapping: 401, 429, malformed choices, network", async function () {
  var stubs = makeStubs();
  await stubs.secureCache.setItem("mistral.connection.v1", "k");
  var service401 = plugin.createService(stubs.secureCache, httpError(401), stubs.localStorage);
  await assert.rejects(service401.action({ action: "send_to_agent", message: "x" }), function (e) { return e.code === "AUTH_FAILED"; });
  var service429 = plugin.createService(stubs.secureCache, httpError(429), stubs.localStorage);
  await assert.rejects(service429.action({ action: "send_to_agent", message: "x" }), function (e) { return e.code === "RATE_LIMITED"; });
  var malformed = function () {
    return Promise.resolve({ ok: true, status: 200, text: function () { return Promise.resolve(JSON.stringify({ choices: [] })); } });
  };
  var serviceBad = plugin.createService(stubs.secureCache, malformed, stubs.localStorage);
  await assert.rejects(serviceBad.action({ action: "send_to_agent", message: "x" }), function (e) { return e.code === "API_ERROR"; });
  var serviceNet = plugin.createService(stubs.secureCache, stubs.fetch, stubs.localStorage);
  await assert.rejects(serviceNet.action({ action: "send_to_agent", message: "x" }), function (e) { return e.code === "NETWORK"; });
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

test("save_key validates with Mistral and stores only accepted keys", async function () {
  var stubs = makeStubs();
  var good = function () {
    return Promise.resolve({ ok: true, status: 200, text: function () { return Promise.resolve(JSON.stringify({ data: [{ id: "mistral-5-flash" }] })); } });
  };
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

test("configured status flips when a key is saved and clears on sign out", async function () {
  var stubs = makeStubs();
  var good = function () {
    return Promise.resolve({ ok: true, status: 200, text: function () { return Promise.resolve(JSON.stringify({ data: [] })); } });
  };
  var service = plugin.createService(stubs.secureCache, good, stubs.localStorage);
  assert.equal(service.source({ item: "configured" }).configured, false);
  await service.config({ type: "save_key", key: "k" });
  assert.equal(service.source({ item: "configured" }).configured, true);
  await service.config({ type: "sign_out" });
  assert.equal(service.source({ item: "configured" }).configured, false);
});

test("agent/chats lists stored conversations only when configured", async function () {
  var stubs = makeStubs();
  var service = plugin.createService(stubs.secureCache, okChat("x"), stubs.localStorage);
  stubs.localStorage.setItem("mistral.conversations.v1", JSON.stringify([{ id: "main", title: "Mistral", history: [] }]));
  assert.deepEqual(service.source({ item: "chats" }), []);
  await service.config({ type: "save_key", key: "k" });
  assert.deepEqual(service.source({ item: "chats" }), [{ instanceId: "main", name: "Mistral" }]);
});

test("corrupt conversation storage degrades to an empty list", async function () {
  var stubs = makeStubs();
  await stubs.secureCache.setItem("mistral.connection.v1", "k");
  var service = plugin.createService(stubs.secureCache, stubs.fetch, stubs.localStorage);
  stubs.localStorage.setItem("mistral.conversations.v1", "{not json");
  assert.deepEqual(service.source({ item: "chats" }), []);
  stubs.localStorage.setItem("mistral.conversations.v1", JSON.stringify([{ id: 5, title: "nope", history: "yes" }]));
  assert.deepEqual(service.source({ item: "chats" }), []);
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
  await assert.rejects(service.action({ action: "send_to_agent", message: "x" }), function (e) {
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
  var receipt = await service.action({ action: "send_to_agent", message: "hi" });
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
