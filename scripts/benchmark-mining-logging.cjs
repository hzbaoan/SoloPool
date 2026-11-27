'use strict';

// Local regression probe: real P2P framing/handlers + job fan-out, controlled sockets and log sinks.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { EventEmitter } = require('node:events');
const { createHash } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { Subject } = require('rxjs');
const bitcoin = require('bitcoinjs-lib');
const ROOT = path.resolve(__dirname, '..');
const HEADER = Buffer.from('010000006fe28c0ab6f1b372c1a6a246ae63f74f931e8365e15a089c68d6190000000000' +
  '982051fd1e4ba744bbbe680e1fee14677ba1a3c3540bf7b1cdb606e857233e0e61bc6649ffff001d01e36299', 'hex');
const MAGIC = 0xd9b4bef9;
const fixedTime = 1795708800000;
const immediate = () => new Promise(resolve => setImmediate(resolve));
let observedHashCalls = 0;
let phaseActive = false;
let criticalLogLines = 0;

function load(root) {
  const file = relative => path.join(root, 'dist', relative + '.js');
  const loggerFile = file('utils/pool-logger');
  return {
    root, Jobs: require(file('services/stratum-v1-jobs.service')).StratumV1JobsService,
    Miner: require(file('models/StratumV1Client')).StratumV1Client,
    p2p: require(file('services/bitcoin-p2p-fast.service')),
    logger: fs.existsSync(loggerFile) ? require(loggerFile) : null,
  };
}

class PeerSocket extends EventEmitter {
  constructor() { super(); this.destroyed = false; this.paused = false; this.frames = []; this.remoteAddress = '127.0.0.1'; this.remotePort = 8333; }
  setNoDelay() {}
  pause() { this.paused = true; }
  resume() { this.paused = false; while (!this.paused && this.frames.length) this.emit('data', this.frames.shift()); }
  receive(frame) { if (this.paused) this.frames.push(frame); else this.emit('data', frame); }
  write(_frame, callback) { callback?.(); return true; }
  destroy() { if (!this.destroyed) { this.destroyed = true; this.emit('close'); } }
}

class MinerSocket extends EventEmitter {
  constructor(record) { super(); this.record = record; this.destroyed = false; this.writableEnded = false; this.writableLength = 0; }
  write(message, callback) { this.record(message); callback?.(); return true; }
  destroy() { if (!this.destroyed) { this.destroyed = true; this.emit('close'); } }
}

async function round(lib, owners, level) {
  lib.logger?.configurePoolLogging(level);
  const config = { get: key => key === 'NETWORK' ? 'mainnet' : undefined };
  const peer = new lib.p2p.BitcoinP2pFastService(config);
  const templates = new Subject();
  const jobs = new lib.Jobs({ blockTemplate$: templates.asObservable() }, peer, config);
  const header = lib.p2p.parseBitcoinP2pHeader(HEADER, '127.0.0.1:8333');
  const clients = [];
  let tcp, peerTask;
  const connection = new AbortController();
  const originalConnect = net.createConnection;
  let started = 0, firstMs = 0, lastMs = 0, received = 0, resolveAll;
  const allReceived = new Promise(resolve => { resolveAll = resolve; });
  const digest = createHash('sha256');
  try {
    templates.next({ version: 0x20000000, previousblockhash: header.previousBlockHash, transactions: [],
      vbrequired: 0, height: 1, coinbasevalue: 5000000000, bits: '1d00ffff',
      target: (0xffffn << 208n).toString(16).padStart(64, '0'), mintime: header.time, curtime: header.time });
    await Promise.resolve();
    const address = bitcoin.payments.p2wpkh({ hash: Buffer.alloc(20, 1) }).address;
    for (let i = 0; i < owners; i++) {
      const socket = new MinerSocket(message => {
        if (!started) return;
        const notify = JSON.parse(message);
        assert.equal(notify.method, 'mining.notify'); assert.equal(notify.params[8], true);
        digest.update(message);
        const elapsed = performance.now() - started;
        if (!received) firstMs = elapsed;
        lastMs = elapsed;
        if (++received === owners) { phaseActive = false; resolveAll(); }
      });
      const client = new lib.Miner(socket, jobs, {}, {}, {}, config, {});
      client.extraNonceAndSessionId = i.toString(16).padStart(16, '0');
      client.clientAuthorization = { address, worker: 'worker' }; client.stratumInitialized = true;
      client.stratumSubscription = jobs.newMiningJob$.subscribe(template =>
        client.enqueueJobWrite({ templateId: template.blockData.id }, template.blockData.clearJobs));
      clients.push(client);
    }
    await Promise.all(clients.map(client => client.jobWrites));
    net.createConnection = () => { tcp = new PeerSocket(); return tcp; };
    peerTask = peer.runPeerSession({ host: '127.0.0.1', port: 8333, display: '127.0.0.1:8333' },
      MAGIC, 0xffffn << 208n, connection.signal);
    tcp.emit('connect');
    await immediate();
    tcp.receive(lib.p2p.createBitcoinP2pMessage('version', lib.p2p.buildVersionPayload(0), MAGIC));
    tcp.receive(lib.p2p.createBitcoinP2pMessage('verack', Buffer.alloc(0), MAGIC));
    await immediate(); await immediate();
    await lib.logger?.flushPoolLogs?.();
    const frame = lib.p2p.createBitcoinP2pMessage('cmpctblock', HEADER, MAGIC);
    global.gc?.();
    const beforeHashes = observedHashCalls;
    criticalLogLines = 0; phaseActive = true;
    started = performance.now();
    tcp.receive(frame);
    await allReceived;
    const outputBeforeLastNotify = criticalLogLines;
    // Include completion bookkeeping, while measuring latency at socket.write above.
    await Promise.all(clients.map(client => client.jobWrites));
    const hashCalls = observedHashCalls - beforeHashes;
    assert.equal(received, owners);
    assert.equal(Object.values(jobs.blocks).at(-1).blockData.source, 'P2P_FAST');
    return { firstMs, lastMs, hashCalls, outputBeforeLastNotify, notifySha256: digest.digest('hex') };
  } finally {
    net.createConnection = originalConnect;
    phaseActive = false;
    connection.abort(); peer.onModuleDestroy(); await peerTask;
    jobs.onModuleDestroy(); await Promise.all(clients.map(client => client.destroy()));
    await lib.logger?.flushPoolLogs?.();
  }
}

