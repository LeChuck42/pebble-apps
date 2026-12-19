const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../src/plugin/index.js'), 'utf8');

async function fixture() {
  const { generateKeyPair, exportPublicKey, openDaemonSecureChannel } = await import('@getpaseo/relay/e2ee');
  const keys = generateKeyPair();
  const offer = {
    v: 2, serverId: 'srv_test', daemonPublicKeyB64: exportPublicKey(keys.publicKey),
    relay: { endpoint: 'relay.paseo.sh:443', useTls: true }, minimumSecurityMode: 'protected',
  };
  const code = (changes = {}) => Buffer.from(JSON.stringify({ ...offer, ...changes })).toString('base64url');
  const link = 'https://app.paseo.sh/#offer=' + code();
  const secure = new Map(), frames = [], wire = [], handlers = {}, options = {};
  class Socket {
    constructor(url) {
      this.url = url;
      const transport = this.transport = {
        send: data => setImmediate(() => this.onmessage({ data })),
        close: () => this.close(),
      };
      const daemon = openDaemonSecureChannel(transport, {
        daemonKeyPair: keys, minimumMode: 'protected',
        events: { onmessage: async data => {
          const channel = await daemon;
          assert.equal(channel.securityMode(), 'protected');
          const frame = JSON.parse(data);
          frames.push(frame);
          const reply = message => channel.send(JSON.stringify({ type: 'session', message }));
          if (frame.type === 'hello') {
            if (options.reject) return channel.send(JSON.stringify({ type: 'hello.rejected', reason: 'incorrect_password' }));
            return reply({ type: 'status', payload: { status: 'server_info', serverId: options.serverId || offer.serverId, hostname: 'devbox' } });
          }
          const { type, requestId } = frame.message;
          if (type === 'fetch_workspaces_request') {
            const entries = options.workspaces || [{ id: 'w1', name: 'General DemoShop', projectDisplayName: 'DemoShop', workspaceDirectory: '/work' }];
            return reply({ type: 'fetch_workspaces_response', payload: { requestId, entries } });
          }
          if (type === 'fetch_agents_request') {
            const entries = (options.agents || []).map(agent => ({ agent }));
            return reply({ type: 'fetch_agents_response', payload: { requestId, entries } });
          }
          if (options.drop) return this.close();
          if (type === 'send_agent_message_request') {
            return reply({ type: 'send_agent_message_response', payload: {
              requestId, agentId: frame.message.agentId, accepted: true, ...options.receipt,
            } });
          }
          await reply({ type: 'rpc_error', payload: { requestId: 'other', error: 'unrelated' } });
          return reply({ type: 'agent.create.response', payload: { requestId, agent: { title: 'Login bug' } } });
        } },
      });
      setImmediate(() => this.onopen());
    }
    send(data) {
      wire.push(data);
      setImmediate(() => this.transport.onmessage({ data, isBinary: false }));
    }
    close() {
      if (!this.closed) {
        this.closed = true;
        setImmediate(() => this.onclose({ code: 1000 }));
      }
    }
  }
  // Match Pebble's timer-free plugin sandbox. Run the actual packaged crypto bundle.
  vm.runInNewContext(source, {
    console: { log() {} }, WebSocket: Socket, crypto, TextEncoder, TextDecoder, Uint8Array, ArrayBuffer, atob, btoa,
    Pebble: {
      secureStorage: { getItem: k => secure.get(k), setItem: (k,v) => secure.set(k,v), removeItem: k => secure.delete(k) },
      registerSourceHandler(h) { handlers.source = h; },
      registerActionHandler(h) { handlers.action = h; },
      registerConfigHandler(h) { handlers.config = h; },
      refreshSources() {},
    },
  });
  const config = message => new Promise(resolve => handlers.config(message, resolve));
  const act = (task, workspace) => new Promise(resolve => handlers.action(
    { action: 'send_to_agent', args: { message: task, chat_id: workspace, title: 'Login bug' } },
    { ok: resolve, error: (code, error) => resolve({ code, error }) },
  ));
  return { options, link, code, secure, frames, wire, config, act, handlers };
}

