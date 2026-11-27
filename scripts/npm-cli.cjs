const fs = require('node:fs');
const path = require('node:path');

function findNpmCli() {
  const directory = path.dirname(process.execPath);
  const candidate = [process.env.npm_execpath,
    process.env.APPDATA && path.join(process.env.APPDATA, 'npm/node_modules/npm/bin/npm-cli.js'),
    path.join(directory, 'node_modules/npm/bin/npm-cli.js'),
    path.resolve(directory, '../lib/node_modules/npm/bin/npm-cli.js'),
  ].filter(Boolean).find(file => fs.existsSync(file));
  if (!candidate) throw new Error('npm CLI not found');
  return candidate;
}

module.exports = { findNpmCli };
