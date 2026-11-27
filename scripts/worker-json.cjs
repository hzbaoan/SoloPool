'use strict';

// Keep machine-readable worker receipts separate from application stdout/stderr logs.
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const RESULT_FD_ENV = 'SOLO_POOL_WORKER_RESULT_FD';

function writeWorkerResult(value) {
  const fd = process.env[RESULT_FD_ENV] === '3' ? 3 : 1;
  const bytes = Buffer.from(JSON.stringify(value) + '\n');
  let offset = 0;
  while (offset < bytes.length) {
    const written = fs.writeSync(fd, bytes, offset, bytes.length - offset);
    if (written <= 0) throw new Error('Worker result write made no progress');
    offset += written;
  }
}

function runJsonWorker(executable, args, options = {}) {
  const result = spawnSync(executable, args, {
    timeout: 120000, maxBuffer: 16 * 1024 * 1024, windowsHide: true, ...options,
    env: { ...process.env, ...options.env, [RESULT_FD_ENV]: '3' },
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
  });
  if (result.error) throw new Error('Worker process failed: ' + result.error.message);
  if (result.status !== 0) {
    throw new Error(`Worker exited with ${result.signal ? 'signal ' + result.signal : 'status ' + result.status}: ` +
      (result.stderr || result.stdout || 'no diagnostic output'));
  }
  const receipt = result.output?.[3] || '';
  try { return JSON.parse(receipt); }
  catch {
    // Never recover from stdout: it may contain unrelated logs or a plausible but invalid receipt.
    throw new Error(`Worker result pipe contained invalid JSON: ${receipt.slice(0, 1000)}\n${result.stderr || ''}`);
  }
}

module.exports = { writeWorkerResult, runJsonWorker };
