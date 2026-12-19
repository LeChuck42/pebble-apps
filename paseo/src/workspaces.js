import { session } from './relay.js';

const words = text => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
const key = text => words(text).join('');
const label = w => w.name === w.projectDisplayName ? w.name : w.projectDisplayName + ' / ' + w.name;

// Match a whole sequence of spoken words. "Demo Shop" matches DemoShop, "app" never matches "happy".
function mentioned(tokens, name) {
  const target = key(name);
  if (target.length < 3 || ['main', 'general', 'dev', 'home', 'work', 'master'].includes(target)) return false;
  return tokens.some((_, i) => {
    let phrase = '';
    while (i < tokens.length && phrase.length < target.length) phrase += tokens[i++];
    return phrase === target;
  });
}

const groups = {
  pinned: 'Pinned', needs_input: 'Needs input', failed: 'Failed', attention: 'Ready to review',
  running: 'Working', waiting: 'Waiting', done: 'Done', other: 'Other',
};
const group = w => w.pinnedAt ? 'pinned' : Object.hasOwn(groups, w.status) ? w.status : 'other';
const project = w => w.projectId || w.projectRootPath || w.projectDisplayName;
const sameProject = entries => new Set(entries.map(project)).size === 1;
const when = w => w.pinnedAt || w.lastUserMessageAt || w.activityAt || '';
const ordered = entries => [...entries].sort((a, b) =>
  Object.keys(groups).indexOf(group(a)) - Object.keys(groups).indexOf(group(b)) ||
  when(b).localeCompare(when(a)) || label(a).localeCompare(label(b)));

export function choices(entries) {
  return ordered(entries).map(w => {
    const peers = entries.filter(other => project(other) === project(w));
    const duplicate = entries.some(other => other.id !== w.id && key(label(other)) === key(label(w)));
    const suffix = duplicate ? ' · ' + w.id.slice(-6) : '';
    return {
      id: w.id, label: label(w) + suffix, name: w.name + suffix, project: w.projectDisplayName,
      projectId: project(w), siblings: peers.length, group: groups[group(w)], status: groups[w.status] || '',
    };
  });
}

const timestamp = value => Date.parse(value || '') || 0;
const activity = w => Math.max(timestamp(w.activityAt), timestamp(w.lastUserMessageAt));

function byActivity(a, b) {
  return activity(b) - activity(a) ||
    timestamp(b.lastUserMessageAt) - timestamp(a.lastUserMessageAt) ||
    timestamp(b.createdAt) - timestamp(a.createdAt) ||
    a.id.localeCompare(b.id);
}

// Only send routing metadata to Index. Directory paths, credentials and agent prompts stay private.
export async function indexDirectory(config) {
  const entries = await workspaces(config);
  const rows = entries.sort(byActivity).map(w => ({
    workspace_id: w.id,
    project: w.projectDisplayName,
    name: w.name,
    status: w.status,
    last_active: activity(w) ? new Date(activity(w)).toISOString() : null,
    pinned: w.pinnedAt ? true : undefined,
    project_default: config.projectDefaults?.[project(w)] === w.id || undefined,
    unnamed_default: config.workspaceId === w.id || undefined,
  }));
  return {
    text: JSON.stringify({ workspaces: rows }),
    semanticResult: JSON.stringify({ type: 'SUPPORTING_DATA', summary: 'Found ' + rows.length + ' Paseo workspaces' }),
  };
}

function mostRecent(entries) {
  // Pin time and list order are unrelated to actual workspace activity.
  const [winner] = [...entries].sort(byActivity);
  return { ...winner, reason: activity(winner) ? 'Most recent activity' : 'Automatic fallback' };
}

function resolveProject(entries, config) {
  if (!sameProject(entries)) return mostRecent(entries);
  const saved = config.projectDefaults?.[project(entries[0])];
  if (saved) {
    const selected = entries.find(w => w.id === saved);
    if (selected) return { ...selected, reason: 'Project default' };
  }
  if (entries.length === 1) return { ...entries[0], reason: 'Only workspace in project' };
  const general = entries.filter(w => {
    const name = key(w.name), p = key(w.projectDisplayName);
    const base = name.replace(/^general|general$/g, '');
    return name === 'general' || (name !== base && base && p.endsWith(base));
  });
  if (general.length > 1) return mostRecent(general);
  if (general.length === 1) return { ...general[0], reason: 'General workspace' };
  // A pin marks a favorite, not permission to send every project task to it.
  const active = entries.filter(w => w.status && w.status !== 'done');
  if (active.length === 1 && entries.every(w => w === active[0] ||
      (w.status === 'done' && key(w.name) === key(w.projectDisplayName))) &&
      new Set(entries.map(w => w.workspaceDirectory || w.projectRootPath)).size === 1) {
    return { ...active[0], reason: 'Only unfinished workspace in this folder' };
  }
  return mostRecent(entries);
}

// Compare dictated names with the daemon's names, allowing small transcription errors.
function similarity(a, b) {
  if (Math.min(a.length, b.length) < 5 || Math.abs(a.length - b.length) > 4) return 0;
  if (a.length >= 6 && b.startsWith(a)) return 0.8;
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next.push(Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + Number(a[i - 1] !== b[j - 1])));
    }
    row = next;
  }
  return 1 - row[b.length] / Math.max(a.length, b.length);
}

