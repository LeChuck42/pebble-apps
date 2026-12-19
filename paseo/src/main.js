import { chatDirectory, sendChat } from './chats.js';
import { parseOffer, session } from './relay.js';
import { choices, indexDirectory, randomId, route, workspaces } from './workspaces.js';

const KEY = 'paseo.relay.v1';
const DEFAULT_PROVIDER = 'claude';
const trim = value => typeof value === 'string' ? value.trim() : '';
async function settings() {
  return JSON.parse(await Pebble.secureStorage.getItem(KEY) || 'null');
}

function status(config) {
  return {
    hostname: config?.hostname || '',
    paired: !!config,
    access: config?.access || 'auto',
    projectDefaults: config?.projectDefaults || {},
    workspaceId: config?.workspaceId || '',
    provider: config?.provider || DEFAULT_PROVIDER,
    hasPassword: !!config?.password,
  };
}

function failure(error) {
  if (error.messageSent) return 'Paseo may have received this message. Check the chat before retrying.';
  if (error.sent) return 'Paseo may have started this task. Check Paseo before retrying.';
  if (error.code === 'AUTH') return 'Enter the daemon password under Options.';
  if (error.code === 'IDENTITY') return 'Daemon identity mismatch. Copy a new relay link.';
  if (error.code === 'REJECTED') return 'Paseo refused this connection. Check daemon access.';
  return 'Could not connect securely. Check that Paseo is running and Relay is enabled.';
}

async function pair(message, previous) {
  let offer = previous;
  if (trim(message.link)) {
    try { offer = parseOffer(trim(message.link)); }
    catch { return { error: 'Paste a Paseo v2 pairing link or code for relay.paseo.sh.' }; }
  }
  if (!offer) return { error: 'Paste your Paseo relay link.' };
  const same = previous && previous.serverId === offer.serverId && previous.daemonPublicKeyB64 === offer.daemonPublicKeyB64;
  const config = {
    serverId: offer.serverId,
    daemonPublicKeyB64: offer.daemonPublicKeyB64,
    clientId: same ? previous.clientId : 'pebble-' + randomId(),
    password: message.password || (same ? previous.password : ''),
    provider: trim(message.provider) || DEFAULT_PROVIDER,
    access: (same && previous.access) || 'auto',
    workspaceId: same ? trim(message.workspaceId) : '',
  };
  if (!/^[a-z0-9_.-]+(\/[^\s]+)?$/i.test(config.provider)) return { error: 'Enter an agent like claude or codex.' };
  const entries = await workspaces(config);
  if (config.workspaceId && !entries.some(w => w.id === config.workspaceId)) {
    return { error: 'Choose an active default workspace.' };
  }
  const list = choices(entries);
  const defaults = same ? message.projectDefaults || previous.projectDefaults || {} : {};
  config.projectDefaults = Object.fromEntries(list.filter(w => defaults[w.projectId] === w.id).map(w => [w.projectId, w.id]));
  await Pebble.secureStorage.setItem(KEY, JSON.stringify(config));
  Pebble.refreshSources(['agent/configured', 'agent/chats']);
  return { ...status(config), choices: list };
}

async function startTask(config, task, title, hint, { phrase = task, workspaceId } = {}) {
  const target = await route(config, phrase, hint, workspaceId);
  if (target.error) return target;
  console.log('Paseo route ' + target.workspaceId + ' · ' + target.reason + ' · ' + (target.settings.modeId || 'provider default'));
  const result = await session(config, {
    type: 'agent.create.request', requestId: randomId(), idempotencyKey: randomId(),
    workspaceId: target.workspaceId,
    config: { ...target.settings, title: title || undefined },
    initialPrompt: task, labels: {},
  });
  if (!result.agent) return { error: result.error || 'Paseo did not start the agent.' };
  return { text: 'Started a ' + target.settings.provider + ' agent in ' + target.label + (result.agent.title ? ': ' + result.agent.title : '') + '.' };
}