test('paste, discover workspaces, start one task over protected relay, disconnect', async () => {
  const { config, link, frames, act, wire, secure } = await fixture();
  assert.equal((await act('x')).code, 'AUTH_REQUIRED');
  const saved = await config({ type: 'save', link, password: 'secret-pass' });
  assert.equal(saved.hostname, 'devbox');
  assert.equal(saved.choices[0].id, 'w1');
  assert.equal(frames.length, 2);
  assert.equal(frames[1].message.type, 'fetch_workspaces_request');
  assert.equal((await act(' ')).code, 'INVALID_ARGS');
  assert.match((await act('Fix login')).text, /Login bug/);
  assert.equal(frames[2].auth.password, 'secret-pass');
  const task = frames.at(-1).message;
  assert.equal(task.workspaceId, 'w1');
  assert.equal(task.type, 'agent.create.request');
  assert.ok(task.idempotencyKey && task.requestId);
  assert.equal(task.initialPrompt, 'Fix login');
  assert.deepEqual(task.config, { cwd: '/work', provider: 'claude', modeId: 'auto', title: 'Login bug' });
  assert.doesNotMatch(JSON.stringify(wire), /secret-pass|Fix login/);
  assert.doesNotMatch(JSON.stringify(await config({ type: 'status' })), /secret-pass|srv_test/);
  await config({ type: 'disconnect' });
  assert.equal(secure.size, 0);
});

test('raw code, model selection and no retry after lost receipt', async () => {
  const { config, code, options, act, frames } = await fixture();
  await config({ type: 'save', link: code(), provider: 'claude/opus' });
  options.drop = true;
  assert.match((await act('x')).error, /before retrying/);
  assert.equal(frames.filter(f => f.message?.type === "agent.create.request").length, 1);
  assert.equal(frames.at(-1).message.config.model, 'opus');
});

test('invalid offers never connect and failed replacements preserve pairing and isolate passwords', async () => {
  const { config, link, code, options, frames, secure } = await fixture();
  for (const bad of ['bad', code({ relay: { endpoint: 'other.test', useTls: true } }), code({ v: 3 })]) {
    assert.ok((await config({ type: 'save', link: bad })).error);
  }
  assert.equal(frames.length, 0);
  await config({ type: 'save', link, password: 'secret' });
  const before = [...secure];
  options.reject = true;
  assert.match((await config({ type: 'save', link: code({ serverId: 'srv_other' }) })).error, /password/);
  assert.equal(frames.at(-1).auth, undefined);
  options.reject = false;
  options.serverId = 'srv_wrong';
  assert.match((await config({ type: 'save', link })).error, /identity/);
  assert.deepEqual([...secure], before);
});

test('spoken names select workspace ID and newest matching agent settings without copying permissions', async () => {
  const { config, link, act, options, frames } = await fixture();
  options.workspaces = [
    { id: 'w1', projectId: 'p', name: 'General DemoShop', projectDisplayName: 'DemoShop', workspaceDirectory: '/work' },
    { id: 'w2', projectId: 'p', name: 'Checkout App', projectDisplayName: 'DemoShop', workspaceDirectory: '/work' },
    { id: 'w3', activityAt: '2026-12-15', projectId: 'q', name: 'WeatherKit', projectDisplayName: 'WeatherKit', workspaceDirectory: '/os' },
  ];
  options.agents = [
    { workspaceId: 'w2', provider: 'claude' },
    { workspaceId: 'w1', provider: 'codex', model: 'gpt-x', thinkingOptionId: 'high', modeId: 'auto', systemPrompt: 'private' },
  ];
  await config({ type: 'save', link });
  const preview = await config({ type: 'preview', phrase: 'Start a coding job in Demo Shop to fix login' });
  assert.match(preview.text, /General DemoShop · General workspace · codex · gpt-x · high/);
  assert.equal(frames.filter(f => f.message?.type === 'agent.create.request').length, 0);
  await act('Fix login', 'Demo Shop');
  assert.equal(frames.at(-1).message.workspaceId, 'w1');
  assert.deepEqual(frames.at(-1).message.config, {
    provider: 'codex', model: 'gpt-x', thinkingOptionId: 'high', modeId: 'auto', cwd: '/work', title: 'Login bug',
  });
  await act('Start a new job in Checkout App to fix login');
  assert.equal(frames.at(-1).message.workspaceId, 'w2');
  await act('Create a new task for Weather Kit to fix login');
  assert.equal(frames.at(-1).message.workspaceId, 'w3');
  await act('fix login');
  assert.equal(frames.at(-1).message.workspaceId, 'w3');
  await config({ type: 'save', workspaceId: 'w2' });
  await act('fix login');
  assert.equal(frames.at(-1).message.workspaceId, 'w2');
  assert.match((await act('fix login', 'unknown')).error, /No matching workspace/);
  await act('Compare Demo Shop and Weather Kit');
  assert.equal(frames.at(-1).message.workspaceId, 'w3');
  assert.equal(frames.filter(f => f.message?.type === 'agent.create.request').length, 6);
});

