const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const nodeCrypto = require('node:crypto');
const vm = require('node:vm');
const path = require('node:path');

const SOURCE = readFileSync(path.join(__dirname, '..', 'pbw', 'plugin.js'), 'utf8');
const NOW = 1_800_000_000_000;
const API = 'https://chatgpt.com/backend-api';
const SESSION = 'GET https://chatgpt.com/api/auth/session';
const REQUIREMENTS = `POST ${API}/sentinel/chat-requirements`;
const PREPARE = `POST ${API}/f/conversation/prepare`;
const CONVERSATION = `POST ${API}/f/conversation`;
const LIST = `GET ${API}/conversations`;

function accessToken(exp = NOW / 1000 + 3600) {
  const claims = { exp, 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-1', chatgpt_user_id: 'user-1', chatgpt_plan_type: 'plus' } };
  return 'h.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.s';
}

function json(status, body) {
  return { status, json: async () => body, text: async () => JSON.stringify(body) };
}

function sse(status, events) {
  const body = events.map((e) => (typeof e === 'string' ? e : 'data: ' + JSON.stringify(e))).join('\n\n') + '\n\n';
  return { status, text: async () => body };
}

/** A v1 delta stream, as chatgpt.com sends it: a reasoning message, then the reply streamed by appends. */
const REPLY_STREAM = [
  'event: delta_encoding\ndata: "v1"',
  { type: 'resume_conversation_token', token: 'r', conversation_id: 'c-1' },
  { type: 'input_message', input_message: { author: { role: 'user' }, content: { content_type: 'text', parts: ['hi'] } }, conversation_id: 'c-1' },
  'event: delta\ndata: ' + JSON.stringify({ p: '', o: 'add', v: { message: { author: { role: 'assistant' }, recipient: 'all', content: { content_type: 'thoughts', thoughts: [] } }, conversation_id: 'c-1' }, c: 0 }),
  { p: '/message/content/thoughts', o: 'append', v: [{ summary: 'thinking', content: 'secret' }] },
  'event: delta\ndata: ' + JSON.stringify({ p: '', o: 'add', v: { message: { author: { role: 'assistant' }, recipient: 'all', content: { content_type: 'text', parts: [''] } }, conversation_id: 'c-1' }, c: 1 }),
  { p: '/message/content/parts/0', o: 'append', v: 'Hello' },
  { v: ' there' },
  { p: '', o: 'patch', v: [{ p: '/message/content/parts/0', o: 'append', v: '.' }, { p: '/message/status', o: 'replace', v: 'finished_successfully' }] },
  { type: 'message_stream_complete', conversation_id: 'c-1' },
  'data: [DONE]',
];

function fixture({ routes = {}, storage = new Map(), clock = { now: NOW } } = {}) {
  const calls = [], logs = [];
  const backend = {
    [SESSION]: () => json(200, { accessToken: accessToken(), sessionToken: 'session-2' }),
    [LIST]: () => json(200, { items: [] }),
    [`GET ${API}/wham/tasks/list`]: () => json(200, { items: [] }),
    [REQUIREMENTS]: () => json(200, { token: 'chat-token', proofofwork: { required: true, seed: 'seed-1', difficulty: '0fffff' }, turnstile: { required: false } }),
    [PREPARE]: () => json(200, { conduit_token: 'conduit-1' }),
    [CONVERSATION]: () => sse(200, REPLY_STREAM),
    ...routes,
  };
  const fetch = async (url, init = {}) => {
    const key = `${init.method || 'GET'} ${url.split('?')[0]}`;
    calls.push({ key, url, init, body: init.body ? JSON.parse(init.body) : undefined });
    const handler = backend[key];
    assert.ok(handler, 'unexpected request ' + key);
    return handler(init);
  };
  class FakeDate extends Date {}
  FakeDate.now = () => (typeof clock.now === 'function' ? clock.now() : clock.now);
  let action, config, source;
  vm.runInNewContext(SOURCE, {
    fetch, btoa, atob, WebSocket: class {}, Date: FakeDate,
    console: { log: (line) => logs.push(line), error: (line) => logs.push(line) },
    Pebble: {
      secureStorage: {
        getItem: async (k) => (storage.has(k) ? storage.get(k) : null),
        setItem: async (k, v) => { storage.set(k, v); },
        removeItem: async (k) => { storage.delete(k); },
      },
      registerActionHandler: (fn) => (action = fn),
      registerConfigHandler: (fn) => (config = fn),
      registerSourceHandler: (fn) => (source = fn),
    },
  });
  const configure = (message) => new Promise((resolve, reject) =>
    config(message, (r) => (r && r.error ? reject(new Error(r.error)) : resolve(r))));
  const send = (args) => new Promise((resolve) => action(
    { action: 'send_to_agent', args },
    { ok: (value) => resolve({ ok: true, ...value }), error: (code, message) => resolve({ code, message }) },
  ));
  const agentChats = () => new Promise((resolve) => source({ category: 'agent', item: 'chats' }, {
    data: resolve, error: (code, message) => resolve({ code, message }),
  }));
  const signIn = () => configure({ type: 'codex_connect', session_token: 'session-1' });
  const call = (key) => calls.filter((c) => c.key === key).at(-1);
  return { calls, logs, storage, backend, clock, configure, send, agentChats, signIn, call };
}

/** What the server checks: sha3-512 of seed + answer starts at or below the difficulty. */
function solves(token, prefix, seed, difficulty) {
  assert.ok(token.startsWith(prefix));
  const answer = token.slice(prefix.length);
  const hash = nodeCrypto.createHash('sha3-512').update(seed + answer).digest('hex');
  return hash.slice(0, difficulty.length) <= difficulty && JSON.parse(Buffer.from(answer, 'base64').toString('utf8'));
}

test('a new ChatGPT chat is sent the way the web app sends it, and the receipt never quotes the reply', async () => {
  const f = fixture();
  await f.signIn();
  const before = f.calls.length;
  const result = await f.send({ message: 'hello ChatGPT', chat_id: 'new-chat' });
  assert.equal(result.text, 'Started a new ChatGPT chat (chat_id c-1).');
  assert.deepEqual(JSON.parse(result.semanticResult),
    { type: 'MESSAGE_SENT', recipientName: 'ChatGPT', text: 'hello ChatGPT ⌚', contactId: 'c-1' });
  // Besides these, the chat list may be read (to find the new chat's saved message).
  assert.deepEqual(f.calls.slice(before).map((c) => c.key).filter((k) => k !== LIST), [REQUIREMENTS, PREPARE, CONVERSATION]);

  const sent = f.call(CONVERSATION);
  const headers = sent.init.headers;
  assert.equal(headers.Authorization, 'Bearer ' + accessToken());
  assert.equal(headers['ChatGPT-Account-Id'], 'acct-1');
  assert.equal(headers.Accept, 'text/event-stream');
  assert.equal(headers['openai-sentinel-chat-requirements-token'], 'chat-token');
  assert.equal(headers['x-conduit-token'], 'conduit-1');
  assert.match(headers['oai-device-id'], /^[0-9a-f]{8}-[0-9a-f]{4}-4/);
  assert.ok(f.calls.slice(before).every((c) => c.init.headers['oai-device-id'] === headers['oai-device-id']));
  assert.equal(sent.body.action, 'next');
  assert.equal(sent.body.model, 'auto');
  assert.equal(sent.body.parent_message_id, 'client-created-root');
  assert.equal(sent.body.conversation_id, undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(sent.body.messages.map((m) => [m.author.role, m.content]))),
    [['user', { content_type: 'text', parts: ['hello ChatGPT ⌚'] }]]);
  assert.equal(f.call(PREPARE).body.parent_message_id, 'client-created-root');
  assert.ok(solves(f.call(REQUIREMENTS).body.p, 'gAAAAAC', '', ''));
});

