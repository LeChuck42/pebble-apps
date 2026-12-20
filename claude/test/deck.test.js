'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {createService} = require('../src/plugin/index.js');

const org = '11111111-1111-4111-8111-111111111111';
const chat = '22222222-2222-4222-8222-222222222222';
const leaf = '33333333-3333-4333-8333-333333333333';
const fork = '44444444-4444-4444-8444-444444444444';
const code = 'cse_test';
function fixture(routes) {
  const requests = [];
  const storage = {getItem: async () => JSON.stringify({org, cookie: 'fixture'})};
  const client = createService(storage, async (url, options) => {
    const path = new URL(url).pathname + new URL(url).search;
    requests.push([path, options]);
    const row = routes[path];
    assert.ok(row, path);
    return {status: 200, json: async () => row, text: async () => {
      const uuid = JSON.parse(options.body).turn_message_uuids.assistant_message_uuid;
      return 'data: ' + JSON.stringify({type:'message_start',message:{uuid}}) + '\n\ndata: {"type":"message_stop"}';
    }};
  }, Date.now);
  return {client, requests};
}
test('deck reads active chat branch and reply status; never sends from history', async () => {
  const {client, requests} = fixture({
    ['/api/organizations/' + org + '/chat_conversations/' + chat + '?tree=True&rendering_mode=messages&render_all_tools=true']:
      {uuid: chat, name: 'Planning', is_streaming: true, current_leaf_message_uuid: leaf, chat_messages: [
        {uuid: chat, sender: 'human', text: 'hello'},
        {uuid: fork, parent_message_uuid: chat, sender: 'assistant', text: 'other branch'},
        {uuid: leaf, parent_message_uuid: chat, sender: 'assistant', content: [{type: 'text', text: 'hi'}]}]}});
  const page = await client.history({session_id: 'chat:' + chat});
  assert.deepEqual(page.messages.map(m => m.text), ['hello', 'hi']);
  assert.equal(page.status, 'Replying');
  assert.ok(requests.every(([, options]) => options.method === 'GET'));
});
test('Code history pages backwards, shows tool state without tool arguments, and sends exact draft once', async () => {
  const base = '/v1/code/sessions/' + code;
  const {client, requests} = fixture({
    [base]: {id: code, title: 'Compiler', session_status: 'running', connection_status: 'connected'},
    [base + '/events?limit=40&sort_order=desc&cursor=a%2Fb']: {next_cursor: 'older', data: [
      {sequence_num: 8, payload: {type: 'assistant', message: {content: [{type: 'tool_use', name: 'Read', input: 'private'}]}}},
      {sequence_num: 7, payload: {type: 'user', message: {content: 'fix tests'}}}]},
    [base + '/events']: {results: [{event_id: 'event1'}]}});
  const session_id = 'code:' + code;
  const page = await client.history({session_id, cursor: 'a/b'});
  assert.deepEqual(page.messages.map(m => m.text), ['fix tests', '[Tool: Read]']);
  assert.equal(page.next_cursor, 'older');
  assert.equal(page.status, 'running / connected');
  await client.deckSend({session_id, message: 'Run tests.'});
  const posts = requests.filter(([, o]) => o.method === 'POST');
  assert.equal(posts.length, 1);
  assert.equal(JSON.parse(posts[0][1].body).events[0].payload.message.content[0].text, 'Run tests.');
});

test('terminal settings use the plugin sign-in path and organization picker', async () => {
  const terminal = require('../settings/terminal.cjs');
  const values = new Map();
  const storage = {
    getItem: async key => values.get(key),
    setItem: async (key, value) => values.set(key, value),
    removeItem: async key => values.delete(key)
  };
  const second = '99999999-9999-4999-8999-999999999999';
  const config = terminal.create(storage, async url => {
    assert.equal(new URL(url).pathname, '/api/organizations');
    return {status: 200, json: async () => [{uuid: org, name: 'First'}, {uuid: second, name: 'Second'}]};
  });
  const state = await config({type: 'status'});
  assert.equal(state.configured, false);
  const terminalMessages = [];
  await terminal.apply('connect', state, {
    config: request => { terminalMessages.push(request.type); return config(request); },
    secret: () => 'session_fixture',
    choose: async (name, rows) => { assert.equal(name, 'Organizations'); return rows[1].id; }
  });
  const signedIn = await config({type: 'status'});
  assert.equal(signedIn.organization, second);
  assert.equal('cookie' in signedIn, false);
  assert.deepEqual(terminalMessages, ['connect', 'organization']);
  await terminal.apply('disconnect', signedIn, {config, ask: async () => 'y'});
  assert.equal(values.size, 0);
});

test('deck actions enforce kind and size and use the root parent in an empty chat', async () => {
  const base = '/api/organizations/' + org + '/chat_conversations/' + chat;
  const {client, requests} = fixture({
    [base + '?tree=True&rendering_mode=messages&render_all_tools=true']: {uuid: chat, chat_messages: []},
    ['/api/organizations/' + org + '/mcp/remote_servers_with_connection']: [],
    '/api/account': {settings:{}},
    [base + '/completion']: {}
  });
  const session_id = 'chat:' + chat;
  await assert.rejects(client.action({action:'read_conversations', args:{kind:'code',session_id}}), /Invalid conversation/);
  const reply = message => client.action({action:'reply_to_conversation',args:{session_id,message}});
  await assert.rejects(reply('x'.repeat(801)), /too long/);
  assert.equal(requests.length, 0);
  const result = await client.action({action:'read_conversations', args:{kind:'chat',session_id}});
  assert.deepEqual(JSON.parse(result.semanticResult).messages, []);
  await reply('Hello');
  const posts = requests.filter(([url]) => url === base + '/completion');
  assert.equal(posts.length, 1);
  assert.equal(JSON.parse(posts[0][1].body).parent_message_uuid, '00000000-0000-4000-8000-000000000000');
});