test('Index button destination lists workspaces and honors the pinned ID over other project mentions', async () => {
  const { config, handlers, options, link, frames } = await fixture();
  options.workspaces = [
    { id: 'w1', name: 'Checkout', projectDisplayName: 'DemoShop', workspaceDirectory: '/a' },
    { id: 'w2', name: 'WeatherKit', projectDisplayName: 'WeatherKit', workspaceDirectory: '/b' },
  ];
  await config({ type: 'save', link });
  const data = await new Promise(resolve => handlers.source({ category: 'agent', item: 'chats' }, { data: resolve }));
  assert.equal(data.instances[0].properties.name.shortText.text, 'DemoShop / Checkout');
  const args = { message: 'Check compatibility with Weather Kit', chat_id: data.instances[0].instanceId };
  await handlers.action({ action: 'send_to_agent', args }, { ok() {}, error: assert.fail });
  assert.equal(frames.at(-1).message.workspaceId, 'w1');
  assert.equal(frames.at(-1).message.initialPrompt, args.message);
});

test('shared folders group by status, honor project defaults, preserve specificity and resolve ties by activity', async () => {
  const { config, link, options, frames } = await fixture();
  const make = (id, project, name, status, pinnedAt = null) => ({
    id, projectId: project, projectDisplayName: project, name, status, pinnedAt, workspaceDirectory: '/' + project,
  });
  options.workspaces = [
    make('a', 'DemoShop', 'General DemoShop', 'attention'),
    make('b', 'DemoShop', 'Mobile Checkout', 'running', '2026-01-01'),
    make('c', 'DemoShop', 'Checkout app', 'done'),
    make('d', 'Sample-apps', 'Sample-apps', 'done'),
    make('e', 'Sample-apps', 'Plugins', 'running'),
    make('f', 'files', 'travel', 'attention'),
    make('g', 'files', 'finances', 'done'),
    make('h', 'files', 'background', 'running'),
  ];
  options.workspaces[0].activityAt = '2026-12-15';
  options.workspaces[1].activityAt = '2026-12-01';
  options.workspaces[2].lastUserMessageAt = '2026-12-10';
  options.workspaces[6].activityAt = '2026-12-09';
  options.workspaces.at(-1).background = true;
  options.workspaces.push(options.workspaces[1]);
  const saved = await config({ type: 'save', link });
  assert.deepEqual(Array.from(saved.choices, w => w.group),
    ['Pinned', 'Ready to review', 'Ready to review', 'Working', 'Done', 'Done', 'Done']);
  assert.equal(saved.choices[0].siblings, 3);
  const preview = phrase => config({ type: 'preview', phrase });
  assert.match((await preview('Demo Shop')).text, /General DemoShop/);
  assert.match((await preview('Demo Shop Mobile')).text, /Mobile Checkout/);
  assert.match((await preview('Demo Shop Checkout')).text, /Checkout app · Most recent activity/);
  assert.match((await preview('Sample apps')).text, /Plugins/);
  assert.match((await preview('files')).text, /finances · Most recent activity/);
  const pick = { type: 'default', projectId: 'DemoShop', id: 'c' };
  assert.ok((await config({ ...pick, id: 'e' })).error);
  await config(pick);
  assert.match((await preview('Demo Shop')).text, /Checkout app · Project default/);
  assert.match((await preview('Demo Shop Mobile')).text, /Mobile Checkout/);
  await config({ ...pick, clear: true });
  assert.match((await preview('Demo Shop')).text, /General DemoShop/);
  assert.equal(frames.filter(f => f.message?.type === 'agent.create.request').length, 0);
});