test('the proof of work solves a known seed and difficulty, and is left out when not asked for', async () => {
  const f = fixture({ routes: { [REQUIREMENTS]: () => json(200, { token: 't', proofofwork: { required: true, seed: '0.8164', difficulty: '00ffff' } }) } });
  await f.signIn();
  assert.equal((await f.send({ message: 'hi', chat_id: 'new-chat' })).ok, true);
  const config = solves(f.call(CONVERSATION).init.headers['openai-sentinel-proof-token'], 'gAAAAAB', '0.8164', '00ffff');
  assert.ok(config, 'proof does not meet the difficulty');
  assert.equal(config.length, 18);
  assert.equal(config[9], config[3] >> 1);

  f.backend[REQUIREMENTS] = () => json(200, { token: 't', proofofwork: { required: false } });
  await f.send({ message: 'hi', chat_id: 'new-chat' });
  assert.equal(f.call(CONVERSATION).init.headers['openai-sentinel-proof-token'], undefined);
});

test('a turnstile flag still sends', async () => {
  const f = fixture({ routes: { [REQUIREMENTS]: () => json(200, { token: 't', turnstile: { required: true, dx: 'x' } }) } });
  await f.signIn();
  await f.send({ message: 'hi', chat_id: 'new-chat' });
  assert.ok(f.calls.some((c) => c.key === CONVERSATION));
});

