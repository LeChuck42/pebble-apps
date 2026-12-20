'use strict';

const {createService} = require('../src/plugin/index.js');

function item(id, label) { return {id, label}; }
function printable(value) {
  return String(value || '').replace(/[\p{Cc}\p{Cf}]/gu, ' ');
}

function show(state) {
  if (!state.configured) {
    console.log('\nClaude · Signed out');
    return;
  }
  const org = state.organizations.find(row => row.id === state.organization);
  console.log('\nClaude · Signed in');
  console.log('Organization  ' + (org ? printable(org.name) : 'Choose an organization'));
  if (org) {
    const destination = state.selected ? printable(state.selected.title) :
      state.kind === 'code' ? 'Choose a Code session' : 'New Claude chat';
    console.log('Destination   ' + destination);
    console.log('Code computer ' + (state.environment ? printable(state.environment.name) : 'Off'));
  }
}

function menu(state) {
  if (!state.configured) return [item('connect', 'Connect Claude')];
  const entries = [item('organization', 'Choose organization')];
  if (state.organization) entries.push(item('destination', 'Default destination'),
    item('environment', 'Claude Code computer'), item('nickname', 'Conversation nicknames'));
  return entries.concat(item('disconnect', 'Sign out'));
}

async function apply(option, state, {config, choose, ask, secret}) {
  if (option === 'connect') {
    console.log('Open https://claude.ai/login in your browser. Sign in there, then paste your sessionKey below.');
    const next = await config({type: 'connect', session_key: secret()});
    if (!next.organization) await apply('organization', next, {config, choose});
  } else if (option === 'organization') {
    const id = await choose('Organizations', state.organizations.map(org => item(org.id, printable(org.name))));
    if (id && id !== state.organization) await config({type: 'organization', id});
  } else if (option === 'disconnect') {
    if ((await ask('Sign out of Claude on Linux? [y/N] ')).toLowerCase() === 'y')
      await config({type: 'disconnect'});
  } else if (option === 'environment') {
    const {environments} = await config({type: 'environments'});
    const id = await choose('Claude Code computer', [item('off', 'Off'), ...environments.map(env =>
      item(env.id, printable(env.name) + (env.online ? '' : ' (offline)')))]);
    if (id) await config({type: 'environment', id: id === 'off' ? null : id});
  } else {
    const choices = [item('chat', 'Claude chats'), item('code', 'Claude Code sessions')];
    if (option === 'destination') {
      choices.unshift(item('new', 'Start a new Claude chat'));
      if ((await config({type: 'duet_available'})).available) choices.push(item('duet', 'Claude Duet'));
    }
    const kind = await choose('Conversation type', choices);
    if (!kind) return;
    if (kind === 'new') {
      await config({type: 'kind', kind: 'claude'});
      await config({type: 'mode', mode: 'new_chat'});
    } else if (kind === 'duet') {
      await config({type: 'kind', kind});
    } else {
      const {sessions} = await config({type: 'list', kind});
      const session_id = await choose('Conversations', sessions.map(row =>
        item(row.session_id, printable(row.nickname || row.title))));
      if (!session_id) return;
      if (option === 'destination') await config({type: 'select', session_id});
      else await config({type: 'save_session', session_id, nickname: await ask('Nickname (blank clears): ')});
    }
  }
}

module.exports = {
  create(storage, fetcher = fetch) {
    return createService(storage, fetcher, Date.now).config;
  },
  show, menu, apply
};
