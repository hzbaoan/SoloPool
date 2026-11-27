'use strict';

// Real loopback TCP and Stratum handshakes; synthetic templates, no RPC or SQL.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { once } = require('node:events');
const { performance, PerformanceObserver, monitorEventLoopDelay } = require('node:perf_hooks');
const { ReplaySubject, BehaviorSubject, tap } = require('rxjs');
const { useContainer } = require('class-validator');
const bitcoin = require('bitcoinjs-lib');
const { identity } = require('./benchmark-gc.cjs');
const { writeWorkerResult, runJsonWorker } = require('./worker-json.cjs');
require('reflect-metadata');

const root = path.resolve(__dirname, '..');
const immediate = () => new Promise(resolve => setImmediate(resolve));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function option(name, fallback) {
  const index = process.argv.indexOf(name);
  if (index === -1) return fallback;
  assert(process.argv[index + 1] && !process.argv[index + 1].startsWith('--'), name + ' requires a value');
  return process.argv[index + 1];
}
function memory() {
  const { rss, heapUsed, external, arrayBuffers } = process.memoryUsage();
  return { rss, heapUsed, external, arrayBuffers };
}
async function collect() {
  // Let Buffer backing-store sweeping and close callbacks run between collections.
  for (let i = 0; i < 2; i++) { global.gc?.(); await immediate(); await immediate(); }
}
async function until(predicate, message, timeout = 5000) {
  const deadline = performance.now() + timeout;
  while (!predicate()) {
    assert(performance.now() < deadline, message);
    await delay(5);
  }
}