test('a 2xx answer without a token logs field names and short reasons only, and names the step', async () => {
  const f = fixture({ routes: { [REQUIREMENTS]: () => json(200, { persona: 'chatgpt-freeaccount', detail: { token: 'secret-1' }, account_id: 'secret-3' }) } });
  await f.signIn();
  const requirements = await f.send({ message: 'hi', chat_id: 'new-chat' });
  assert.equal(requirements.message, 'ChatGPT did not accept a new message (requirements). Try again later.');
  f.backend[REQUIREMENTS] = () => json(200, { token: 't' });
  f.backend[PREPARE] = () => json(200, { status: 'blocked', message: 'secret-2', items: ['secret-4'] });
  const prepare = await f.send({ message: 'hi', chat_id: 'new-chat' });
  assert.match(prepare.message, /\(prepare\)/);
  assert.ok(f.logs.includes('ChatGPT POST /sentinel/chat-requirements gave no token: persona="chatgpt-freeaccount", detail:object, account_id:string'), f.logs.join('\n'));
  assert.ok(f.logs.includes('ChatGPT POST /f/conversation/prepare gave no token: status="blocked", message:string, items:array'), f.logs.join('\n'));
  assert.ok(!f.logs.some((l) => /secret-/.test(l)));
});

test('prepare answering ok with no conduit token sends without one; empty lists and sign-in log the plan only', async () => {
  const f = fixture({ routes: { [PREPARE]: () => json(200, { status: 'ok', conduit_token: null }) } });
  await f.signIn();
  const result = await f.send({ message: 'hi', chat_id: 'new-chat' });
  assert.equal(result.text, 'Started a new ChatGPT chat (chat_id c-1).');
  assert.equal(f.call(CONVERSATION).init.headers['x-conduit-token'], undefined);
  assert.ok(f.logs.includes('ChatGPT signed in, plan plus'), f.logs.join('\n'));
  assert.ok(f.logs.includes('ChatGPT prepare ok without a conduit token, plan plus'), f.logs.join('\n'));

  f.backend[LIST] = () => json(200, { items: [{ id: 'secret-1', title: 'secret-2', is_archived: true }], total: 1 });
  await f.configure({ type: 'codex_chats' });
  assert.ok(f.logs.includes('ChatGPT listed no chats: items 1, total 1, plan plus'), f.logs.join('\n'));
  f.backend[LIST] = () => json(200, { detail: 'secret-3' });
  await f.configure({ type: 'codex_chats' });
  assert.ok(f.logs.includes('ChatGPT listed no chats: items missing, total none, plan plus'), f.logs.join('\n'));
  assert.ok(!f.logs.some((l) => /secret-/.test(l)));
});

test('an Arkose check or an unsolvable proof of work refuses the send before anything is posted', async () => {
  const f = fixture({ routes: { [REQUIREMENTS]: () => json(200, { token: 't', arkose: { required: true, dx: 'x' } }) } });
  await f.signIn();
  const arkose = await f.send({ message: 'hi', chat_id: 'new-chat' });
  assert.equal(arkose.code, 'PERMISSION_DENIED');
  assert.match(arkose.message, /ChatGPT app/);

  let t = NOW;
  f.clock.now = () => (t += 1000);
  f.backend[REQUIREMENTS] = () => json(200, { token: 't', proofofwork: { required: true, seed: 's', difficulty: '00000000' } });
  const hard = await f.send({ message: 'hi', chat_id: 'new-chat' });
  assert.equal(hard.code, 'PERMISSION_DENIED');
  assert.ok(!f.calls.some((c) => c.key === CONVERSATION || c.key === PREPARE));
});

