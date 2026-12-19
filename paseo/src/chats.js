import { pages, randomId, workspaces } from './workspaces.js';
import { session } from './relay.js';

const words = text => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];

// Title matches outrank workspace context. Compare whole words, including joined dictation.
function score(chat, terms) {
  const title = words(chat.title);
  const name = title.join('');
  const spoken = terms.join('');
  if (spoken === name) return 5;
  const context = words(chat.project + ' ' + chat.workspace);
  function covers(tokens) {
    if (terms.every(t => tokens.includes(t))) return true;
    for (let i = 0; i < tokens.length; i++) {
      let phrase = '';
      for (let j = i; j < tokens.length && phrase.length < spoken.length; j++) phrase += tokens[j];
      if (phrase === spoken) return true;
    }
    return false;
  }
  if (covers(title)) return 4;
  if (terms.some(t => title.includes(t)) && covers([...context, ...title])) return 3;
  return terms.filter(t => title.includes(t)).length / terms.length;
}

export async function chats(config, entries, query = '') {
  const active = new Map(entries.map(w => [w.id, w]));
  const found = new Map();
  const fields = { scope: 'active', includeBackground: false, sort: [{ key: 'updated_at', direction: 'desc' }] };
  for await (const page of pages(config, 'fetch_agents_request', fields, 100)) {
    for (const { agent: a } of page) {
      const w = active.get(a.workspaceId);
      if (!w || !a.id || !a.title?.trim() || a.archivedAt || a.background || a.internal) continue;
      const time = Math.max(Date.parse(a.updatedAt) || 0, Date.parse(a.lastUserMessageAt) || 0);
      found.set(a.id, {
        chat_id: 'chat:' + a.id, title: a.title, workspace: w.name, project: w.projectDisplayName,
        last_active: time ? new Date(time).toISOString() : null,
      });
    }
  }
  const terms = words(query);
  const rows = [...found.values()].sort((a,b) => (b.last_active || '').localeCompare(a.last_active || ''));
  // Stable sorting preserves recency for ties.
  if (!terms.length) return rows;
  const ranked = rows.map(chat => ({ chat, rank: score(chat, terms) })).sort((a, b) => b.rank - a.rank);
  // Keep phonetic alternatives available to Index when there is no strong local match.
  if (ranked[0]?.rank >= 3) return ranked.filter(r => r.rank >= 3).map(r => r.chat);
  return ranked.map(r => r.chat);
}

export async function chatDirectory(config, query) {
  const rows = await chats(config, await workspaces(config), query);
  return {
    text: JSON.stringify({ chats: rows }),
    semanticResult: JSON.stringify({ type: 'SUPPORTING_DATA', summary: 'Found ' + rows.length + ' Paseo chats' }),
  };
}

export async function sendChat(config, id, message, name) {
  const rows = await chats(config, await workspaces(config), name);
  const terms = words(name || '');
  const chat = id ? rows.find(row => row.chat_id === id)
    : terms.length && rows.length && score(rows[0], terms) >= 3 ? rows[0] : null;
  if (!chat) return { error: 'No matching active Paseo chat. Nothing sent. No job started.' };
  const agentId = chat.chat_id.slice(5);
  const result = await session(config, {
    type: 'send_agent_message_request', requestId: randomId(), agentId, text: message,
    messageId: randomId(), activeTurnBehavior: 'queue',
  });
  if (result.accepted !== true) return { error: 'Paseo did not accept the message.' };
  if (result.agentId !== agentId) return { error: 'Check Paseo before retrying. Delivery could not be verified.' };
  return { text: (result.deliveryStatus === 'queued' ? 'Queued for ' : 'Sent to ') + chat.title + ' in ' + chat.workspace + '.' };
}