async function scenario(directory, iterations) {
  const { StratumV1Client } = require(path.join(directory, 'models/StratumV1Client.js'));
  const address = bitcoin.payments.p2wpkh({ hash: Buffer.alloc(20, 7), network: bitcoin.networks.regtest }).address;
  const updates = new ReplaySubject(1);
  const available = new BehaviorSubject(true);
  const templates = new Map();
  const jobs = new Map();
  const owners = new Map();
  let nextId = 0;
  let templateId = 0;
  const placeholder = new bitcoin.Transaction();
  placeholder.addInput(Buffer.alloc(32), 0xffffffff, 0xffffffff);
  const block = new bitcoin.Block();
  Object.assign(block, { version: 0x20000000, prevHash: Buffer.alloc(32, 1), bits: 0x207fffff,
    timestamp: Math.floor(Date.now() / 1000), transactions: [placeholder] });
  const branches = Array.from({ length: 9 }, (_, index) => Buffer.alloc(32, index + 1).toString('hex'));
  function publish() {
    const id = (++templateId).toString(16);
    const template = { block, merkle_branch: [id.padStart(64, '0'), ...branches.slice(1)],
      blockData: { id, creation: Date.now(), height: 150, coinbasevalue: 2500000000,
        clearJobs: templateId % 127 === 0, nonCoinbaseWeight: 0, networkDifficulty: 1 },
      // Make retention observable without constructing invalid large transaction sets.
      retentionProbe: Buffer.alloc(8192, templateId & 255) };
    templates.set(id, template);
    if (templates.size > 256) templates.delete(templates.keys().next().value);
    updates.next(template);
  }
  const service = {
    availability$: available.asObservable(),
    currentVersionRequired: 0,
    getJobTemplateById: id => templates.get(id),
    getJobById: id => jobs.get(id),
    getNextId: () => (++nextId).toString(16),
    addJob(job) {
      jobs.set(job.jobId, job);
      let list = owners.get(job.ownerId);
      if (!list) owners.set(job.ownerId, list = []);
      list.push(job.jobId);
      if (list.length > 16) jobs.delete(list.shift());
    },
    removeJobsForOwner(owner) {
      for (const id of owners.get(owner) || []) jobs.delete(id);
      owners.delete(owner);
    },
  };
  const config = { get: key => ({ NETWORK: 'regtest', DIFFICULTY_RETARGET_INTERVAL_SECONDS: 86400,
    POOL_IDENTIFIER: 'TCP-Backpressure' })[key] };
  const { BitcoinAddressValidator } = require(path.join(directory, 'models/validators/bitcoin-address.validator.js'));
  // Supply the same validator dependency that Nest normally injects.
  useContainer({ get: Target => Target === BitcoinAddressValidator ? new Target(config) : new Target() });
  const clients = [];
  const peers = [];
  const cleanup = [];
  const storage = { insert: async value => value, update: async () => {}, delete: async () => {}, heartbeat: async () => {} };
  const server = net.createServer(socket => {
    const state = { delivered: 0, started: 0, maxPending: 0, maxWritableLength: 0, client: null };
    const localService = { ...service, newMiningJob$: updates.pipe(tap(() => { state.delivered++; })) };
    const client = new StratumV1Client(socket, localService, { submit: async () => {} }, storage,
      storage, config, { getStatistics: async () => ({ bestDifficulty: 0 }) });
    const send = client.sendNewMiningJob.bind(client);
    client.sendNewMiningJob = async (...args) => { state.started++; return send(...args); };
    state.client = client;
    clients.push(state);
    socket.setNoDelay(true);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => { cleanup.push(client.destroy()); });
  });
  async function miner() {
    const socket = net.connect(server.address().port, '127.0.0.1');
    const peer = { socket, authorized: false, notifications: 0, latestTemplate: 0, bytes: 0, buffer: '' };
    socket.on('error', () => {});
    socket.on('data', chunk => {
      peer.bytes += chunk.length;
      peer.buffer += chunk.toString('utf8');
      let end;
      while ((end = peer.buffer.indexOf('\n')) !== -1) {
        const line = peer.buffer.slice(0, end);
        peer.buffer = peer.buffer.slice(end + 1);
        if (!line) continue;
        const value = JSON.parse(line);
        if (value.id === 2) { assert.equal(value.result, true); peer.authorized = true; }
        if (value.method === 'mining.notify') {
          const receivedTemplate = Number.parseInt(value.params[4][0], 16);
          assert(receivedTemplate >= peer.latestTemplate, 'Miner received templates out of order');
          peer.latestTemplate = receivedTemplate;
          peer.notifications++;
        }
      }
    });
    peers.push(peer);
    await once(socket, 'connect');
    socket.write(JSON.stringify({ id: 1, method: 'mining.subscribe', params: ['tcp-gc-probe'] }) + '\n' +
      JSON.stringify({ id: 2, method: 'mining.authorize', params: [address + '.probe', ''] }) + '\n');
    await until(() => peer.authorized && peer.notifications > 0, 'Stratum handshake timed out');
    return peer;
  }
  let observer;
  const histogram = monitorEventLoopDelay({ resolution: 10 });
  try {
    publish();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const slow = await miner();
    const healthy = await miner();
    for (let i = 0; i < 256; i++) { publish(); await immediate(); }
    await until(() => healthy.latestTemplate === templateId && slow.latestTemplate === templateId, 'Warmup failed');
    slow.socket.pause();
    await collect();
    const events = [];
    observer = new PerformanceObserver(list => {
      for (const entry of list.getEntries()) events.push({ start: entry.startTime, duration: entry.duration });
    });
    observer.observe({ entryTypes: ['gc'] });
    histogram.enable();
    const before = memory();
    const maxima = { ...before };
    const start = performance.now();
    for (let i = 0; i < iterations; i++) {
      publish();
      await immediate();
      for (const state of clients) {
        const pending = state.client.pendingJobWriteCount ?? Math.max(0, state.delivered - state.started);
        state.maxPending = Math.max(state.maxPending, pending);
        state.maxWritableLength = Math.max(state.maxWritableLength, state.client.socket.writableLength);
      }
      if (i % 128 === 0) {
        const sample = memory();
        for (const key of Object.keys(sample)) maxima[key] = Math.max(maxima[key], sample[key]);
      }
    }
    await until(() => healthy.latestTemplate === templateId, 'Healthy miner did not reach the latest template', 10000);
    const end = performance.now();
    await immediate(); await immediate();
    observer.disconnect(); observer = null;
    histogram.disable();
    const slowState = clients[0];
    const slowSnapshot = { disconnected: slowState.client.socket.destroyed,
      delivered: slowState.delivered, started: slowState.started,
      pending: slowState.client.pendingJobWriteCount ?? Math.max(0, slowState.delivered - slowState.started),
      maxPending: slowState.maxPending, maxWritableLength: slowState.maxWritableLength };
    const healthySnapshot = { disconnected: clients[1].client.socket.destroyed || clients[1].client.closed,
      received: healthy.notifications, latestTemplate: healthy.latestTemplate, expectedLatestTemplate: templateId,
      bytes: healthy.bytes, maxPending: clients[1].maxPending };
    assert.equal(healthySnapshot.disconnected, false, 'Healthy miner disconnected during publication');
    const measuredGc = events.filter(event => event.start >= start && event.start <= end);
    const after = memory();
    await collect();
    const retainedBeforeDisconnect = memory();
    for (const peer of peers) peer.socket.destroy();
    for (const state of clients) { state.client.socket.destroy(); cleanup.push(state.client.destroy()); }
    await Promise.all(cleanup);
    await Promise.all(clients.map(state => state.client.jobWrites));
    await immediate();
    await collect();
    const afterDisconnect = memory();
    assert.equal(owners.size, 0, 'Disconnected owners retain jobs');
    assert(clients.every(state => (state.client.pendingJobWriteCount ?? 0) === 0), 'Disconnected queue was not cleared');
    assert.equal(healthy.latestTemplate, templateId, 'Healthy miner must receive the latest public state');
    if ('pendingJobWrite' in slowState.client) {
      assert.equal(slowSnapshot.maxPending, 1, 'Test must reach the single pending-job slot');
      assert(slowSnapshot.started < slowSnapshot.delivered, 'Paused reader did not exercise latest-wins replacement');
      assert(healthySnapshot.maxPending <= 1, 'Healthy pending jobs exceeded one');
    } else if ('pendingJobWriteCount' in slowState.client) {
      assert.equal(slowSnapshot.maxPending, 64, 'Test must reach the 64-item queue boundary');
      assert(slowSnapshot.disconnected, 'Paused reader did not encounter backpressure; increase iterations');
      assert.equal(slowSnapshot.pending, 0, 'Slow queue retained pending items after overflow');
    }
    return { iterations, warmupTemplates: 256, templateRetainedPayloadBytes: 8192,
      deliveryMode: 'pendingJobWrite' in slowState.client ? 'latest-wins-single-pending' : 'queued',
      elapsedMs: end - start, microsecondsPerPublishedTemplate: (end - start) * 1000 / iterations,
      gcCount: measuredGc.length, gcEventDurationMs: measuredGc.reduce((sum, event) => sum + event.duration, 0),
      eventLoopP99Ms: histogram.percentile(99) / 1e6, eventLoopMaxMs: histogram.max / 1e6,
      memoryBeforeBytes: before, memoryAfterBytes: after, sampledMaxBytes: maxima,
      retainedBeforeDisconnectBytes: retainedBeforeDisconnect, afterDisconnectBytes: afterDisconnect,
      slow: slowSnapshot, healthy: healthySnapshot, cleanupCompleted: true };
  } finally {
    observer?.disconnect();
    histogram.disable();
    for (const peer of peers) peer.socket.destroy();
    for (const state of clients) { state.client.socket.destroy(); await state.client.destroy(); }
    if (server.listening) await new Promise(resolve => server.close(resolve));
    updates.complete(); available.complete();
  }
}