test('an explicit dictated workspace beats recency and can never fall through to another project', async () => {
  const { config, link, options, act, frames } = await fixture();
  options.workspaces = [
    { id: 'recent', name: 'Plugins', projectDisplayName: 'Tools', activityAt: '2026-12-15', workspaceDirectory: '/tools' },
    { id: 'target', name: 'marketdata', projectDisplayName: 'marketdata', workspaceDirectory: '/market' },
  ];
  await config({ type: 'save', link });
  for (const hint of ['Market Data', 'Market Dada', 'Markets Data workspace', 'Market']) {
    await act('How many sales in the last 24 hours?', hint);
    assert.equal(frames.at(-1).message.workspaceId, 'target');
    assert.equal(frames.at(-1).message.config.modeId, 'auto');
  }
  assert.match((await act('How many sales?', 'other place')).error, /No job started/);
  assert.equal(frames.filter(f => f.message?.type === 'agent.create.request').length, 4);
});

test('access defaults to Auto, persists the provider choice and respects unsupported modes', async () => {
  const { config, link, options, act, frames } = await fixture();
  assert.equal((await config({ type: 'save', link })).access, 'auto');
  assert.ok((await config({ type: 'access', access: 'bypassPermissions' })).error);
  await config({ type: 'access', access: 'provider' });
  assert.equal((await config({ type: 'save' })).access, 'provider');
  await act('Test');
  assert.equal(frames.at(-1).message.config.modeId, undefined);
  await config({ type: 'access', access: 'auto' });
  options.agents = [{ workspaceId: 'w1', provider: 'claude', availableModes: [{ id: 'plan' }] }];
  await act('Test');
  assert.equal(frames.at(-1).message.config.modeId, undefined);
});

test('Index receives only routing data, selects a live ID across languages, and stale IDs never fall back', async () => {
  const { handlers, config, options, frames, link } = await fixture();
  const call = (action, args = {}) => new Promise(resolve =>
    handlers.action({ action, args }, { ok: resolve, error: (code, error) => resolve({ code, error }) }));
  const list = () => call('list_paseo_workspaces');
  assert.equal((await list()).code, 'AUTH_REQUIRED');
  options.workspaces = [
    { id: 'older', projectId: 'a', projectDisplayName: '店舗', name: '売上', workspaceDirectory: '/private/path',
      lastUserMessageAt: '2026-10-01T00:00:00Z', status: 'done', metadata: { token: 'private' } },
    { id: 'newer', projectId: 'a', projectDisplayName: '店舗', name: '配送', workspaceDirectory: '/private/path',
      activityAt: '2026-10-02T00:00:00Z', status: 'running', pinnedAt: '2026-10-01' },
    { id: 'hidden', name: 'private', background: true },
  ];
  await config({ type: 'save', link, password: 'private' });
  await config({ type: 'save', workspaceId: 'newer' });
  await config({ type: 'default', projectId: 'a', id: 'older' });
  const data = await list();
  assert.equal(JSON.parse(data.semanticResult).type, 'SUPPORTING_DATA');
  assert.doesNotMatch(data.text, /private|srv_test|hidden/);
  const rows = JSON.parse(data.text).workspaces;
  assert.deepEqual(rows.map(w => w.workspace_id), ['newer', 'older']);
  assert.equal(rows[0].pinned, true);
  assert.equal(rows[0].unnamed_default, true);
  assert.equal(rows[1].project_default, true);
  assert.equal(rows[1].last_active, '2026-10-01T00:00:00.000Z');
  assert.equal(rows[1].project, '店舗');
  assert.equal(rows[1].name, '売上');
  assert.ok(!frames.some(f => f.message?.type === 'agent.create.request'));
  const task = 'How many orders did we sell yesterday?';
  const args = { task, workspace_id: rows[1].workspace_id };
  assert.match((await call('create_paseo_task', args)).text, /売上/);
  assert.equal(frames.at(-1).message.workspaceId, 'older');
  assert.equal(frames.at(-1).message.initialPrompt, task);
  options.workspaces.shift();
  for (const workspace_id of ['older', 'invented', '配送', '', null, undefined]) {
    assert.equal((await call('create_paseo_task', { task, workspace_id })).code, 'INVALID_ARGS');
  }
  assert.equal(frames.filter(f => f.message?.type === 'agent.create.request').length, 1);
});

