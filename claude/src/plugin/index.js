'use strict';

var KEY = 'claude.connection.v1';
var ORIGIN = 'https://claude.ai';
var UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
var CODE_ID = /^(?:cse_|session_)[A-Za-z0-9_-]{1,120}$/;
// Parent of the first message in a conversation.
var ROOT_MESSAGE = '00000000-0000-4000-8000-000000000000';
var MODES = ['new_chat', 'default_chat'];
var KINDS = ['claude', 'code', 'duet'];
var CHANNEL_ID = /^chan_[A-Za-z0-9_-]{1,120}$/;
var DUET_PROJECT = '/v1/code/aibo/project?omit_timeline=true';
// chat_id values that always start a new Claude chat; not usable as nicknames.
var NEW_CHAT = ['new', 'new chat'];
// chat_id values that always start a new Claude Code session on the environment chosen in settings.
var NEW_TASK = ['new task', 'new code', 'new session', 'new code session'];
var ENV_ID = /^env_[A-Za-z0-9_-]{1,120}$/;
var TOOL_NAME = /^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,127}$/;
var APPROVAL_HASH = /-[0-9a-f]{32}$/;
var LOG_UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
var LOG_PREFIX_ID = /\b(?:chan|cse|session|cmsg|env|org|toolu|msg|req)_[A-Za-z0-9_-]+/gi;
var LOG_SECRET = /sessionKey=[^\s;,'"]+|\bsk-ant-[A-Za-z0-9_-]+/gi;
var LOG_CTRL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;
var TRUSTED_DEVICE_MSG = 'Claude blocked this send. If Claude requires trusted devices for this destination, Index cannot send there. Check access in Claude or choose "New Claude chat" under Hold to speak.';
// Reads for a just-posted chat turn while its reply streams. Claude saved one ~2.4 s after the POST
// (November 18, 2026); plugins have no timers, so back-to-back reads are bounded by time and count.
var TURN_WAIT_MS = 12000, TURN_READS = 40, ACTION_BUDGET_MS = 17000;
// "start a new chat/task <prompt>" spoken as the message itself, when the host didn't pick a chat_id.
var START_NEW = /^\s*(?:please\s+)?start\s+(?:a\s+)?new\s+(?:claude\s+code\s+|code\s+)?(chat|task|session)\b[\s:,.-]*/i;
function parseStartNew(message) {
  var match = START_NEW.exec(message);
  var prompt = match ? message.slice(match[0].length).trim() : '';
  return prompt ? { noun: match[1].toLowerCase(), prompt: prompt } : null;
}
// "tell [the] [claude] <name> session to <prompt>" (or "session: <prompt>") spoken as the message, when the host
// didn't pick a chat_id. Needs "to", ":" or "," after the noun so "ask about the login session bug" stays a message.
// Only the start is searched, and the name is capped, so a long message can't make the regex slow.
var TELL_SESSION = /^\s*(?:please\s+)?(?:tell|ask)\s+(?:the\s+)?(?:claude\s+(?:code\s+)?)?(\S[^\n]{0,59}?)\s+(?:session|chat)(?:\s+to\s+|\s*[:,]\s*)/i;
// Names that are not a destination: the prefix the regex peeled off, or words resolve() treats as "create one".
var NOT_A_NAME = ['the', 'claude', 'code', 'claude code'].concat(NEW_CHAT, NEW_TASK);
function parseTellSession(message) {
  var match = TELL_SESSION.exec(message.slice(0, 200));
  var name = match ? match[1].trim() : '', prompt = match ? message.slice(match[0].length).trim() : '';
  return prompt && NOT_A_NAME.indexOf(name.toLowerCase()) < 0 ? { name: name, prompt: prompt } : null;
}
var HOSTS = ['claude.ai'];
// Apps without Pebble.permissions fail a request to a domain the user hasn't allowed the same way
// as a dead network, so there a failed request is all we know.
var PROBES = { 'claude.ai': 'https://claude.ai/' };
var BLOCKED_KEY = 'claude.blocked.v1';
function permissions() { return (typeof Pebble !== 'undefined' && Pebble.permissions) || null; }

// Resolves with the first domain whose request fails, or null once every request has answered.
function unreachableHost(request) {
  return new Promise(function (resolve) {
    var answered = 0;
    HOSTS.forEach(function (host) {
      Promise.resolve().then(function () { return request(PROBES[host]); })
        .then(function () { if (++answered === HOSTS.length) resolve(null); }, function () { resolve(host); });
    });
  });
}
// { host, sure }: the first domain not allowed (sure) or not reachable (not sure), or null.
async function blockedHost(request, query) {
  if (query === undefined) query = permissions();
  if (query) {
    for (var host of HOSTS) {
      if (await query.query('Internet/' + host) !== 'granted') return { host: host, sure: true };
    }
    return null;
  }
  var unreachable = await unreachableHost(request);
  return unreachable && { host: unreachable, sure: false };
}
async function checkReach(storage, request, query) {
  var blocked = await blockedHost(request, query);
  try {
    if (blocked) storage.setItem(BLOCKED_KEY, JSON.stringify(blocked));
    else storage.removeItem(BLOCKED_KEY);
  } catch (e) {}
  return blocked;
}
function lastBlocked(storage) {
  try {
    return JSON.parse(storage.getItem(BLOCKED_KEY)) || null;
  } catch (e) {
    return null;
  }
}
function blockedMessage(blocked) {
  var host = blocked.host;
  return 'Claude doesn\'t have permission to connect to ' + host + '. Turn on "Connect to ' + host + '" in Claude\'s Permissions' +
    (blocked.sure ? '.' : ', or check your internet connection.');
}

function PluginError(code, message) {
  var error = new Error(message);
  error.code = code;
  return error;
}
function invalid(message) { return PluginError('INVALID_ARGS', message); }
function unavailable() {
  return PluginError('PLUGIN_UNAVAILABLE', 'Claude returned an unexpected response. Open Claude to check the session.');
}
function uncertain() {
  return PluginError('PLUGIN_UNAVAILABLE', 'Delivery is uncertain. Check this session in Claude before sending again; do not automatically retry.');
}
function validCookie(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 16384 && !/[\s;\x00-\x1f\x7f]/.test(value);
}
function sessionRef(value) {
  if (typeof value !== 'string') throw invalid('Choose a Claude session.');
  if (value === 'duet:main') return { kind: 'duet', id: 'main', ref: value };
  var parts = value.split(':');
  if (parts.length !== 2 || !((parts[0] === 'chat' && UUID.test(parts[1])) ||
      (parts[0] === 'code' && CODE_ID.test(parts[1])))) throw invalid('Use a chat id from agent/chats.');
  return { kind: parts[0], id: parts[1], ref: value };
}
// The phone's IANA zone, so Claude reads "tomorrow" or "at 3pm" in the user's time.
function timeZone() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch (_) { return 'UTC'; }
}
function hasOwn(obj, key) {
  return !!obj && Object.prototype.hasOwnProperty.call(obj, key);
}
function plainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}
function cleanLog(value, max, scrubPrefixes, cookie) {
  if (value === undefined || value === null || value === '') return '';
  var text = String(value);
  if (cookie) text = text.split(cookie).join(':secret');
  text = text.replace(LOG_CTRL, ' ').replace(LOG_SECRET, ':secret').replace(LOG_UUID, ':id');
  if (scrubPrefixes) text = text.replace(LOG_PREFIX_ID, ':id');
  return text.trim().slice(0, max);
}
async function readErrorInfo(response, cookie) {
  var header = function (name) {
    return response.headers && typeof response.headers.get === 'function' ? response.headers.get(name) : null;
  };
  var cf = cleanLog(header('cf-mitigated'), 40, false, cookie);
  var contentType = cleanLog(String(header('content-type') || '').split(';')[0], 60, false, cookie);
  var isHtml = /html/i.test(contentType);
  var body = null;
  try { if (!isHtml) body = await response.json(); } catch (_) { /* Unreadable or non-JSON body. */ }
  var obj = plainObject(body), err = obj && plainObject(obj.error), details = err && plainObject(err.details);
  // Keep snake_case error codes intact (e.g. session_stale_relogin, org_policy_blocked); only scrub prefixed IDs in free text.
  var errType = cleanLog((err && err.type) || (obj && obj.type), 60, false, cookie);
  var errCode = cleanLog((err && (err.code || err.error_code || err.reason)) ||
    (details && (details.error_code || details.code || details.reason)) ||
    (obj && (obj.code || obj.error_code || obj.reason)), 60, false, cookie);
  var message = cleanLog((err && err.message) || (typeof (obj && obj.error) === 'string' && obj.error) ||
    (obj && (obj.message || obj.detail)), 200, true, cookie);
  return { cf: cf, contentType: contentType, hasJson: !!obj, isCloudflare: !!cf || isHtml, errType: errType, errCode: errCode, message: message };
}
// Only expose machine-readable labels in recordings and settings. Free text can echo prompts.
function conflictReason(info) {
  var labels = [info.errType, info.errCode].filter(function (value, i, all) {
    return value && value !== 'error' && all.indexOf(value) === i &&
      /^[a-z][a-z_]{1,47}$/.test(value) && !/^(chan|cse|cmsg|env|toolu|msg|req)_/.test(value);
  });
  return labels.join('/') || 'no error code';
}
function isToolDisabled(enabledMap, enabledKey, serverUuid) {
  if (!enabledMap) return false;
  if (typeof enabledKey === 'string' && enabledKey) {
    var value = hasOwn(enabledMap, enabledKey) ? enabledMap[enabledKey] : undefined;
    if (value === false) return true;
    if (value === true && !APPROVAL_HASH.test(enabledKey)) return false;
  }
  var newKey = 'newtools=' + serverUuid;
  return hasOwn(enabledMap, newKey) && enabledMap[newKey] === false;
}
function isToolModelVisible(tool) {
  var vis = tool._meta && tool._meta.ui && tool._meta.ui.visibility;
  return !Array.isArray(vis) || vis.indexOf('model') >= 0;
}
function isMcpApp(tool) {
  var meta = tool._meta;
  var uri = meta && (meta.ui && meta.ui.resourceUri || meta['ui/resourceUri']);
  return typeof uri === 'string' && uri.indexOf('ui://') === 0;
}
function toolNeedsApproval(tool, enabledMap) {
  if (tool.effective_max_permission === 'ask' || tool.org_max_permission === 'ask' || tool.rbac_max_permission === 'ask') return true;
  if (typeof tool.always_approved_key === 'string' && tool.always_approved_key && hasOwn(enabledMap, tool.always_approved_key)) {
    if (enabledMap[tool.always_approved_key] === true) return false;
    if (enabledMap[tool.always_approved_key] === false) return true;
  }
  if (tool.default_user_permission === 'allow') return false;
  if (tool.default_user_permission === 'ask') return true;
  return !(tool.annotations && tool.annotations.readOnlyHint === true);
}
function isServerConnected(server) {
  if (!server || !UUID.test(server.uuid) || typeof server.name !== 'string' || typeof server.url !== 'string') return false;
  if (server.member_turned_off === true || server.org_policy_blocked === true) return false;
  if (server.connection && server.connection.member_turned_off === true) return false;
  var cs = server.connection_state;
  if (cs === 'connected') return true;
  return (cs === null || cs === undefined) && !!(server.connection && server.connection.eligible === true);
}
function buildConnectorTools(server, payload, enabledMap, approvalMap) {
  if (!payload || payload.member_turned_off === true || !Array.isArray(payload.tools)) return [];
  var approvals = approvalMap === undefined ? enabledMap : approvalMap;
  var out = [];
  payload.tools.forEach(function (t) {
    if (!t || typeof t !== 'object' || typeof t.name !== 'string' || !TOOL_NAME.test(t.name) || !isToolModelVisible(t)) return;
    var schema = t.inputSchema;
    if (!schema || typeof schema !== 'object' || Array.isArray(schema) || schema.type !== 'object') return;
    if (t.user_disabled === true) return;
    if (t.effective_max_permission === 'blocked' || t.org_max_permission === 'blocked' || t.rbac_max_permission === 'blocked') return;
    if (isToolDisabled(enabledMap, t.enabled_key, server.uuid)) return;
    var entry = {
      name: t.name,
      description: typeof t.description === 'string' ? t.description : '',
      input_schema: schema,
      integration_name: server.name,
      mcp_server_uuid: server.uuid,
      mcp_server_url: server.url,
      needs_approval: toolNeedsApproval(t, approvals),
      backend_execution: true,
      is_mcp_app: isMcpApp(t),
    };
    if (t.annotations && typeof t.annotations.readOnlyHint === 'boolean') entry.read_only_hint = t.annotations.readOnlyHint;
    out.push(entry);
  });
  return out;
}
function requestId() {
  var bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(bytes);
  else for (var i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  var hex = Array.prototype.map.call(bytes, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
  return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20);
}
function chatBranch(chat) {
  if (!chat || !Array.isArray(chat.chat_messages)) throw unavailable();
  var byId = Object.create(null);
  chat.chat_messages.forEach(function (m) { if (m && UUID.test(m.uuid)) byId[m.uuid] = m; });
  var leaf = chat.current_leaf_message_uuid;
  if (!UUID.test(leaf)) throw unavailable();
  var messages = [], seen = Object.create(null), cursor = leaf;
  while (byId[cursor]) {
    if (seen[cursor]) throw unavailable();
    seen[cursor] = true;
    messages.push(byId[cursor]);
    cursor = byId[cursor].parent_message_uuid;
  }
  if (messages.length === 0) throw unavailable();
  return { leaf: leaf, messages: messages.reverse() };
}
function completionReceipt(body, assistantId, humanId) {
  var receipt = null, failed = false, stopped = false;
  String(body).split(/\r?\n\r?\n/).forEach(function (frame) {
    var data = frame.split(/\r?\n/).filter(function (line) { return line.indexOf('data:') === 0; })
      .map(function (line) { return line.slice(5).trim(); }).join('\n');
    if (!data || data === '[DONE]') return;
    try {
      var event = JSON.parse(data);
      if (event.type === 'error' || event.error) failed = true;
      if (event.type === 'message_stop') stopped = true;
      if (event.type === 'message_start' && event.message) {
        var message = event.message;
        if (message.uuid === assistantId || message.id === assistantId) receipt = humanId;
        // Claude may replace both requested UUIDs with server-generated UUIDs.
        else if (message.role === 'assistant' && UUID.test(message.uuid) && UUID.test(message.parent_uuid)) receipt = message.parent_uuid;
      }
    } catch (_) { /* Ignore non-JSON SSE frames. */ }
  });
  return !failed && stopped ? receipt : null;
}

function createService(storage, fetch, now) {
  var sending = false;
  async function load() {
    var raw = await storage.getItem(KEY);
    return raw ? JSON.parse(raw) : null;
  }
  function save(state) { return storage.setItem(KEY, JSON.stringify(state)); }
  async function required() {
    var state = await load();
    if (!state) throw PluginError('AUTH_REQUIRED', 'Sign in with Claude in plugin settings.');
    return state;
  }
  function orgPath(state) {
    if (!UUID.test(state.org)) throw invalid('Choose an organization in plugin settings.');
    return '/api/organizations/' + state.org;
  }
  function nicknames(state) {
    return state.nicknamesByOrg && state.nicknamesByOrg[state.org] || {};
  }
  function nickname(state, id) { return nicknames(state)[id] || ''; }
  // Whether a message with no chat named goes to Claude chats or Claude Code. State saved before
  // kinds existed only means Code when it was already sending to a default Code session.
  function chosenKind(state) {
    if (!state) return 'claude';
    if (KINDS.indexOf(state.kind) >= 0) return state.kind;
    return state.mode === 'default_chat' && state.selected && /^code:/.test(state.selected.session_id) ? 'code' : 'claude';
  }
  // Code needs an existing session; Duet always uses its existing main conversation.
  function mode(state) {
    return chosenKind(state) !== 'claude' || (state && state.mode === 'default_chat') ? 'default_chat' : 'new_chat';
  }
  // The saved default, when it is of the chosen kind.
  function defaultChat(state) {
    if (state && chosenKind(state) === 'duet' && UUID.test(state.org)) return { session_id: 'duet:main', title: 'Claude Duet' };
    var prefix = chosenKind(state) === 'code' ? 'code:' : 'chat:';
    return state && state.selected && state.selected.session_id.indexOf(prefix) === 0 ? state.selected : null;
  }
  function orgTrustedDevices(state) {
    if (!state || !Array.isArray(state.organizations) || !state.org) return false;
    var org = state.organizations.filter(function (o) { return o && o.id === state.org; })[0];
    return !!(org && org.trustedDevices);
  }
  function status(state) {
    var selected = defaultChat(state);
    return state ? { configured: true, organizations: state.organizations, organization: state.org, kind: chosenKind(state), mode: mode(state),
      environment: state.environment || null, nicknames: nicknames(state),
      lastConflict: state.lastConflict || null, duetBlocked: !!state.duetBlocked, trustedDevices: orgTrustedDevices(state),
      selected: selected ? Object.assign({}, selected, { nickname: nickname(state, selected.session_id) }) : null } : { configured: false };
  }
  // A failed POST is reported as uncertain delivery unless the caller says the request sent nothing.
  async function call(state, method, path, body, deliversMessage, onRefusal) {
    var risky = deliversMessage === undefined ? method === 'POST' : deliversMessage;
    var headers = { Cookie: 'sessionKey=' + state.cookie, Accept: 'application/json',
      'Content-Type': 'application/json; charset=utf-8', Origin: ORIGIN, Referer: ORIGIN + '/' };
    if (state.org) headers.Cookie += '; lastActiveOrg=' + state.org;
    if (path.indexOf('/v1/code/') === 0 || path.indexOf('/v1/environment_providers/') === 0) {
      headers['anthropic-version'] = '2023-06-01';
      headers['anthropic-beta'] = 'ccr-byoc-2025-07-29';
      headers['anthropic-client-feature'] = 'ccr';
      headers['anthropic-client-platform'] = 'web_claude_ai';
      headers['x-organization-uuid'] = state.org;
    }
    if (path.indexOf('/v1/code/aibo/') === 0 || path.indexOf('/v1/code/channels/') === 0) {
      headers['anthropic-client-app'] = 'com.anthropic.aibo.web';
    }
    if (path.endsWith('/completion')) headers.Accept = 'text/event-stream';
    var response;
    // Org, chat, session and server ids identify the user's chats and connectors.
    var route = path.split('?')[0].replace(/\/(organizations|chat_conversations|sessions|channels|remote_servers)\/[^/]+/g, '/$1/:id');
    try {
      response = await fetch(ORIGIN + path, { method: method, headers: headers,
        body: body === undefined ? undefined : JSON.stringify(body) });
    } catch (e) {
      console.error('Claude ' + method + ' ' + route + ' failed: ' + String(e).split(path).join(route));
      var failure = risky ? uncertain() : PluginError('PLUGIN_UNAVAILABLE', 'Could not reach Claude. Try opening Claude in your browser.');
      failure.unreachable = true;
      if (e && e.name === 'NotAllowedError') failure.blocked = { host: 'claude.ai', sure: true };
      throw failure;
    }
    if (response.status < 200 || response.status >= 300) console.error('Claude ' + method + ' ' + route + ': HTTP ' + response.status);
    if (response.status === 401) throw PluginError('AUTH_REQUIRED', 'Claude sign-in expired. Sign in again in settings.');
    if (response.status === 403 || response.status === 409) {
      if (onRefusal) onRefusal(); // Stop delivery polling before awaiting the error body.
      // Scrubbed reason for bug reports (MOB-18201, MOB-18394): ids, control chars and HTML are never logged.
      var info = {};
      try {
        info = await readErrorInfo(response, state && state.cookie);
        var kind = info.errType + (info.errCode && info.errCode !== info.errType ? '/' + info.errCode : '');
        console.error('Claude ' + route + ' HTTP ' + response.status + ': cf=' + (info.cf || 'none') +
          ' ' + (info.contentType || 'no-content-type') + ' ' + (kind || 'unknown') +
          (info.message ? ': ' + info.message : ''));
      } catch (_) { /* Logging must not alter the error below. */ }
      if (response.status === 403) {
        var isCodePost = method === 'POST' && path.indexOf('/v1/code/') === 0 && !!info.hasJson && !info.isCloudflare;
        var denied = PluginError('PERMISSION_DENIED', isCodePost ? TRUSTED_DEVICE_MSG
          : 'Claude blocked this request. Open Claude to check sign-in, browser verification, or organization access.');
        if (isCodePost) denied.trustedDeviceBlocked = true;
        throw denied;
      }
      if (method === 'POST' && path.endsWith('/completion')) {
        var reason = conflictReason(info);
        var conflict = PluginError('PLUGIN_UNAVAILABLE', 'Claude chat conflict (HTTP 409, ' + reason +
          '). Check the chat in Claude before resending. For a separate conversation, say “Claude, new chat …”. Please do not automatically retry.');
        conflict.chatConflictReason = reason;
        throw conflict;
      }
      throw PluginError('PLUGIN_UNAVAILABLE', 'Claude reported a session conflict (HTTP 409). Read the session to check its current state before sending again; do not automatically retry.');
    }
    if (response.status === 429) throw PluginError('RATE_LIMITED', 'Claude is rate limiting requests. Wait before trying again.');
    if (response.status === 404) throw PluginError('NOT_FOUND', 'This Claude session is no longer available in the selected organization.');
    if (response.status < 200 || response.status >= 300) {
      if (risky && response.status >= 500) throw uncertain();
      throw PluginError('PLUGIN_UNAVAILABLE', 'Claude rejected the request (HTTP ' + response.status + ').');
    }
    return response;
  }
  async function json(state, path) {
    var response = await call(state, 'GET', path);
    try { return await response.json(); } catch (_) { throw unavailable(); }
  }
  async function setDuetBlocked(org, blocked) {
    try {
      var latest = await load();
      if (!latest || latest.org !== org || !!latest.duetBlocked === blocked) return;
      if (blocked) latest.duetBlocked = true; else delete latest.duetBlocked;
      await save(latest);
    } catch (_) { /* Never mask a refusal or turn a delivered send into an error. */ }
  }
  async function organizations(cookie) {
    var rows = await json({ cookie: cookie }, '/api/organizations');
    if (!Array.isArray(rows) || rows.length === 0) throw unavailable();
    return rows.map(function (row) {
      if (!row || !UUID.test(row.uuid)) throw unavailable();
      var org = { id: row.uuid, name: typeof row.name === 'string' ? row.name : row.uuid };
      var settings = plainObject(row.settings);
      if (settings && (settings.claude_code_trusted_devices_required === true || settings.cowork_trusted_devices_required === true)) {
        org.trustedDevices = true;
      }
      return org;
    });
  }
  function cursorParam(cursor) {
    if (cursor === undefined || cursor === null || cursor === '') return '';
    if (typeof cursor !== 'string' || cursor.length > 4096) throw invalid('Invalid pagination cursor.');
    return '&cursor=' + encodeURIComponent(cursor);
  }
  function requireDuet(state) {
    if (chosenKind(state) !== 'duet') throw invalid('Choose Claude Duet in settings before sending to Duet.');
  }
  // Read-only lookup: never creates a Duet project or changes its permissions/routines.
  async function duetProject(state) {
    orgPath(state);
    var data = await json(state, DUET_PROJECT), channel = data && data.channel;
    if (!channel) throw PluginError('NOT_FOUND', 'No Claude Duet conversation is available. Open Duet in Claude first.');
    if (!CHANNEL_ID.test(channel.id) || channel.template !== 'aibo') throw unavailable();
    if (channel.archived_at || channel.disabled_at || channel.disabled_by_plan) {
      throw PluginError('PLUGIN_UNAVAILABLE', 'This Claude Duet conversation is unavailable. Open Duet in Claude first.');
    }
    return channel;
  }
  async function list(state, args) {
    orgPath(state);
    var kind = args.kind || 'chat';
    if (kind === 'duet') {
      requireDuet(state);
      var channel = await duetProject(state);
      return { sessions: [{ session_id: 'duet:main', kind: 'duet', title: 'Claude Duet',
        nickname: nickname(state, 'duet:main'), isDefault: true,
        updated_at: channel.last_message_at || '', url: ORIGIN + '/duet' }], next_cursor: null };
    }
    if (kind !== 'chat' && kind !== 'code') throw invalid('Choose chat or code.');
    var path = kind === 'chat' ? orgPath(state) + '/chat_conversations' : '/v1/code/sessions';
    var data = await json(state, path + '?limit=100' + cursorParam(args.cursor));
    var rows = Array.isArray(data) ? data : data && (kind === 'code' ? data.data : data.conversations || data.items);
    if (!Array.isArray(rows)) throw unavailable();
    var sessions = rows.map(function (row) {
      var id = kind === 'chat' ? row.uuid : row.id;
      sessionRef(kind + ':' + id);
      var session = { session_id: kind + ':' + id, kind: kind,
        nickname: nickname(state, kind + ':' + id), isDefault: !!defaultChat(state) && defaultChat(state).session_id === kind + ':' + id,
        title: (kind === 'chat' ? row.name : row.title) || 'Untitled',
        status: row.status || '', connection: row.connection_status || '',
        // Last message, not last metadata change: a Code session's updated_at also moves on archive and renames.
        updated_at: row.last_event_at || row.updated_at || '',
        archived: kind === 'chat' ? row.is_archived === true : row.status === 'archived',
        url: ORIGIN + '/' + kind + '/' + id };
      if (kind === 'code' && row.security_tier === 'elevated') session.elevated = true;
      return session;
    });
    sessions.sort(function (a, b) { return (Date.parse(b.updated_at) || 0) - (Date.parse(a.updated_at) || 0); });
    var next = Array.isArray(data) ? null : data.next_cursor || data.cursor || null;
    if (next !== null && typeof next !== 'string') throw unavailable();
    return { sessions: sessions, next_cursor: next };
  }
  // Active Code environments (Remote Control machines and cloud), as listed by claude.ai/code's picker.
  async function environments(state) {
    orgPath(state);
    var data = await json(state, '/v1/environment_providers/private/organizations/' + state.org + '/environments?limit=1000');
    var rows = data && (Array.isArray(data) ? data : data.environments || data.data);
    if (!Array.isArray(rows)) throw unavailable();
    return rows.filter(function (e) { return e && ENV_ID.test(e.environment_id) && e.state === 'active'; }).map(function (e) {
      var bridge = e.kind === 'bridge' && e.bridge_info || null;
      var dir = bridge && typeof bridge.directory === 'string' ? bridge.directory.split('/').filter(Boolean).pop() : '';
      return { id: e.environment_id, kind: e.kind || '',
        name: bridge && bridge.machine_name ? (dir ? dir + ' · ' : '') + bridge.machine_name : (e.name || e.environment_id),
        online: bridge ? bridge.online !== false : true };
    });
  }
  async function detail(state, ref) {
    if (ref.kind === 'duet') {
      requireDuet(state);
      return Object.assign({}, await duetProject(state), { title: 'Claude Duet' });
    }
    var path = ref.kind === 'chat' ? orgPath(state) + '/chat_conversations/' + ref.id +
      '?tree=True&rendering_mode=messages&render_all_tools=true' : '/v1/code/sessions/' + ref.id;
    var data = await json(state, path);
    if (ref.kind === 'code' && data && data.response_shape) data = data.response_shape;
    if (!data || (ref.kind === 'chat' ? data.uuid : data.id) !== ref.id) throw unavailable();
    return data;
  }
  function visibleText(content, includeTools = true) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content.map(function (block) {
      if (!block) return '';
      if (block.type === 'text' && typeof block.text === 'string') return block.text;
      if (includeTools && block.type === 'tool_use' && typeof block.name === 'string') return '[Tool: ' + block.name + ']';
      if (includeTools && block.type === 'tool_result') return block.is_error ? '[Tool failed]' : '[Tool finished]';
      return '';
    }).filter(Boolean).join('\n');
  }

  async function history(args) {
    var state = await required(), ref = sessionRef(args.session_id);
    orgPath(state);
    if (ref.kind !== 'code' && ref.kind !== 'chat') throw invalid('Choose a chat or Code session.');
    var data = await detail(state, ref), messages = [], next = null;
    if (ref.kind === 'chat') {
      var rows = Array.isArray(data.chat_messages) && data.chat_messages.length === 0 ? [] : chatBranch(data).messages;
      rows.forEach(function (row) {
        var structured = visibleText(row.content);
        var body = structured || row.text;
        var plain = structured ? visibleText(row.content, false) : row.text;
        if (typeof body === 'string' && body) messages.push({id: row.uuid,
          role: plain ? row.sender : 'tool', text: body, preview: plain || ''});
      });
    } else {
      var page = await json(state, '/v1/code/sessions/' + ref.id + '/events?limit=40&sort_order=desc' + cursorParam(args.cursor));
      if (!page || !Array.isArray(page.data)) throw unavailable();
      next = page.next_cursor || null;
      if (next !== null && typeof next !== 'string') throw unavailable();
      page.data.slice().reverse().forEach(function (event) {
        var payload = event && event.payload;
        if (!payload) return;
        var role = payload.type, body = '', preview = '';
        if ((role === 'user' || role === 'assistant') && payload.message) {
          body = visibleText(payload.message.content);
          preview = visibleText(payload.message.content, false);
          if (body && !preview) role = 'tool';
        }
        else if (role === 'result' && typeof payload.result === 'string') body = payload.result;
        else if (role === 'system' && typeof payload.subtype === 'string') body = payload.subtype;
        if (body) messages.push({id: String(event.id || event.event_id || event.sequence_num || payload.uuid || ''),
          role: role, text: body, preview: preview});
      });
    }
    return {title: data.title || data.name || 'Untitled', messages: messages, next_cursor: next,
      status: ref.kind === 'code' ? [data.session_status || data.status, data.connection_status].filter(Boolean).join(' / ') :
        data.is_streaming ? 'Replying' : 'Chat'};
  }

  async function deckSend(args) {
    var deadline = now() + ACTION_BUDGET_MS;
    if (typeof args.message !== 'string' || !args.message.trim() || args.message.length > 16000) throw invalid('Enter 1 to 16,000 characters.');
    var state = await required(), ref = sessionRef(args.session_id);
    orgPath(state);
    if (ref.kind !== 'code' && ref.kind !== 'chat') throw invalid('Choose a chat or Code session.');
    if (sending) throw invalid('A message is already being sent.');
    sending = true;
    try { return await send(state, ref, args.message, deadline); } finally { sending = false; }
  }
  async function config(message) {
    switch (message && message.type) {
      case 'status': return status(await load());
      case 'refresh_orgs': {
        var state = await load();
        if (!state || !validCookie(state.cookie)) return status(state);
        var orgs = await organizations(state.cookie);
        var latest = await load();
        if (!latest || latest.cookie !== state.cookie || latest.org !== state.org) return status(latest);
        latest.organizations = orgs;
        await save(latest);
        return status(latest);
      }
      case 'duet_available': {
        var state = await load();
        if (!state || !UUID.test(state.org)) return { available: false };
        var channel;
        try { channel = await duetProject(state); }
        catch (_) { return { available: false }; }
        // Duet stays opt-in: new setups default to New Claude chat, and device_protected warns before sending.
        return { available: true, deviceProtected: typeof channel.device_protected === 'boolean' ? channel.device_protected : null };
      }
      case 'connect': {
        if (!validCookie(message.session_key)) throw invalid('Claude sign-in did not return a valid session.');
        var orgs = await organizations(message.session_key);
        var state = { cookie: message.session_key, organizations: orgs, org: orgs.length === 1 ? orgs[0].id : null };
        await save(state);
        return status(state);
      }
      case 'mode': {
        var state = await required();
        if (MODES.indexOf(message.mode) < 0) throw invalid('Choose new_chat or default_chat.');
        state.mode = message.mode;
        await save(state);
        return status(state);
      }
      case 'kind': {
        var state = await required();
        if (KINDS.indexOf(message.kind) < 0) throw invalid('Choose claude, code, or duet.');
        if (message.kind === 'duet') await duetProject(state);
        state.kind = message.kind;
        await save(state);
        return status(state);
      }
      case 'organization': {
        var state = await required();
        var orgs = await organizations(state.cookie);
        if (!orgs.some(function (org) { return org.id === message.id; })) throw invalid('Choose one of your Claude organizations.');
        state.org = message.id;
        state.organizations = orgs;
        state.selected = null;
        state.environment = null;
        delete state.duetBlocked;
        delete state.lastConflict;
        if (state.kind === 'duet') { state.kind = 'claude'; state.mode = 'new_chat'; }
        await save(state);
        return status(state);
      }
      case 'list': return list(await required(), message);
      case 'environments': return { environments: await environments(await required()) };
      case 'environment': {
        var state = await required();
        if (message.id === null) state.environment = null;
        else {
          var env = (await environments(state)).filter(function (e) { return e.id === message.id; })[0];
          if (!env) throw invalid('Choose one of your Claude Code environments.');
          state.environment = { id: env.id, name: env.name };
        }
        await save(state);
        return status(state);
      }
      case 'save_session':
      case 'select': {
        var state = await required(), ref = sessionRef(message.session_id);
        if (message.kind !== undefined && message.kind !== (ref.kind === 'chat' ? 'claude' : ref.kind)) {
          throw invalid(message.kind === 'code' ? 'Choose a Claude Code session.' : 'Choose a Claude chat.');
        }
        orgPath(state);
        var data = await detail(state, ref);
        if (message.type === 'save_session') {
          if (typeof message.nickname !== 'string' || message.nickname.trim().length > 40) throw invalid('Use a nickname of at most 40 characters.');
          var name = message.nickname.trim(), names = nicknames(state);
          if (NEW_CHAT.concat(NEW_TASK).indexOf(name.toLowerCase()) >= 0) throw invalid('“' + name + '” is reserved for starting a new chat. Choose another nickname.');
          Object.keys(names).forEach(function (id) {
            if (name && names[id].toLowerCase() === name.toLowerCase()) delete names[id];
          });
          if (name) names[ref.ref] = name; else delete names[ref.ref];
          if (!state.nicknamesByOrg) state.nicknamesByOrg = {};
          state.nicknamesByOrg[state.org] = names;
        }
        if (message.type === 'select' || message.makeDefault === true) {
          state.selected = { session_id: ref.ref, title: (ref.kind === 'chat' ? data.name : data.title) || 'Untitled' };
          state.kind = ref.kind === 'chat' ? 'claude' : ref.kind;
          if (message.type === 'select') state.mode = 'default_chat';
        }
        await save(state);
        return status(state);
      }
      case 'disconnect': await storage.removeItem(KEY); return status(null);
      default: throw invalid('Unknown settings request.');
    }
  }
  async function createChat(state) {
    var id = requestId();
    var response = await call(state, 'POST', orgPath(state) + '/chat_conversations',
      { uuid: id, name: '', include_conversation_preferences: true }, false);
    var data;
    try { data = await response.json(); } catch (_) { throw PluginError('PLUGIN_UNAVAILABLE', 'Could not start a new Claude chat. Nothing was sent.'); }
    if (!data || data.uuid !== id) throw PluginError('PLUGIN_UNAVAILABLE', 'Could not start a new Claude chat. Nothing was sent.');
    return data;
  }
  // ponytail: uncached per-send discovery (no localStorage cache for ~1.5 MB tool payloads) and plugins have no fetch timeout; runs before createChat so a stall never orphans an empty chat.
  async function fetchToolsData(state) {
    try {
      var base = orgPath(state);
      var pair = await Promise.all([
        json(state, base + '/mcp/remote_servers_with_connection').catch(function () { return null; }),
        json(state, '/api/account').catch(function () { return null; }),
      ]);
      var servers = (Array.isArray(pair[0]) ? pair[0] : []).filter(isServerConnected);
      var payloads = await Promise.all(servers.map(function (s) {
        return json(state, base + '/mcp/remote_servers/' + s.uuid + '/tools').catch(function () { return null; });
      }));
      return { servers: servers, payloads: payloads, accountSettings: pair[1] && pair[1].settings || null };
    } catch (_) {
      return null;
    }
  }
  function resolveChatTools(toolsData, chatSettings) {
    if (!toolsData) return [];
    var accountSettings = toolsData.accountSettings;
    var chatMap = plainObject(chatSettings && chatSettings.enabled_mcp_tools);
    var accountMap = plainObject(accountSettings && accountSettings.enabled_mcp_tools);
    var enabledMap = accountMap && chatMap ? Object.assign({}, accountMap, chatMap) : (chatMap || accountMap);
    var approvalMap = accountMap && chatMap ? Object.assign({}, chatMap, accountMap) : (accountMap || chatMap);
    var webSearch = chatSettings && typeof chatSettings.enabled_web_search === 'boolean'
      ? chatSettings.enabled_web_search : !!(accountSettings && accountSettings.enabled_web_search);
    var tools = [];
    toolsData.servers.forEach(function (s, i) {
      tools = tools.concat(buildConnectorTools(s, toolsData.payloads[i], enabledMap, approvalMap));
    });
    if (webSearch) tools.push({ type: 'web_search_v0', name: 'web_search' });
    return tools;
  }
  // The id of the human turn posted under [parent] once Claude has saved it, else null. Turns in
  // [known] predate the send; a failed read throws.
  async function savedTurn(state, chatId, parent, id, text, known) {
    var after = await detail(state, sessionRef('chat:' + chatId));
    var turns = (Array.isArray(after.chat_messages) ? after.chat_messages : []).filter(function (m) {
      return m && m.sender === 'human' && UUID.test(m.uuid) && !known[m.uuid];
    });
    // Claude replaces the requested uuid and keeps the prompt in content, not text.
    var turn = turns.filter(function (m) { return m.uuid === id; })[0] || turns.filter(function (m) {
      var said = m.text || (Array.isArray(m.content) ? m.content.map(function (c) { return c && c.type === 'text' ? c.text : ''; }).join('') : '');
      return m.parent_message_uuid === parent && said === text;
    })[0];
    return turn ? turn.uuid : null;
  }
  // Posts one human turn under [parent] and returns the delivered message id, or throws uncertain().
  async function completeChat(state, chatId, data, parent, text, toolsData, deadline) {
    var id = requestId(), assistantId = requestId();
    var tools = resolveChatTools(toolsData, data && data.settings);
    var body = { prompt: text, parent_message_uuid: parent,
      turn_message_uuids: { human_message_uuid: id, assistant_message_uuid: assistantId },
      timezone: timeZone(), locale: 'en-US', attachments: [], files: [], sync_sources: [], rendering_mode: 'messages' };
    if (tools.length > 0) body.tools = tools;
    if (typeof data.model === 'string' && data.model) body.model = data.model;
    var known = Object.create(null);
    (Array.isArray(data.chat_messages) ? data.chat_messages : []).forEach(function (m) { if (m) known[m.uuid] = true; });
    // CoreApp's fetch resolves only after Claude's whole reply has streamed, which a long turn makes
    // outlast the host's 20 s action limit, so the chat is read for the saved turn meanwhile.
    var failed = false;
    var posted = call(state, 'POST', orgPath(state) + '/chat_conversations/' + chatId + '/completion', body,
      true, function () { failed = true; });
    var reply = posted.then(function (response) { return response.text(); }), settled = false;
    posted.catch(function () { failed = true; });
    reply.then(function () { settled = true; }, function () { settled = true; });
    try {
      // ponytail: back-to-back reads (~3/s on a phone) since plugins have no timers; space them if the host adds one.
      var until = Math.min(now() + TURN_WAIT_MS, deadline);
      for (var reads = 0; reads < TURN_READS && !settled && !failed && now() < until; reads++) {
        var saved = await savedTurn(state, chatId, parent, id, text, known);
        if (failed) break; // A refused POST is reported as before, whatever a read showed.
        if (saved) return saved;
      }
    } catch (_) { /* A failed read (a rate limit included) stops reading; the reply decides. */ }
    try { await posted; }
    catch (error) {
      // Record diagnostics only after the POST has rejected, so a polling read cannot mask it.
      if (error.chatConflictReason) {
        try {
          var latest = await load();
          if (latest && latest.cookie === state.cookie && latest.org === state.org) {
            latest.lastConflict = 'Claude HTTP 409 · ' + (parent === ROOT_MESSAGE ? 'first turn' : 'follow-up') +
              ' · ' + error.chatConflictReason + ' · ' + new Date(now()).toISOString();
            await save(latest);
          }
        } catch (_) { /* Keep the conflict visible even if storage is unavailable. */ }
      }
      throw error;
    }
    var accepted = false;
    try {
      var serverId = completionReceipt(await reply, assistantId, id);
      if (serverId) { id = serverId; accepted = true; }
    } catch (_) { /* Verify persisted human message below. */ }
    if (!accepted) {
      try {
        var persisted = await savedTurn(state, chatId, parent, id, text, known);
        if (persisted) { id = persisted; accepted = true; }
      } catch (_) { /* A failed read cannot establish delivery. */ }
    }
    if (!accepted) throw uncertain();
    return id;
  }
  function messageSent(recipient, sessionId, text) {
    return JSON.stringify({ type: 'MESSAGE_SENT', recipientName: recipient, text: text, contactId: sessionId });
  }
  // Posts one user turn to a Code session; throws uncertain() without an event acknowledgment.
  async function postCodeEvent(state, sessionId, id, text) {
    var response = await call(state, 'POST', '/v1/code/sessions/' + sessionId + '/events', {
      session_id: sessionId, events: [{ payload: { type: 'user', uuid: id,
        message: { role: 'user', content: [{ type: 'text', text: text }] } } }],
    });
    var receipt;
    try { receipt = await response.json(); } catch (_) { throw uncertain(); }
    if (!receipt || !Array.isArray(receipt.results) || receipt.results.length !== 1 || !receipt.results[0].event_id) throw uncertain();
  }
  async function send(state, ref, text, deadline) {
    if (ref.isNewTask) {
      // Same create body claude.ai/code sends; the prompt then goes as the first event, as the web app does.
      var created, session;
      try {
        created = await call(state, 'POST', '/v1/code/sessions', { environment_id: state.environment.id,
          config: { sources: [], outcomes: [] }, events: [] }, false);
      } catch (error) {
        error.message = 'Could not start a new Claude Code session. ' + error.message + ' Nothing was sent.';
        throw error;
      }
      try { session = (await created.json()).session; } catch (_) { session = null; }
      if (!session || !CODE_ID.test(session.id)) throw PluginError('PLUGIN_UNAVAILABLE', 'Could not start a new Claude Code session. Nothing was sent.');
      var eventId = requestId();
      // The session exists now, so any failure here must not invite a retry that starts a second one.
      try { await postCodeEvent(state, session.id, eventId, text); } catch (error) {
        var failed = PluginError('PLUGIN_UNAVAILABLE', 'Started a new Claude Code session on ' + state.environment.name +
          ', but your message may not have arrived. Open it in Claude (' + ORIGIN + '/code/' + session.id + ') before sending again; do not automatically retry.');
        failed.unreachable = error.unreachable; failed.blocked = error.blocked;
        throw failed;
      }
      return { text: 'Started a new Claude Code session on ' + state.environment.name + '.', session_id: 'code:' + session.id,
        message_id: eventId, url: ORIGIN + '/code/' + session.id,
        semanticResult: messageSent('Claude Code', 'code:' + session.id, text) };
    }
    if (ref.isNew) {
      var toolsData = await fetchToolsData(state);
      var chat = await createChat(state);
      var messageId = await completeChat(state, chat.uuid, chat, ROOT_MESSAGE, text, toolsData, deadline);
      return { text: 'Message submitted to Claude in a new chat.', session_id: 'chat:' + chat.uuid,
        message_id: messageId, url: ORIGIN + '/chat/' + chat.uuid,
        semanticResult: messageSent('Claude', 'chat:' + chat.uuid, text) };
    }
    // Connector discovery can take seconds. Read the current branch after it finishes.
    var existingTools = ref.kind === 'chat' ? await fetchToolsData(state) : null;
    var data = await detail(state, ref), id = requestId();
    if (ref.kind === 'duet') {
      var response;
      try {
        response = await call(state, 'POST', '/v1/code/channels/' + data.id + '/messages', {
          body: text, client_message_id: id,
        });
      } catch (error) {
        if (error && error.trustedDeviceBlocked) await setDuetBlocked(state.org, true);
        throw error;
      }
      var receipt;
      try { receipt = await response.json(); } catch (_) { throw uncertain(); }
      if (!receipt || typeof receipt.message_id !== 'string' || !/^cmsg_[A-Za-z0-9_-]{1,160}$/.test(receipt.message_id)) throw uncertain();
      if (state.duetBlocked) await setDuetBlocked(state.org, false);
      return { text: 'Message submitted to Claude Duet.', session_id: ref.ref,
        message_id: receipt.message_id, url: ORIGIN + '/duet',
        semanticResult: messageSent('Claude Duet', ref.ref, text) };
    }
    if (ref.kind === 'code') {
      if (data.status === 'archived') throw invalid('This Code session is archived. Reopen it in Claude first.');
      if (data.environment_kind === 'bridge' && data.connection_status !== 'connected') {
        throw PluginError('PLUGIN_UNAVAILABLE', 'This Claude Code session is offline. Reconnect it in Claude Code first.');
      }
      await postCodeEvent(state, ref.id, id, text);
    } else {
      var empty = Array.isArray(data.chat_messages) && data.chat_messages.length === 0;
      var branch = empty ? null : chatBranch(data);
      if (data.is_streaming || (branch && branch.messages[branch.messages.length - 1].sender !== 'assistant')) throw invalid('Wait for Claude to finish the current reply before sending.');
      id = await completeChat(state, ref.id, data, branch ? branch.leaf : ROOT_MESSAGE, text, existingTools, deadline);
    }
    var title = (ref.kind === 'chat' ? data.name : data.title) || 'Untitled';
    return { text: 'Message submitted to Claude: ' + title + '.',
      session_id: ref.ref, message_id: id, url: ORIGIN + '/' + ref.kind + '/' + ref.id,
      semanticResult: messageSent(title, ref.ref, text) };
  }
  async function resolve(state, chatId) {
    if (chatId !== undefined && chatId !== null && typeof chatId !== 'string') throw invalid('Name a Claude chat.');
    var query = (chatId || '').trim().toLowerCase();
    // Nicknames saved before "new task" was reserved keep winning.
    if (NEW_TASK.indexOf(query) >= 0 && !Object.keys(nicknames(state)).some(function (id) { return nicknames(state)[id].toLowerCase() === query; })) {
      if (!state.environment) throw invalid('Choose where new Claude Code sessions start in settings.');
      return { kind: 'code', id: null, ref: 'code:new', isNewTask: true };
    }
    if (NEW_CHAT.indexOf(query) >= 0 || (!query && mode(state) === 'new_chat')) return { kind: 'chat', id: null, ref: 'chat:new', isNew: true };
    if (!query) {
      var selected = defaultChat(state);
      if (!selected) throw invalid(chosenKind(state) === 'code' ? 'No default Claude Code session yet. Pick one in settings, or name a chat.' :
        'No default Claude chat yet. Pick one in settings, or name a chat.');
      return sessionRef(selected.session_id);
    }
    if (/^(chat|code|duet):/.test(query)) return sessionRef(chatId.trim());
    var names = nicknames(state), ids = Object.keys(names);
    var exact = ids.filter(function (id) { return names[id].toLowerCase() === query; });
    if (exact.length === 1) return sessionRef(exact[0]);
    if (chosenKind(state) === 'duet' && (query === 'duet' || query === 'claude duet')) return sessionRef('duet:main');
    var partial = ids.filter(function (id) { return names[id].toLowerCase().indexOf(query) >= 0; });
    if (partial.length === 1) return sessionRef(partial[0]);
    if (partial.length > 1) throw invalid('Multiple Claude nicknames match. Use an exact nickname or chat id.');
    // Spoken names often carry the product or the noun: "Claude chat app session" means "chat app".
    // The bare name is tried only after the full name matched nothing anywhere, nickname or title.
    var bare = query.replace(/^claude\s+(?:code\s+)?/, '').replace(/\s+(?:session|chat)$/, '');
    if (bare === query) bare = '';
    var matches = [], bareMatches = [];
    function add(list, row) { if (!list.some(function (other) { return other.session_id === row.session_id; })) list.push(row); }
    for (var kind of (chosenKind(state) === 'duet' ? ['chat', 'code', 'duet'] : ['chat', 'code'])) {
      var cursor = null, seen = Object.create(null), pages = 0;
      do {
        if (++pages > 50 || (cursor && seen[cursor])) throw invalid('Could not search every chat. Use an exact nickname or chat id.');
        if (cursor) seen[cursor] = true;
        var page;
        try { page = await list(state, { kind: kind, cursor: cursor }); }
        catch (error) {
          if (kind !== 'duet') throw error;
          break; // Optional Duet availability must not block regular chat searches.
        }
        page.sessions.forEach(function (row) {
          if (row.archived) return; // Names never reach archived chats; an id or nickname still can.
          var title = row.title.toLowerCase();
          if (row.session_id.split(':')[1].toLowerCase() === query || title.indexOf(query) >= 0) add(matches, row);
          else if (bare && title.indexOf(bare) >= 0) add(bareMatches, row);
        });
        cursor = page.next_cursor;
      } while (cursor);
    }
    if (!matches.length && bare) {
      var bareExact = ids.filter(function (id) { return names[id].toLowerCase() === bare; });
      if (bareExact.length === 1) return sessionRef(bareExact[0]);
      var barePartial = ids.filter(function (id) { return names[id].toLowerCase().indexOf(bare) >= 0; });
      if (barePartial.length === 1) return sessionRef(barePartial[0]);
      if (barePartial.length > 1) throw invalid('Multiple Claude nicknames match. Use an exact nickname or chat id.');
      matches = bareMatches;
    }
    // Control characters stripped: the message is logged.
    var said = chatId.trim().slice(0, 60).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ');
    if (!matches.length) throw invalid('No Claude chat matches "' + said + '". Choose one from agent/chats or in settings.');
    // Several titles match: the one with the latest message wins.
    matches.sort(function (a, b) { return (Date.parse(b.updated_at) || 0) - (Date.parse(a.updated_at) || 0); });
    return sessionRef(matches[0].session_id);
  }
  async function action(request) {
    var args = request && request.args || {};
    if (request && request.action === 'read_conversations') {
      if (!['chat', 'code'].includes(args.kind)) throw invalid('Choose chat or code.');
      if (args.session_id && sessionRef(args.session_id).kind !== args.kind) throw invalid('Invalid conversation.');
      var page = args.session_id ? await history(args) : await list(await required(), args);
      return {semanticResult: JSON.stringify(page)};
    }
    if (request && request.action === 'reply_to_conversation') {
      if (typeof args.message !== 'string' || args.message.length > 800) throw invalid('Reply is too long.');
      return deckSend(args);
    }
    if (!request || request.action !== 'send_to_agent') throw invalid('Unknown action.');
    if (typeof args.message !== 'string' || !args.message.trim() || args.message.length > 16000) {
      throw invalid('Provide a message between 1 and 16,000 characters.');
    }
    var startedAt = now();
    var state = await required();
    orgPath(state);
    var message = args.message, chatId = args.chat_id, spoken = !chatId && parseStartNew(message);
    if (spoken) { message = spoken.prompt; chatId = spoken.noun !== 'chat' && state.environment ? 'new task' : 'new'; }
    // Without this, "tell the chat app session to …" went to the default chat (Claude Duet) with the whole sentence.
    var named = !chatId && !spoken && parseTellSession(message);
    if (named) { message = named.prompt; chatId = named.name; }
    var ref = await resolve(state, chatId);
    if (sending) throw invalid('A Claude message is already being sent. Check it before sending another.');
    sending = true;
    try { return await send(state, ref, message + ' ⌚', startedAt + ACTION_BUDGET_MS); } finally { sending = false; }
  }
  async function source(request) {
    if (!request || request.category !== 'agent') throw invalid('Unsupported Claude source.');
    var state = await load(), selected = defaultChat(state), newChat = mode(state) === 'new_chat';
    if (request.item === 'configured') {
      var ready = !!state && (newChat ? UUID.test(state.org) : !!selected);
      var name = !state ? '' : newChat ? 'New chat' : selected ? nickname(state, selected.session_id) || selected.title : '';
      var hint = ready ? 'Connected' : !state || newChat ? 'Sign in in settings' :
        chosenKind(state) === 'code' ? 'Choose a Claude Code session in settings' : 'Choose a chat in settings';
      return { validUntilMs: now() + 60000, instances: [{ instanceId: 'claude', properties: {
        name: { shortText: { text: name } },
        configured: { boolean: { value: ready }, shortText: { text: hint } },
      } }] };
    }
    if (request.item !== 'chats') throw invalid('Unsupported Claude source.');
    state = await required();
    orgPath(state);
    var rows = [];
    for (var kind of (chosenKind(state) === 'duet' ? ['chat', 'code', 'duet'] : ['chat', 'code'])) {
      try { rows = rows.concat((await list(state, { kind: kind })).sessions.filter(function (row) { return !row.archived; })); }
      catch (error) { if (kind !== 'duet') throw error; }
    }
    rows.sort(function (a, b) { return (Date.parse(b.updated_at) || 0) - (Date.parse(a.updated_at) || 0); });
    return { validUntilMs: now() + 900000, instances: rows.map(function (row) {
      return { instanceId: row.session_id, properties: {
        name: { shortText: { text: row.nickname || row.title } },
        title: { shortText: { text: row.title } },
        url: { longText: { text: row.url } },
      } };
    }) };
  }
  return { config: config, action: action, source: source, history: history, deckSend: deckSend };
}
function safeError(error) {
  console.error('Claude request failed: ' + (error && error.code ? error.code + ': ' + error.message : error && error.name || error));
  return error && error.code ? { code: error.code, message: error.message } :
    { code: 'PLUGIN_UNAVAILABLE', message: 'Claude request failed. If sending, delivery may be uncertain; check Claude before retrying.' };
}
// Probes have no deadline, so a failed action answers from the last check and starts a new one.
function withBlockedHost(error, safe) {
  if (!error || !error.unreachable) return safe;
  var blocked = error.blocked || null;
  try {
    if (!blocked) blocked = lastBlocked(localStorage);
    checkReach(localStorage, fetch).catch(function () {});
  } catch (_) {}
  if (!blocked) return safe;
  return { code: safe.code, message: blockedMessage(blocked) + (/do not automatically retry/.test(safe.message) ? ' ' + safe.message : '') };
}
if (typeof Pebble === 'undefined' && typeof module !== 'undefined') {
  module.exports = {createService: createService};
} else {
  var service = createService(Pebble.secureStorage, fetch, Date.now);
  Pebble.registerActionHandler(function (request, response) {
    service.action(request).then(response.ok, function (error) { var e = withBlockedHost(error, safeError(error)); response.error(e.code, e.message); });
  });
  Pebble.registerSourceHandler(function (request, response) {
    service.source(request).then(response.data, function (error) { var e = withBlockedHost(error, safeError(error)); response.error(e.code, e.message); });
  });
  Pebble.registerConfigHandler(function (message, respond) {
    if (message && message.type === 'reach') {
      Promise.resolve().then(function () { return checkReach(localStorage, fetch); })
        .catch(function () { return null; }).then(function (blocked) { respond({ blocked: blocked }); });
      return;
    }
    service.config(message).then(respond, function (error) { respond({ error: safeError(error).message }); });
  });
}
