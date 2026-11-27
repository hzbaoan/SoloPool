'use strict';

// Run in the final image so loader errors retain their original diagnostics.
const assert = require('node:assert/strict');

async function checkNativeRuntime() {
  assert.equal(process.versions.node.split('.')[0], '26', 'Production requires Node 26');
  const { DatabaseSync } = require('node:sqlite');
  const { Pair } = require('zeromq');
  const database = new DatabaseSync(':memory:');
  let sqliteVersion;
  try {
    database.exec('CREATE TABLE native_probe (value INTEGER NOT NULL); INSERT INTO native_probe VALUES (42);');
    const row = database.prepare('SELECT value FROM native_probe').get();
    assert.equal(row.value, 42);
    sqliteVersion = database.prepare('SELECT sqlite_version() AS version').get().version;
  } finally {
    database.close();
  }
  const socket = new Pair();
  socket.close();
  return { status: 'passed', node: process.version, platform: process.platform, arch: process.arch,
    sqliteVersion, sqliteBinding: 'node:sqlite', sqliteReadWrite: true, zeroMqSocketClosed: true };
}

module.exports = { checkNativeRuntime };
if (require.main === module) checkNativeRuntime().then(result => console.log(JSON.stringify(result)))
  .catch(error => { console.error(error); process.exitCode = 1; });
