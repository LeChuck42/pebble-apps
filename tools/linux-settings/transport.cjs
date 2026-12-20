'use strict';

const fs = require('node:fs/promises');
const {constants} = require('node:fs');
const {arch, homedir} = require('node:os');
const path = require('node:path');

function storage(dir) {
  return {
    async getItem(key) {
      try {
        const file = await fs.open(path.join(dir, key), constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const st = await file.stat();
          if (!st.isFile() || st.uid !== process.getuid() || (st.mode & 0o077)) {
            throw Object.assign(Error('Settings must be owned by you with mode 0600.'), {code: 'INVALID_PERMISSIONS'});
          }
          return await file.readFile('utf8');
        } finally { await file.close(); }
      } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
      }
    },
    async setItem(key, value) {
      await fs.mkdir(dir, {recursive: true, mode: 0o700});
      const actual = await fs.lstat(dir);
      if (!actual.isDirectory() || actual.uid !== process.getuid() || (actual.mode & 0o077)) {
        throw Object.assign(Error('Settings directory must be owned by you with mode 0700.'), {code: 'INVALID_PERMISSIONS'});
      }
      const tmp = await fs.mkdtemp(path.join(dir, '.write-'));
      const source = path.join(tmp, 'settings');
      try {
        await fs.writeFile(source, value, {mode: 0o600, flag: 'wx'});
        await fs.rename(source, path.join(dir, key));
      } finally { await fs.rm(tmp, {recursive: true, force: true}); }
    },
    async removeItem(key) {
      try { await fs.unlink(path.join(dir, key)); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  };
}

function claudeStorage() {
  const root = process.env.XDG_STATE_HOME || path.join(homedir(), '.local', 'state');
  return storage(path.join(root, 'coreapp-for-linux', 'claude'));
}

function linuxFetch(url, options = {}) {
  if (new URL(url).origin !== 'https://claude.ai') throw Error('Unexpected Claude origin.');
  const headers = new Headers(options.headers);
  headers.set('User-Agent', `CoreApp/2.1.0 (Linux; ${arch()})`);
  return fetch(url, {...options, headers, redirect: 'error'});
}

module.exports = {claudeStorage, linuxFetch};