function percentile(values, fraction) { return [...values].sort((a, b) => a - b)[Math.ceil(values.length * fraction) - 1]; }

async function main() {
  assert.equal(Number(process.versions.node.split('.')[0]), 26, 'Use Node.js 26 for comparable measurements');
  const roots = process.argv.slice(2);
  if (!roots.length) roots.push(ROOT);
  const libs = roots.map(value => load(path.resolve(value)));
  const levels = (process.env.LOG_BENCH_LEVELS || 'info').split(',');
  assert(levels.every(level => ['error', 'warn', 'info', 'debug'].includes(level)));
  const cases = libs.flatMap(lib => levels.map(level => ({ lib, level })));
  const output = path.resolve(process.env.LOG_BENCH_OUTPUT || path.join(ROOT, 'artifacts', 'benchmark-mining-logging.json'));
  const nullFd = fs.openSync(os.devNull, 'w');
  const actualWrite = fs.write, actualWriteSync = fs.writeSync;
  const actualLog = console.log, actualWarn = console.warn, actualError = console.error, actualNow = Date.now;
  const actualHash = bitcoin.crypto.hash256;
  let lines = 0, sinkDelayMs = 0;
  const sink = (...args) => {
    lines++;
    if (phaseActive) criticalLogLines++;
    if (sinkDelayMs) { const until = performance.now() + sinkDelayMs; while (performance.now() < until) {} }
    actualWriteSync(nullFd, args.join(' ') + '\n');
  };
  const rows = [];
  try {
    Date.now = () => fixedTime;
    // One stable wrapper avoids repeatedly invalidating V8's optimized crypto call sites between samples.
    bitcoin.crypto.hash256 = (...args) => { observedHashCalls++; return actualHash(...args); };
    console.log = console.warn = console.error = sink;
    fs.write = (fd, buffer, offset, length, position, callback) => {
      if (fd !== 1 && fd !== 2) return actualWrite(fd, buffer, offset, length, position, callback);
      lines += buffer.subarray(offset, offset + length).toString('utf8').split('\n').length - 1;
      if (phaseActive) criticalLogLines += buffer.subarray(offset, offset + length).toString('utf8').split('\n').length - 1;
      if (sinkDelayMs) {
        setTimeout(() => actualWrite(nullFd, buffer, offset, length, position, callback), sinkDelayMs);
        return;
      }
      return actualWrite(nullFd, buffer, offset, length, position, callback);
    };
    const trials = Number(process.env.LOG_BENCH_TRIALS || 25);
    for (const scenario of [{ name: 'null_device', delay: 0 }, { name: 'slow_sink_model', delay: 0.25 }]) {
      sinkDelayMs = scenario.delay;
      for (const owners of [1, 32, 128]) {
        const measurements = new Map(cases.map(entry => [entry, []]));
        for (let trial = -10; trial < trials; trial++) {
          const ordered = trial % 2 ? [...cases].reverse() : cases;
          for (const entry of ordered) {
            const before = lines;
            const result = await round(entry.lib, owners, entry.level);
            if (trial >= 0) measurements.get(entry).push({ ...result, logLines: lines - before });
          }
        }
        const expected = measurements.get(cases[0])[0];
        for (const entry of cases) {
          const samples = measurements.get(entry);
          assert(samples.every(sample => sample.notifySha256 === expected.notifySha256), 'Mining notify bytes changed');
          assert(samples.every(sample => sample.hashCalls === expected.hashCalls), 'Additional hashing on the fast path');
          rows.push({ scenario: scenario.name, owners, project: entry.lib.root, level: entry.level, trials,
            medianFirstMs: percentile(samples.map(sample => sample.firstMs), 0.5),
            p95FirstMs: percentile(samples.map(sample => sample.firstMs), 0.95),
            medianLastMs: percentile(samples.map(sample => sample.lastMs), 0.5),
            p95LastMs: percentile(samples.map(sample => sample.lastMs), 0.95),
            medianLogLines: percentile(samples.map(sample => sample.logLines), 0.5),
            maxOutputBeforeLastNotify: Math.max(...samples.map(sample => sample.outputBeforeLastNotify)),
            hashCalls: expected.hashCalls, notifySha256: expected.notifySha256 });
        }
      }
    }
  } finally {
    fs.write = actualWrite; console.log = actualLog; console.warn = actualWarn; console.error = actualError;
    bitcoin.crypto.hash256 = actualHash;
    Date.now = actualNow; fs.closeSync(nullFd);
  }
  const report = { generatedAt: new Date().toISOString(), node: process.version, platform: process.platform,
    cpu: os.cpus()[0]?.model, rows, limitations: [
      'Controlled in-process sockets; timings exclude kernel/TCP, WAN, actual miner parsing, SQL and RPC.',
      'The slow sink is an explicit model, not a measured production log device.',
      'Local timing noise cannot establish zero overhead or a production latency guarantee.',
    ] };
  fs.mkdirSync(path.dirname(output), { recursive: true }); fs.writeFileSync(output, JSON.stringify(report, null, 2) + '\n');
  actualLog(JSON.stringify({ output, rows }, null, 2));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
