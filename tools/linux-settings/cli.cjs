#!/usr/bin/env node
'use strict';

const {claudeStorage, linuxFetch} = require('./transport.cjs');
const {spawnSync} = require('node:child_process');
const {createInterface} = require('node:readline/promises');

const plugins = {
  claude: require('../../claude/settings/terminal.cjs')
};

async function main() {
  const [name, command] = process.argv.slice(2);
  if (!name) {
    console.log('Linux plugin settings\n  claude   Claude and Claude Code\n\nRun coreapp-settings claude to open settings.');
    return;
  }
  if (!Object.hasOwn(plugins, name) || (command && command !== 'status')) {
    throw Error('Usage: coreapp-settings [claude [status]]');
  }
  const plugin = plugins[name];
  const config = plugin.create(claudeStorage(), linuxFetch);
  if (command === 'status') {
    plugin.show(await config({type: 'status'}));
    return;
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw Error('Settings need an interactive terminal.');
  const io = createInterface({input: process.stdin, output: process.stdout});
  const ask = question => io.question(question);
  async function choose(title, rows) {
    if (!rows.length) { console.log('No options available.'); return null; }
    console.log('\n' + title);
    rows.forEach((row, index) => console.log('  ' + (index + 1) + '  ' + row.label));
    const answer = await ask('Choose a number, or Enter to go back: ');
    if (!/^\d+$/.test(answer) || !rows[Number(answer) - 1]) return null;
    return rows[Number(answer) - 1].id;
  }
  function secret() {
    io.pause();
    try {
      const result = spawnSync('python3', ['-c',
        'import getpass,sys; sys.stdout.write(getpass.getpass("Claude sessionKey: "))'],
      {stdin: 'inherit', stdio: ['inherit', 'pipe', 'inherit'], encoding: 'utf8'});
      if (result.status !== 0 || !result.stdout) throw Object.assign(Error('Sign-in cancelled.'), {code: 'CANCELLED'});
      return result.stdout.trim();
    } finally { io.resume(); }
  }
  try {
    while (true) {
      const state = await config({type: 'status'});
      plugin.show(state);
      const entries = plugin.menu(state);
      const choice = await choose('Claude settings', entries);
      if (choice === null) return;
      try { await plugin.apply(choice, state, {config, choose, ask, secret}); }
      catch (error) { console.error(error.code ? error.message : 'The request failed. Check the network and try again.'); }
    }
  } finally { io.close(); }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