async function chatFixture() {
  const f = await fixture();
  f.call = (action, args) => new Promise(resolve => f.handlers.action(
    { action, args }, { ok: resolve, error: (code, error) => resolve({ code, error }) }));
  const base = { title: 'Design eInk dashboard', workspaceId: 'w1', updatedAt: '2026-12-19', cwd: '/private', prompt: 'private' };
  f.options.agents = [
    { ...base, id: 'old', updatedAt: '2026-11-10' },
    { ...base, id: 'new' },
    { ...base, id: 'other', title: 'Dashboard chat', updatedAt: '2026-12-20' },
    { ...base, id: 'archived', archivedAt: '2026-12-20' },
    { ...base, id: 'background', background: true },
    { ...base, id: 'missing', workspaceId: 'gone' },
    { ...base, id: 'untitled', title: null },
  ];
  await f.config({ type: 'save', link: f.link });
  return f;
}

test('named chat lookup ranks reordered titles by activity and queues only the body on the exact ID', async () => {
  const { call, options, frames } = await chatFixture();
  const all = await call('list_paseo_chats');
  assert.deepEqual(JSON.parse(all.text).chats.map(c => c.chat_id), ['chat:other', 'chat:new', 'chat:old']);
  assert.doesNotMatch(all.text, /private|srv_test/);
  const result = await call('list_paseo_chats', { query: 'dashboard eInk' });
  assert.equal(JSON.parse(result.semanticResult).type, 'SUPPORTING_DATA');
  assert.deepEqual(JSON.parse(result.text).chats.map(c => c.chat_id), ['chat:new', 'chat:old']);
  options.receipt = { deliveryStatus: 'queued' };
  const message = 'How will the antennas perform inside the aluminum enclosure?';
  const reply = await call('send_paseo_message', { chat_id: 'chat:old', message });
  assert.match(reply.text, /Queued for Design eInk dashboard/);
  const sent = frames.at(-1).message;
  assert.equal(sent.type, 'send_agent_message_request');
  assert.equal(sent.agentId, 'old');
  assert.equal(sent.text, message);
  assert.ok(sent.messageId);
  assert.equal(sent.activeTurnBehavior, 'queue');
  assert.ok(!frames.some(f => f.message?.type === 'agent.create.request'));
});

test('missing, archived and stale chat selections never become new jobs', async () => {
  const { call, act, options, frames } = await chatFixture();
  options.agents[1].archivedAt = '2026-12-20';
  for (const chat_id of [undefined, '', 'w1', 'chat:new', 'chat:background', 'chat:unknown']) {
    assert.equal((await call('send_paseo_message', { chat_id, message: 'Hi' })).code, 'INVALID_ARGS');
  }
  assert.equal((await act('Hi', 'chat:new')).code, 'INVALID_ARGS');
  assert.equal((await act('Send a message to the unrelated chat. Hi')).code, 'INVALID_ARGS');
  assert.ok(!frames.some(f => ['agent.create.request', 'send_agent_message_request'].includes(f.message?.type)));
});

test('direct button recognizes a named chat and never retries an uncertain send', async () => {
  const { act, options, frames } = await chatFixture();
  const request = 'Send a message to the Paseo Dashboard eInk chat. What about the enclosure?';
  assert.match((await act(request)).text, /Sent to Design eInk dashboard/);
  assert.equal(frames.at(-1).message.agentId, 'new');
  assert.equal(frames.at(-1).message.text, 'What about the enclosure?');
  options.drop = true;
  assert.match((await act(request)).error, /Check the chat before retrying/);
  assert.equal(frames.filter(f => f.message?.type === 'send_agent_message_request').length, 2);
  assert.ok(!frames.some(f => f.message?.type === 'agent.create.request'));
});