test('an existing chat from agent/chats continues from its current message, also when named by title', async () => {
  const f = fixture({ routes: {
    [LIST]: () => json(200, { items: [
      { id: 'c-9', title: 'Trip plans', update_time: '2027-01-15T08:00:00Z' },
      { id: 'c-old', title: 'Old', update_time: '2026-01-15T08:00:00Z', is_archived: true },
    ] }),
    [`GET ${API}/conversation/c-9`]: () => json(200, { current_node: 'node-7', mapping: {} }),
  } });
  await f.signIn();
  const listed = await f.agentChats();
  assert.deepEqual(Array.from(listed.instances, (i) => [i.instanceId, i.properties.name.shortText.text]),
    [['new-chat', 'New ChatGPT chat'], ['c-9', 'Trip plans']]);
  for (const chat_id of ['c-9', 'trip']) {
    const result = await f.send({ message: 'add Lisbon', chat_id });
    assert.equal(result.text, 'Sent to ChatGPT chat "Trip plans".');
    assert.deepEqual(JSON.parse(result.semanticResult),
      { type: 'MESSAGE_SENT', recipientName: 'Trip plans', text: 'add Lisbon ⌚', contactId: 'c-9' });
    const body = f.call(CONVERSATION).body;
    assert.equal(body.conversation_id, 'c-9');
    assert.equal(body.parent_message_id, 'node-7');
    assert.equal(f.call(PREPARE).body.conversation_id, 'c-9');
  }
});

test('a stream of full message snapshots is read too, and a stream that only errors is reported as uncertain', async () => {
  const snapshot = (text, extra = {}) => ({ message: { author: { role: 'assistant' }, recipient: 'all', content: { content_type: 'text', parts: [text] } }, conversation_id: 'c-2', ...extra });
  const f = fixture({ routes: { [CONVERSATION]: () => sse(200, [snapshot('Hi'), snapshot('Hi you'), 'data: [DONE]']) } });
  await f.signIn();
  assert.equal((await f.send({ message: 'x', chat_id: 'new-chat' })).text, 'Started a new ChatGPT chat (chat_id c-2).');

  f.backend[CONVERSATION] = () => sse(200, [{ conversation_id: 'c-2', error: 'Something went wrong' }, 'data: [DONE]']);
  assert.match((await f.send({ message: 'x', chat_id: 'new-chat' })).message, /did not confirm/);
  assert.ok(f.logs.includes('ChatGPT POST /f/conversation not confirmed: conversation true, reply false, done true, error yes'), f.logs.join('\n'));
  f.backend[CONVERSATION] = () => sse(200, [{ error: 'rate_limited' }, 'data: [DONE]']);
  await f.send({ message: 'x', chat_id: 'new-chat' });
  assert.ok(f.logs.includes('ChatGPT POST /f/conversation not confirmed: conversation false, reply false, done true, error rate_limited'), f.logs.join('\n'));
  f.backend[CONVERSATION] = () => sse(403, []);
  assert.equal((await f.send({ message: 'x', chat_id: 'new-chat' })).code, 'PERMISSION_DENIED');
});

test('a stream that ends without finishing the reply is still a plain receipt', async () => {
  const f = fixture({ routes: { [CONVERSATION]: () => sse(200, [
    { p: '', o: 'add', v: { message: { author: { role: 'assistant' }, recipient: 'all', content: { content_type: 'text', parts: ['x'.repeat(400)] } }, conversation_id: 'c-3' } },
  ]) } });
  await f.signIn();
  assert.equal((await f.send({ message: 'x', chat_id: 'new-chat' })).text, 'Started a new ChatGPT chat (chat_id c-3).');
});

/** ChatGPT's reply still streaming: CoreApp's fetch only resolves once it has, past the host's 20 s limit (MOB-17384). */
const STREAMING = () => new Promise(() => {});
const TRIP = { [LIST]: () => json(200, { items: [{ id: 'c-9', title: 'Trip plans' }] }) };
/** A chat whose mapping holds the sent user message once [saved()] says so, as ChatGPT kept the client id on November 18, 2026. */
function chatWith(f, saved) {
  return () => {
    const sent = f.call(CONVERSATION);
    const id = sent && sent.body.messages[0].id;
    return json(200, { current_node: 'node-7', mapping: saved() && id ? { [id]: { id, message: { id, author: { role: 'user' } }, parent: 'node-7' } } : {} });
  };
}

