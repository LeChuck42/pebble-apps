'use strict';

const plugin = '0d33014e-5d56-42ea-9665-3ebf182b4cfb';
const pages = new Map();
const turns = new Map();
let nextTurn = 0;
const pageSize = 8;
let generation = 0;
let nextPage = 0;
let sending = false;
let pending;

function reply(packet) {
  return new Promise((resolve, reject) => Pebble.sendAppMessage(packet, resolve, reject));
}

function chunks(value, limit) {
  const parts = [];
  let text = '', bytes = 0;
  for (const char of String(value || '').replace(/\0/g, '')) {
    const cp = char.codePointAt(0);
    const size = cp < 128 ? 1 : cp < 2048 ? 2 : cp < 65536 ? 3 : 4;
    if (bytes + size > limit) {
      parts.push(text);
      text = '';
      bytes = 0;
    }
    text += char;
    bytes += size;
  }
  return parts.concat(text);
}

function clip(value, size) { return chunks(value, size)[0]; }

async function invoke(action, args) {
  const result = await Pebble.invokeAction({plugin, action, args, timeoutMs: 25000});
  if (result?.code === 'AUTH_REQUIRED') {
    if (result.transport === 'linux') throw new Error('On Linux: run coreapp-settings claude to connect.');
    throw new Error('On your phone: Pebble → Apps → Claude → Plugin settings → Connect Claude.');
  }
  if (!result || !result.ok) throw new Error(result?.message || 'Open the Pebble app and check Claude settings.');
  return result;
}

function transcriptRows(parts) {
  const rows = [];
  for (const part of parts) {
    const title = part.Title || (part.role === 'human' || part.role === 'user' ? 'You' : 'Claude');
    const body = part.body ?? part.text;
    const preview = part.preview ?? (part.role === 'user' || part.role === 'human' || part.role === 'assistant' ? body : '');
    const previous = rows[rows.length - 1];
    if (previous?.Title === title) {
      previous.body += '\n' + body;
      if (preview) previous.preview += (previous.preview ? '\n' : '') + preview;
    } else {
      rows.push({Title: title, body, preview});
    }
  }
  return rows;
}

async function readTranscript(kind, session_id, page, current) {
  const fetched = new Set();
  while (!page || (page.cursor && (page.rows?.length ?? 0) <= 1)) {
    if (generation !== current) throw new Error('Navigation changed.');
    // A long run of tools can collapse many server pages into one turn.
    if (fetched.size >= 3) break;
    const cursor = page?.cursor;
    if (fetched.has(cursor)) throw new Error('History cursor repeated. Refresh the conversation.');
    fetched.add(cursor);
    const {semanticResult} = await invoke('read_conversations', {kind, session_id, cursor});
    const data = JSON.parse(semanticResult);
    page = {kind, session_id, rows: transcriptRows(data.messages.concat(page?.rows || [])),
      cursor: data.next_cursor, state: clip(data.status, 63)};
  }
  return page;
}

async function readPage(p, current) {
  const kind = p.Kind === 1 ? 'code' : 'chat';
  const session_id = p.Op === 2 ? p.Id : undefined;
  if (p.Op === 2 && !session_id) throw new Error('Choose a conversation.');
  let page = p.Cursor ? pages.get(p.Cursor) : null;
  if (p.Cursor && (!page || page.kind !== kind || page.session_id !== session_id)) {
    throw new Error('Page expired. Refresh the conversation.');
  }
  const older = p.Op === 2;
  if (older) {
    page = await readTranscript(kind, session_id, page, current);
  } else if (!page?.rows) {
    const cursor = page?.cursor;
    const {semanticResult} = await invoke('read_conversations', {kind, session_id, cursor});
    const data = JSON.parse(semanticResult);
    const rows = data.sessions.map(row => ({
      Id: row.session_id, Title: clip(row.nickname || row.title, 119),
      State: clip([row.status, row.connection].filter(Boolean).join(' / '), 63)
    }));
    page = {kind, session_id, rows, cursor: data.next_cursor, state: clip(data.status, 63)};
  }
  // Keep the oldest turn until the next server page tells us whether it continues.
  const start = older ? Math.max(page.cursor && page.rows.length > 1 ? 1 : 0, page.rows.length - pageSize) : 0;
  const end = older ? page.rows.length : pageSize;
  const rows = page.rows.slice(start, end);
  const remaining = older ? page.rows.slice(0, start) : page.rows.slice(end);
  let Next = '';
  if (remaining.length || page.cursor) {
    Next = String(++nextPage);
    if (pages.size >= 48) pages.delete(pages.keys().next().value);
    pages.set(Next, {...page, rows: remaining.length ? remaining : null});
  }
  if (older) {
    return {rows: rows.map(row => {
      const Id = String(++nextTurn);
      if (turns.size >= 128) turns.delete(turns.keys().next().value);
      turns.set(Id, chunks(row.body, 840));
      return {Id, Text: clip(row.preview || row.body, 840), Title: row.Title};
    }), Next, State: page.state || ''};
  }
  return {rows, Next, State: page.state || ''};
}

async function dispatch(p) {
  const current = generation;
  try {
    if (p.Op === 4) {
      const parts = turns.get(p.Id), index = p.Cursor ? Number(p.Cursor) : 0;
      if (!parts || !Number.isInteger(index) || index < 0 || index >= parts.length) {
        throw new Error('Message expired. Refresh the conversation.');
      }
      await reply({Req: p.Req, Op: 4, Total: 0, Text: parts[index],
        Prev: index > 0 ? String(index - 1) : '',
        Next: index + 1 < parts.length ? String(index + 1) : ''});
      return;
    }
    if (p.Op === 3) {
      if (sending) throw new Error('A reply is already being sent.');
      sending = true;
      let result;
      try { result = await invoke('reply_to_conversation', {session_id: p.Id, message: p.Text}); }
      finally { sending = false; }
      if (generation === current) await reply({Req: p.Req, Op: 3, Total: 0, Text: clip(result.text || 'Sent', 240)});
      return;
    }
    const {rows, Next, State} = await readPage(p, current);
    for (let Index = 0; Index < Math.max(rows.length, 1) && generation === current; Index++) {
      await reply({Req: p.Req, Op: p.Op, Index, Total: rows.length, Next, State, ...rows[Index]});
    }
  } catch (error) {
    if (generation === current) {
      const reason = error?.message || 'Companion delivery failed.';
      const Text = p.Op === 3 ? 'Check Claude before retrying. ' + reason : reason;
      await reply({Req: p.Req, Op: 0, Text: clip(Text, 240)}).catch(() => {});
    }
  }
}

Pebble.addEventListener('appmessage', event => {
  const request = event.payload;
  if (!Number.isInteger(request.Req) || ![1, 2, 3, 4].includes(request.Op)) return;
  if (!Pebble.invokeAction) {
    reply({Req: request.Req, Op: 0, Text: 'Update the Pebble phone app.'}).catch(() => {});
    return;
  }
  // Serialize watch requests and keep only the latest navigation request while busy.
  ++generation;
  if (pending) {
    pending.next = request;
    return;
  }
  pending = {next: request};
  return (async () => {
    while (pending.next) {
      const next = pending.next;
      pending.next = null;
      await dispatch(next);
    }
    pending = null;
  })();
});