async function main() {
  assert.equal(process.versions.node.split('.')[0], '26', 'Use the project Node.js 26 runtime');
  const iterations = Number(option('--iterations', '18000'));
  assert(Number.isSafeInteger(iterations) && iterations >= 1000 && iterations <= 100000);
  const childDirectory = option('--child', null);
  if (childDirectory) {
    writeWorkerResult(await scenario(path.resolve(childDirectory), iterations));
    return;
  }
  const reference = option('--reference-root', null);
  const modes = reference ? [['reference', path.resolve(reference, 'dist')], ['project', path.join(root, 'dist')]] : [['project', path.join(root, 'dist')]];
  const results = {};
  const provenance = {};
  for (const [mode, directory] of modes) {
    const initialIdentity = identity(path.dirname(directory));
    results[mode] = runJsonWorker(process.execPath,
      ['--expose-gc', __filename, '--child', directory, '--iterations', String(iterations)], { cwd: root });
    assert.deepEqual(identity(path.dirname(directory)), initialIdentity, 'Source/build changed during TCP scenario');
    provenance[mode] = initialIdentity;
  }
  const report = { generatedAt: new Date().toISOString(), node: process.version,
    kind: 'real-loopback-tcp-paused-reader-with-healthy-peer', provenance, results,
    limitations: [
      'Real TCP sockets and Stratum subscribe/authorize/notify; template repository and persistence are controlled doubles.',
      'Templates contain synthetic Merkle branches and an explicit 8 KiB retention probe, not consensus-valid transaction sets.',
      'One paused reader and one healthy miner; template updates yield once per publication. No shares are submitted.',
      'Latest-wins delivery may skip intermediate templates; the healthy miner must receive the final public template in order.',
      'VarDiff uses the normal timer but is configured beyond the test duration; exact ordering is checked in unit tests.',
      'Memory values are snapshots and sampled maxima, not allocation bytes or exact peak RSS.',
      'GC event duration is not total concurrent GC CPU or a direct measure of all stop-the-world latency.',
      'One round per mode; timings are diagnostic, not a statistical production throughput claim.',
    ] };
  const output = option('--output', null);
  if (output) { fs.mkdirSync(path.dirname(path.resolve(output)), { recursive: true }); fs.writeFileSync(output, JSON.stringify(report, null, 2) + '\n'); }
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
}

if (require.main === module) main().catch(error => { process.stderr.write(error.stack + '\n'); process.exitCode = 1; });
module.exports = { scenario };