test('a reply still streaming to an existing chat is confirmed by the saved message, not by waiting for the whole reply', async () => {
  let reads = 0;
  const f = fixture({ routes: { ...TRIP, [CONVERSATION]: STREAMING } });
  f.backend[`GET ${API}/conversation/c-9`] = chatWith(f, () => ++reads > 2);
  await f.signIn();
  const result = await f.send({ message: 'add Lisbon', chat_id: 'c-9' });
  assert.equal(result.text, 'Sent to ChatGPT chat "Trip plans".');
  assert.equal(JSON.parse(result.semanticResult).contactId, 'c-9');
  assert.equal(f.calls.filter((c) => c.key === CONVERSATION).length, 1);
});

test('a new chat still streaming is found as the listed chat holding the sent message', async () => {
  let listed = 0, reads = 0;
  const f = fixture({ routes: {
    [CONVERSATION]: STREAMING,
    [LIST]: () => json(200, { items: ++listed === 1 ? [{ id: 'c-old' }] : [{ id: 'c-other' }, { id: 'c-new' }, { id: 'c-old' }] }),
    [`GET ${API}/conversation/c-other`]: () => json(200, { current_node: 'x', mapping: {} }),
  } });
  f.backend[`GET ${API}/conversation/c-new`] = chatWith(f, () => ++reads > 1);
  await f.signIn();
  const result = await f.send({ message: 'hello', chat_id: 'new-chat' });
  assert.equal(result.text, 'Started a new ChatGPT chat (chat_id c-new).');
  assert.equal(JSON.parse(result.semanticResult).contactId, 'c-new');
  assert.ok(!f.calls.some((c) => c.key === `GET ${API}/conversation/c-old`));
});

test('a stream that ends while a read is stalled decides at once, and reads stay within 30 requests', async () => {
  let details = 0;
  const f = fixture({ routes: TRIP });
  f.backend[`GET ${API}/conversation/c-9`] = () => (++details === 1 ? json(200, { current_node: 'node-7', mapping: {} }) : new Promise(() => {}));
  await f.signIn();
  assert.equal((await f.send({ message: 'x', chat_id: 'c-9' })).text, 'Sent to ChatGPT chat "Trip plans".');

  // A new chat among five other new ones without the message: the list and detail reads together count.
  let release;
  const g = fixture({ routes: {
    [CONVERSATION]: () => new Promise((resolve) => { release = () => resolve(sse(200, REPLY_STREAM)); }),
    [LIST]: () => json(200, { items: ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id: g.calls.some((c) => c.key === CONVERSATION) ? id : 'old-' + id })) }),
  } });
  for (const id of 'abcde') g.backend[`GET ${API}/conversation/${id}`] = () => json(200, { current_node: 'x', mapping: {} });
  await g.signIn();
  const sending = g.send({ message: 'x', chat_id: 'new-chat' });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const posted = g.calls.findIndex((c) => c.key === CONVERSATION);
  assert.equal(g.calls.length - posted - 1, 30);
  release();
  assert.equal((await sending).text, 'Started a new ChatGPT chat (chat_id c-1).');
});

test('a refused POST wins over a read that shows the message', async () => {
  const f = fixture({ routes: { ...TRIP, [CONVERSATION]: () => json(409, {}) } });
  f.backend[`GET ${API}/conversation/c-9`] = chatWith(f, () => true);
  await f.signIn();
  const result = await f.send({ message: 'add Lisbon', chat_id: 'c-9' });
  assert.equal(result.code, 'PLUGIN_UNAVAILABLE');
  assert.match(result.message, /HTTP 409/);
});

test('a near-expiry sign-in renews once and the whole send uses the renewed token', async () => {
  const storage = new Map();
  const f = fixture({ storage });
  await f.signIn();
  const saved = JSON.parse(storage.get('chatgpt.codex.session.v1'));
  saved.expiresAt = NOW + 60_000;
  saved.accessToken = 'old-token';
  storage.set('chatgpt.codex.session.v1', JSON.stringify(saved));
  f.backend[SESSION] = () => json(200, { accessToken: accessToken(NOW / 1000 + 7200), sessionToken: 'session-3' });
  const before = f.calls.length;
  assert.equal((await f.send({ message: 'x', chat_id: 'new-chat' })).ok, true);
  const during = f.calls.slice(before);
  assert.deepEqual(during.map((c) => c.key).filter((k) => k !== LIST), [SESSION, REQUIREMENTS, PREPARE, CONVERSATION]);
  assert.equal(during[0].init.headers.Cookie, '__Secure-next-auth.session-token=session-2');
  assert.ok(during.slice(1).every((c) => c.init.headers.Authorization === 'Bearer ' + accessToken(NOW / 1000 + 7200)));
  assert.equal(JSON.parse(storage.get('chatgpt.codex.session.v1')).sessionToken, 'session-3');
});