function spokenMatch(entries, hint, config) {
  const spoken = key(hint.replace(/\b(?:workspace|project|folder)\b/gi, ''));
  const scores = entries.map(w => ({
    w, name: similarity(spoken, key(w.name)), project: similarity(spoken, key(w.projectDisplayName)),
  }));
  const best = Math.max(...scores.map(s => Math.max(s.name, s.project)));
  if (best < 0.75) return null;
  const projects = scores.filter(s => s.project === best).map(s => s.w);
  const names = scores.filter(s => s.name === best).map(s => s.w);
  const selected = projects.length ? resolveProject(projects, config) : mostRecent(names);
  return { ...selected, reason: 'Spoken name match' };
}

export function choose(entries, task, hint, config, namedOnly = false) {
  if (!entries.length) return { error: 'No active Paseo workspaces available.' };
  const direct = entries.find(w => w.id === hint);
  if (direct) return { ...direct, reason: 'Workspace ID' };
  if (hint?.startsWith('wks_')) return { error: 'The selected workspace is unavailable.' };
  const tokens = words(task);
  const match = name => hint ? key(hint) === key(name) : mentioned(tokens, name);
  const projects = entries.filter(w => match(w.projectDisplayName));
  const pool = projects.length ? projects : entries;
  // A workspace titled exactly like the project is not an explicit selection of that workspace.
  const names = pool.filter(w => (key(w.name) !== key(w.projectDisplayName) && match(w.name)) ||
    (w.name !== w.projectDisplayName && match(label(w))));
  if (names.length > 1) return mostRecent(names);
  if (names.length === 1) return { ...names[0], reason: 'Workspace name' };
  if (projects.length) {
    // Index sometimes extracts only the project. Keep a more specific spoken workspace title.
    if (hint) {
      const more = projects.filter(w => key(w.name) !== key(w.projectDisplayName) && mentioned(tokens, w.name));
      if (more.length > 1) return mostRecent(more);
      if (more.length === 1) return { ...more[0], reason: 'Workspace name in request' };
    }
    // Only use topic words inside an already identified project. Shared terms cannot break ties.
    if (projects.length > 1) {
      const ignored = new Set(['general', 'agent', 'main', 'task', 'project', 'workspace', 'with', 'from', 'the', 'and', 'for', 'app', 'new']);
      const terms = projects.map(w => words(w.name).filter(t => t.length >= 3 && !ignored.has(t) &&
        !key(w.projectDisplayName).includes(t) && tokens.includes(t)));
      const specific = projects.filter((_, i) => terms[i].some(t => terms.filter(a => a.includes(t)).length === 1));
      if (specific.length === 1) return { ...specific[0], reason: 'Unique title keyword in project' };
      if (specific.length > 1) return mostRecent(specific);
      const related = projects.filter((_, i) => terms[i].length);
      if (related.length > 1) return mostRecent(related);
    }
    return resolveProject(projects, config);
  }
  if (hint) {
    // Resolve the explicit destination separately so words in the task cannot override it.
    const embedded = choose(entries, hint, '', config, true);
    return embedded || spokenMatch(entries, hint, config) ||
      choose(entries, task, '', config, true) || { error: 'No matching workspace. No job started.' };
  }
  if (namedOnly) return null;
  if (config.workspaceId) {
    const selected = entries.find(w => w.id === config.workspaceId);
    if (selected) return { ...selected, reason: 'Default for unnamed jobs' };
  }
  if (entries.length === 1) return { ...entries[0], reason: 'Only workspace' };
  return mostRecent(entries);
}

export async function* pages(config, type, fields, limit = 50) {
  let cursor;
  do {
    const result = await session(config, {
      type, requestId: randomId(), page: { limit, cursor }, ...fields,
    });
    if (!Array.isArray(result.entries)) throw Error('Directory unavailable');
    yield result.entries;
    cursor = result.pageInfo?.nextCursor;
  } while (cursor);
}

export const randomId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');

export async function workspaces(config) {
  const all = [];
  for await (const entries of pages(config, 'fetch_workspaces_request')) {
    all.push(...entries.filter(w => !w.archivedAt && !w.background && !w.internal && !w.archivingAt));
  }
  return [...new Map(all.map(w => [w.id, w])).values()];
}

export async function route(config, task, hint, workspaceId) {
  const entries = await workspaces(config);
  // Never reinterpret a stale or invented Index ID as a name or a request for the latest project.
  const workspace = workspaceId === undefined
    ? choose(entries, task, hint, config)
    : entries.find(w => w.id === workspaceId);
  if (!workspace) return { error: 'Selected workspace unavailable. No job started.' };
  if (workspace.error) return workspace;
  const projectKey = workspace.project?.projectKey;
  const query = {
    filter: projectKey ? { projectKeys: [projectKey] } : {},
    sort: [{ key: 'created_at', direction: 'desc' }],
  };
  // Composer preferences are local to each Paseo client. Never inherit another agent's permissions or prompt.
  const [provider, ...model] = config.provider.split('/');
  let modes;
  let settings = { provider, model: model.join('/') || undefined };
  for await (const entries of pages(config, 'fetch_agents_request', query)) {
    const agent = entries.map(e => e.agent).find(a => a.workspaceId === workspace.id && !a.archivedAt && !a.background);
    if (agent) {
      modes = agent.availableModes;
      settings = { provider: agent.provider, model: agent.model || undefined, thinkingOptionId: agent.thinkingOptionId || undefined };
      break;
    }
  }
  const supportsAuto = modes?.length ? modes.some(mode => mode.id === 'auto') : ['claude', 'codex'].includes(settings.provider);
  if (config.access !== 'provider' && supportsAuto) settings.modeId = 'auto';
  return {
    workspaceId: workspace.id, reason: workspace.reason || 'Index workspace ID', label: label(workspace),
    settings: { ...settings, cwd: workspace.workspaceDirectory || workspace.projectRootPath },
  };
}