Pebble.registerActionHandler(async (req, respond) => {
  const send = req.action === 'send_paseo_message';
  const direct = req.action === 'send_to_agent';
  const listChats = req.action === 'list_paseo_chats';
  const list = listChats || req.action === 'list_paseo_workspaces';
  if (!send && !direct && !list && req.action !== 'create_paseo_task') return respond.error('PLUGIN_UNAVAILABLE', 'Unsupported action.');
  const task = trim(send || direct ? req.args?.message : req.args?.task);
  if (!list && (!task || task.length > 16000)) return respond.error('INVALID_ARGS', 'Enter a task of 1 to 16000 characters.');
  try {
    const config = await settings();
    if (!config) return respond.error('AUTH_REQUIRED', 'Pair Paseo in plugin settings first.');
    if (listChats) return respond.ok(await chatDirectory(config, trim(req.args?.query)));
    if (list) return respond.ok(await indexDirectory(config));
    const args = req.args;
    const workspaceId = direct ? undefined : args.workspace_id;
    if (!direct && !send && !trim(workspaceId)) {
      return respond.error('INVALID_ARGS', 'No job started. Call list_paseo_workspaces and pass an exact workspace_id.');
    }
    const hint = direct || send ? trim(args.chat_id) : '';
    // Direct button transcripts bypass Index. Keep an explicit chat request out of new-job routing.
    const spoken = direct && task.match(/^(?:please\s+)?(?:send (?:a )?message to|send to|message|ask|tell) (?:the )?(?:paseo )?(.{1,200}?)\s+chat\b[.,:!?\s-]*(.*)$/is);
    let result;
    if (send || hint.startsWith('chat:') || /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(hint)) {
      if (!hint.startsWith('chat:')) return respond.error('INVALID_ARGS', 'Use the exact chat_id from list_paseo_chats. Nothing sent.');
      result = await sendChat(config, hint, task);
    } else if (spoken) {
      if (!spoken[2]) return respond.error('INVALID_ARGS', 'What message should go to this chat?');
      result = await sendChat(config, '', spoken[2], spoken[1]);
    } else {
      result = await startTask(config, task, trim(args.title).slice(0, 200), hint, { workspaceId });
    }
    if (result.error) return respond.error('INVALID_ARGS', result.error);
    respond.ok(result);
  } catch (error) {
    respond.error(error.code === 'AUTH' ? 'AUTH_REQUIRED' : 'UNKNOWN', failure(error));
  }
});

Pebble.registerSourceHandler(async (req, respond) => {
  if (req.category !== 'agent' || !['configured', 'chats'].includes(req.item)) {
    return respond.error('PLUGIN_UNAVAILABLE', 'Unsupported source.');
  }
  let config;
  try {
    config = await settings();
    if (req.item === 'chats') {
      const list = config ? choices(await workspaces(config)) : [];
      return respond.data({
        validUntilMs: Date.now() + 900000,
        instances: list.map(({ id, label }) => ({ instanceId: id, properties: { name: { shortText: { text: label } } } })),
      });
    }
  } catch {
    return respond.error('PLUGIN_UNAVAILABLE', 'Could not read Paseo workspaces.');
  }
  const configured = !!config;
  respond.data({
    validUntilMs: Date.now() + 60000,
    instances: [{ instanceId: 'paseo', properties: {
      name: { shortText: { text: 'Paseo' } },
      configured: { boolean: { value: configured }, shortText: { text: configured ? 'Paired' : 'Not paired' } },
    } }],
  });
});

Pebble.registerConfigHandler(async (message, respond) => {
  try {
    if (message.type === 'disconnect') {
      await Pebble.secureStorage.removeItem(KEY);
      Pebble.refreshSources(['agent/configured', 'agent/chats']);
      return respond(status(null));
    }
    const config = await settings();
    if (message.type === 'access' && config) {
      if (!['auto', 'provider'].includes(message.access)) return respond({ error: 'Invalid access level.' });
      config.access = message.access;
      await Pebble.secureStorage.setItem(KEY, JSON.stringify(config));
      return respond({ access: config.access, text: config.access === 'auto' ? 'Auto access saved.' : 'Using provider defaults.' });
    }
    if (message.type === 'status') {
      const state = status(config);
      if (config) {
        try { state.choices = choices(await workspaces(config)); }
        catch { state.offline = true; }
      }
      return respond(state);
    }
    if (message.type === 'default' && config) {
      const list = choices(await workspaces(config));
      const selected = list.find(w => w.id === message.id && w.projectId === message.projectId);
      if (!selected) return respond({ error: 'Workspace unavailable. Refresh the list.' });
      const defaults = new Map(Object.entries(config.projectDefaults || {}));
      if (message.clear) defaults.delete(selected.projectId);
      else defaults.set(selected.projectId, selected.id);
      config.projectDefaults = Object.fromEntries(defaults);
      await Pebble.secureStorage.setItem(KEY, JSON.stringify(config));
      return respond({ ...status(config), choices: list });
    }
    if (message.type === 'preview' && config) {
      const target = await route(config, trim(message.phrase));
      if (target.error) return respond(target);
      const { provider, model, thinkingOptionId } = target.settings;
      return respond({ text: [target.label, target.reason, provider, model, thinkingOptionId, target.settings.modeId === 'auto' ? 'Auto' : 'Provider default'].filter(Boolean).join(' · ') });
    }
    if (message.type === 'save') return respond(await pair(message, config));
    if (message.type === 'test' && config) {
      return respond(await startTask(config, 'Reply only with PEBBLE_OK. Do not use tools or modify any files.', 'Pebble relay test', '', { phrase: trim(message.phrase) }));
    }
    respond({ error: 'Pair Paseo first.' });
  } catch (error) {
    respond({ error: failure(error) });
  }
});
