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
    fetch: function () { throw new Error("network disabled in unit tests"); }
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

test("configured status flips when a key is saved and clears on sign out", async function () {
  var stubs = makeStubs();
  var service = plugin.createService(stubs.secureCache, stubs.fetch, stubs.localStorage);
  assert.equal(service.source({ item: "configured" }).configured, false);
  await service.config({ type: "save_key", key: "  test-key  " });
  assert.equal(service.source({ item: "configured" }).configured, true);
  await service.config({ type: "sign_out" });
  assert.equal(service.source({ item: "configured" }).configured, false);
});

test("agent/chats lists stored conversations only when configured", async function () {
  var stubs = makeStubs();
  var service = plugin.createService(stubs.secureCache, stubs.fetch, stubs.localStorage);
  stubs.localStorage.setItem("mistral.conversations.v1", JSON.stringify([{ id: "c1", title: "Work" }]));
  assert.deepEqual(service.source({ item: "chats" }), []);
  await service.config({ type: "save_key", key: "k" });
  assert.deepEqual(service.source({ item: "chats" }), [{ instanceId: "c1", name: "Work" }]);
});

test("corrupt conversation storage degrades to an empty list", async function () {
  var stubs = makeStubs();
  var service = plugin.createService(stubs.secureCache, stubs.fetch, stubs.localStorage);
  stubs.localStorage.setItem("mistral.conversations.v1", "{not json");
  await service.config({ type: "save_key", key: "k" });
  assert.deepEqual(service.source({ item: "chats" }), []);
  stubs.localStorage.setItem("mistral.conversations.v1", JSON.stringify({ no: "array" }));
  assert.deepEqual(service.source({ item: "chats" }), []);
})
