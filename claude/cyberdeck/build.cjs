// Build the Blinix variant from the same plugin manifest and sources as the phone PBW.
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const pkg = require('../package.json');
const watch = require('./watch.json');
const project = path.join(__dirname, '..', 'build', 'cyberdeck');
const {projectType, ...plugin} = pkg.pebble;
pkg.pebble = {...plugin, ...watch, usesPermissions: [...plugin.usesPermissions, ...watch.usesPermissions]};
fs.mkdirSync(project, {recursive: true});
fs.writeFileSync(path.join(project, 'package.json'), JSON.stringify(pkg, null, 2));
fs.copyFileSync(path.join(__dirname, 'CMakeLists.txt'), path.join(project, 'CMakeLists.txt'));
for (const base of [__dirname, path.join(__dirname, '..')]) {
  fs.cpSync(path.join(base, 'src'), path.join(project, 'src'), {recursive: true});
}
const options = {cwd: project, stdio: 'inherit'};
execFileSync('cmake', ['-S', '.', '-B', 'build'], options);
execFileSync('cmake', ['--build', 'build'], options);