test('without a ChatGPT sign-in, a new chat asks to sign in and is not listed', async () => {
  const f = fixture();
  assert.equal((await f.send({ message: 'x', chat_id: 'new-chat' })).code, 'AUTH_REQUIRED');
  assert.deepEqual(Array.from((await f.agentChats()).instances || []), []);
});

const permissions = (states) => ({ query: async (key) => states[key] ?? 'granted' });
const UNCERTAIN = ' If sending, delivery may be uncertain; check before trying again.';
const notAllowed = (url) => Object.assign(new Error('fetch not allowed: ' + url), { name: 'NotAllowedError' });

test('reach: with Pebble.permissions, the first domain not granted is named for sure, without any request', async () => {
  const reach = require('../src/reach.js');
  const request = () => { throw new Error('no request expected'); };
  assert.equal(await reach.blockedHost(request, permissions({})), null);
  assert.deepEqual(await reach.blockedHost(request, permissions({ 'Internet/auth.openai.com': 'denied' })), { host: 'auth.openai.com', sure: true });
  assert.deepEqual(await reach.blockedHost(request, permissions({ 'Internet/chatgpt.com': 'prompt', 'Internet/auth.openai.com': 'denied' })), { host: 'chatgpt.com', sure: true });
});

test('reach: without it, first failure wins as a guess, a stalled probe does not block, and an unreachable send names the domain', async () => {
  const reach = require('../src/reach.js');
  const { withBlockedHost, safeError } = require('../src/plugin-entry.js');
  const memory = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k) }; };
  assert.equal(await reach.blockedHost(async () => ({ status: 403 }), null), null);
  assert.deepEqual(await reach.blockedHost(() => Promise.reject(new TypeError('blocked')), null), { host: 'chatgpt.com', sure: false });
  reach.PROBES.push(['stalled.example', 'https://stalled.example/']);
  try {
    assert.equal((await reach.blockedHost((url) => url.includes('stalled') ? new Promise(() => {}) : Promise.reject(new TypeError('blocked')), null)).host, 'chatgpt.com');
  } finally {
    reach.PROBES.pop();
  }
  const storage = memory();
  await reach.checkReach(storage, () => Promise.reject(new TypeError('blocked')));
  assert.deepEqual(reach.lastBlocked(storage), { host: 'chatgpt.com', sure: false });
  const network = new TypeError('fetch failed');
  assert.equal(withBlockedHost(network, safeError(network), storage, () => new Promise(() => {})).message,
    'ChatGPT doesn\'t have permission to connect to chatgpt.com. Turn on "Connect to chatgpt.com" in ChatGPT\'s Permissions, or check your internet connection.' + UNCERTAIN);
  const coded = Object.assign(new Error('ChatGPT returned an error (HTTP 500).'), { code: 'PLUGIN_UNAVAILABLE' });
  assert.equal(withBlockedHost(coded, safeError(coded), storage, () => {}).message, coded.message);
  await reach.checkReach(storage, async () => ({ status: 200 }));
  assert.equal(reach.lastBlocked(storage), null);
  storage.setItem('chatgpt.blocked.v1', 'chatgpt.com');
  assert.equal(reach.lastBlocked(storage), null);
});

test('reach: a request refused as not allowed names its declared domain for sure, with no cached check', async () => {
  const reach = require('../src/reach.js');
  assert.deepEqual(reach.notAllowedHost(notAllowed('https://auth.openai.com/oauth/token')), { host: 'auth.openai.com', sure: true });
  assert.equal(reach.notAllowedHost(new TypeError('fetch failed')), null);
  const f = fixture({ routes: { [CONVERSATION]: () => { throw notAllowed(API + '/f/conversation'); } } });
  await f.signIn();
  assert.deepEqual(await f.send({ message: 'hi', chat_id: 'new-chat' }), { code: 'PLUGIN_UNAVAILABLE',
    message: 'ChatGPT doesn\'t have permission to connect to chatgpt.com. Turn on "Connect to chatgpt.com" in ChatGPT\'s Permissions.' + UNCERTAIN });
});
