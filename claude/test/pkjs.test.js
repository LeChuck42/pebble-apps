'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const script = fs.readFileSync(require.resolve('../cyberdeck/src/pkjs/pebble-js-app.js'), 'utf8');

function watch(invokeAction) {
  let onMessage;
  const rows = [];
  vm.runInNewContext(script, {Pebble: {
    addEventListener(name, callback) { if (name === 'appmessage') onMessage = callback; },
    invokeAction,
    sendAppMessage(packet, ack) { rows.push(packet); ack(); }
  }});
  return async payload => {
    const prior = rows.length;
    onMessage({payload});
    await new Promise(resolve => setImmediate(resolve));
    return rows.slice(prior);
  };
}

test('watch requests bounded history pages from the existing Claude plugin', async () => {
  const calls = [];
  const send = watch(async request => {
    calls.push(request);
    return {ok: true, semanticResult: JSON.stringify({
      status: 'Running',
      messages: Array.from({length: 9}, (_, i) => ({role: i % 2 ? 'assistant' : 'user', text: String(i)}))
    })};
  });
  const first = await send({Req: 1, Op: 2, Kind: 1, Id: 'code:cse_demo'});
  assert.equal(calls[0].action, 'read_conversations');
  assert.equal(calls[0].args.session_id, 'code:cse_demo');
  assert.equal(first.length, 8);
  assert.equal(first[0].Text, '1');
  assert.equal(first[0].State, 'Running');
  const older = await send({Req: 2, Op: 2, Kind: 1, Id: 'code:cse_demo', Cursor: first[0].Next});
  assert.equal(calls.length, 1);
  assert.equal(older[0].Text, '0');
  assert.equal(older[0].Next, '');
});

test('consecutive text and tool activity share one turn across server pages', async () => {
  const send = watch(async ({args}) => ({ok: true, semanticResult: JSON.stringify(args.cursor ? {
    messages: [{role: 'user', text: 'Investigate'}, {role: 'assistant', text: 'I checked the logs.'}]
  } : {
    next_cursor: 'older',
    messages: [
      {role: 'tool', text: '[Tool: Read]', preview: ''},
      {role: 'tool', text: '[Tool finished]', preview: ''},
      {role: 'assistant', text: 'It works.'},
      {role: 'user', text: 'Thanks'},
      {role: 'user', text: 'One more thing'}
    ]
  })}));
  const request = {Op: 2, Kind: 1, Id: 'code:cse_demo'};
  const [latest] = await send({...request, Req: 1});
  assert.equal(latest.Total, 1);
  assert.equal(latest.Text, 'Thanks\nOne more thing');
  const prior = await send({...request, Req: 2, Cursor: latest.Next});
  assert.equal(prior.length, 2);
  assert.equal(prior[1].Title, 'Claude');
  assert.equal(prior[1].Text, 'I checked the logs.\nIt works.');
  const [part] = await send({Req: 3, Op: 4, Id: prior[1].Id});
  assert.equal(part.Text, 'I checked the logs.\n[Tool: Read]\n[Tool finished]\nIt works.');
});

test('watch forwards explicit replies once and reports uncertain delivery', async () => {
  const calls = [];
  const send = watch(async request => {
    calls.push(request);
    return {ok: false, message: 'Timed out'};
  });
  const result = await send({Req: 10, Op: 3, Id: 'code:cse_demo', Text: 'Review tests'});
  assert.equal(calls.length, 1);
  assert.equal(calls[0].action, 'reply_to_conversation');
  assert.equal(calls[0].args.message, 'Review tests');
  assert.equal(result[0].Op, 0);
  assert.match(result[0].Text, /Check Claude before retrying/);
});

test('a long Claude message occupies one row and the reader returns every chunk', async () => {
  const body = 'First line\nSecond line\nThird line\n' + '🔧abc '.repeat(350);
  const send = watch(async request => {
    assert.equal(request.action, 'read_conversations');
    return {ok: true, semanticResult: JSON.stringify({
      messages: [{role: 'assistant', text: body}]
    })};
  });
  const [row] = await send({Req: 1, Op: 2, Kind: 1, Id: 'code:cse_demo'});
  assert.equal(row.Total, 1);
  assert.ok(Buffer.byteLength(row.Text) <= 840);
  let cursor = '', joined = '', req = 1;
  do {
    const [part] = await send({Req: ++req, Op: 4, Id: row.Id, Cursor: cursor});
    assert.equal(part.Op, 4);
    assert.ok(Buffer.byteLength(part.Text) <= 840);
    joined += part.Text;
    cursor = part.Next;
  } while (cursor);
  assert.equal(joined, body);
});

test('long tool-only turns return bounded pages and a usable older cursor', async () => {
  let reads = 0;
  const send = watch(async ({args}) => {
    assert.equal(args.cursor, reads ? String(reads) : undefined);
    return {ok: true, semanticResult: JSON.stringify({
      next_cursor: String(++reads), messages: [{role: 'tool', text: 'tool ' + reads}]
    })};
  });
  const request = {Op: 2, Kind: 1, Id: 'code:cse_demo'};
  const [latest] = await send({...request, Req: 1});
  assert.equal(reads, 3);
  assert.equal(latest.Text, 'tool 3\ntool 2\ntool 1');
  const [older] = await send({...request, Req: 2, Cursor: latest.Next});
  assert.equal(older.Text, 'tool 6\ntool 5\ntool 4');
});
