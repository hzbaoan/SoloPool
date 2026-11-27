const { bytes, satoshis } = require('./bitcoin-data.cjs');
'use strict';

// Measure compiled project workloads with an optional reference project.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { createHash } = require('node:crypto');
const { writeWorkerResult, runJsonWorker } = require('./worker-json.cjs');
const { performance, PerformanceObserver } = require('node:perf_hooks');

const ROOT = path.resolve(__dirname, '..');
const SCENARIOS = ['fanout', 'shares', 'blocked'];
const immediate = () => new Promise(resolve => setImmediate(resolve));
const sha256 = value => createHash('sha256').update(value).digest('hex');

function options(argv) {
  const result = { referenceRoot: null,
    projectRoot: ROOT, output: path.join(ROOT, 'artifacts/benchmark-gc.json'),
    rounds: 3, scenario: 'all', owners: 1024, batches: 16, shares: 25000, publications: 1000, payloadBytes: 16384,
    blockedYieldEvery: 100 };
  const fields = { '--reference-root': 'referenceRoot', '--project-root': 'projectRoot', '--output': 'output',
    '--rounds': 'rounds', '--scenario': 'scenario', '--owners': 'owners', '--batches': 'batches',
    '--shares': 'shares', '--publications': 'publications', '--payload-bytes': 'payloadBytes',
    '--blocked-yield-every': 'blockedYieldEvery',
    '--worker': 'worker', '--version-root': 'versionRoot' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--verify-only') { result.verifyOnly = true; continue; }
    const field = fields[argv[i]];
    if (!field || argv[i + 1] === undefined) throw new Error(`Unknown or incomplete option: ${argv[i]}`);
    result[field] = argv[++i];
  }
  for (const [key, min, max] of [['rounds', 1, 9], ['owners', 1, 8192], ['batches', 1, 128],
    ['shares', 1, 50000], ['publications', 2, 5000], ['payloadBytes', 0, 65536], ['blockedYieldEvery', 1, 5000]]) {
    result[key] = Number(result[key]);
    if (!Number.isSafeInteger(result[key]) || result[key] < min || result[key] > max) throw new Error(`Invalid ${key}`);
  }
  if (!['all', 'correctness', ...SCENARIOS].includes(result.scenario)) throw new Error('Invalid scenario');
  if (result.worker && !['correctness', ...SCENARIOS].includes(result.worker)) throw new Error('Invalid worker');
  return result;
}

function treeIdentity(directory, extension) {
  if (!fs.existsSync(directory)) throw new Error(`Missing directory: ${directory}`);
  const files = [];
  function visit(current) {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.name.endsWith(extension)) files.push(full);
    }
  }
  visit(directory);
  if (!files.length) throw new Error(`No ${extension} files in ${directory}`);
  const hash = createHash('sha256');
  for (const file of files) {
    const relative = path.relative(directory, file).replaceAll('\\', '/');
    hash.update(relative + '\0'); hash.update(fs.readFileSync(file)); hash.update('\0');
  }
  return { files: files.length, sha256: hash.digest('hex') };
}

function identity(versionRoot) {
  const resolved = path.resolve(versionRoot);
  const configFiles = ['package.json', 'tsconfig.json', 'tsconfig.base.json', 'tsconfig.build.json', 'nest-cli.json'];
  return { root: resolved, source: treeIdentity(path.join(resolved, 'src'), '.ts'),
    build: treeIdentity(path.join(resolved, 'dist'), '.js'),
    configuration: Object.fromEntries(configFiles.filter(file => fs.existsSync(path.join(resolved, file))
    ).map(file => [file, sha256(fs.readFileSync(path.join(resolved, file)))])) };
}

function runtimeInputs(runtimeRoot = ROOT) {
  const shared = path.join(runtimeRoot, 'packages', 'shared');
  const installedLock = path.join(runtimeRoot, 'node_modules', '.package-lock.json');
  return { dependencyLockSha256: sha256(fs.readFileSync(path.join(runtimeRoot, 'package-lock.json'))),
    installedDependencyLockSha256: fs.existsSync(installedLock) ? sha256(fs.readFileSync(installedLock)) : null,
    shared: { source: treeIdentity(path.join(shared, 'src'), '.ts'),
      build: treeIdentity(path.join(shared, 'dist'), '.js'),
      configuration: Object.fromEntries(['package.json', 'tsconfig.json'].map(file =>
        [file, sha256(fs.readFileSync(path.join(shared, file)))])) } };
}

const { verifyCompiledSource } = require('./verify-build.cjs');

function loadVersion(versionRoot) {
  require('reflect-metadata');
  const dist = path.join(path.resolve(versionRoot), 'dist');
  const get = name => require(path.join(dist, name));
  return { bitcoin: require('bitcoinjs-lib'), rxjs: require('rxjs'),
    MiningJob: get('models/MiningJob').MiningJob,
    Client: get('models/StratumV1Client').StratumV1Client,
    Statistics: get('models/StratumV1ClientStatistics').StratumV1ClientStatistics,
    Jobs: get('services/stratum-v1-jobs.service').StratumV1JobsService,
    Submit: get('models/stratum-messages/MiningSubmitMessage').MiningSubmitMessage,
    Difficulty: get('utils/difficulty.utils').DifficultyUtils };
}

function fixture(lib, count = 500) {
  const bitcoin = lib.bitcoin;
  const placeholder = new bitcoin.Transaction();
  placeholder.version = 2;
  placeholder.addInput(Buffer.alloc(32), 0xffffffff, 0xffffffff);
  placeholder.ins[0].witness = [Buffer.alloc(32)];
  const transactions = [placeholder];
  for (let i = 0; i < count; i++) {
    const tx = new bitcoin.Transaction(); tx.version = 2;
    const previous = Buffer.alloc(32, 2); previous.writeUInt32LE(i, 0);
    tx.addInput(previous, 0, 0xfffffffe);
    tx.ins[0].witness = [Buffer.alloc(72, 3), Buffer.alloc(33, 4)];
    tx.addOutput(Buffer.from('0014' + '11'.repeat(20), 'hex'), BigInt(10000));
    transactions.push(tx);
  }
  const block = new bitcoin.Block();
  Object.assign(block, { version: 0x20002000, prevHash: Buffer.alloc(32, 5), bits: 0x01010000,
    timestamp: 1700000000, transactions });
  block.witnessCommit = bitcoin.Block.calculateMerkleRoot(transactions, true);
  let level = transactions.map(tx => tx.getHash(false));
  const branches = [];
  while (level.length > 1) {
    branches.push(bytes(level[1]).toString('hex'));
    const next = [];
    for (let i = 0; i < level.length; i += 2) next.push(bitcoin.crypto.hash256(Buffer.concat([level[i], level[i + 1] || level[i]])));
    level = next;
  }
  block.merkleRoot = level[0];
  return { block, merkle_branch: branches, blockData: {
    id: '1', creation: Date.now(), height: 840000, coinbasevalue: 312500000,
    clearJobs: false, networkDifficulty: 1, versionRequired: 0x2000,
    nonCoinbaseWeight: block.weight() - placeholder.weight(),
  } };
}

function configuration() {
  const values = { NETWORK: 'testnet', POOL_IDENTIFIER: 'GC-Comparison', EXTRANONCE1_BYTES: 8,
    EXTRANONCE2_BYTES: 4, DIFFICULTY_RETARGET_INTERVAL_SECONDS: 86400 };
  return { get: key => values[key] };
}

const environments = new WeakMap();
function environment(lib) {
  let value = environments.get(lib);
  if (!value) {
    const network = lib.bitcoin.networks.testnet;
    value = { network, address: lib.bitcoin.payments.p2wpkh({ hash: Buffer.alloc(20, 1), network }).address,
      config: configuration() };
    environments.set(lib, value);
  }
  return value;
}

function makeJob(lib, template, id = 'a', owner = 'owner', difficulty = 1e-100, mask = 0, n1 = 8, n2 = 4) {
  const { network, address, config } = environment(lib);
  return new lib.MiningJob(config, network, id, address, template, owner, difficulty, mask, n1, n2);
}

class ControlledSocket extends EventEmitter {
  destroyed = false;
  writableEnded = false;
  writableLength = 0;
  errors = [];
  callbacks = [];
  block = false;
  writeCalls = 0;
  bytesWritten = 0;
  write(message, callback) {
    this.writeCalls++;
    const bytes = Buffer.byteLength(message); this.bytesWritten += bytes;
    const parsed = JSON.parse(message);
    if (parsed.error) this.errors.push(parsed.error[0]);
    if (this.block) { this.writableLength += bytes; this.callbacks.push(callback); }
    else callback?.();
    return !this.block;
  }
  destroy() {
    if (this.destroyed) return this;
    this.destroyed = true; this.writableLength = 0;
    for (const callback of this.callbacks.splice(0)) callback?.(new Error('controlled disconnect'));
    this.emit('close');
    return this;
  }
  release() {
    this.block = false; this.writableLength = 0;
    for (const callback of this.callbacks.splice(0)) callback?.();
  }
  pause() {}
  resume() {}
}

function setupClient(lib, template, suppliedJobs) {
  const socket = new ControlledSocket();
  const jobs = suppliedJobs || { jobs: Object.create(null), blocks: { [template.blockData.id]: template },
    addJob(job) { this.jobs[job.jobId] = job; },
    getJobById(id) { return this.jobs[id]; },
    getJobTemplateById(id) { return this.blocks[id]; },
    getNextId() { return String(Object.keys(this.jobs).length + 1); },
    removeJobsForOwner(owner) { for (const id of Object.keys(this.jobs)) if (this.jobs[id].ownerId === owner) delete this.jobs[id]; } };
  const persistence = { inserts: 0, updates: 0, heartbeats: 0, best: 0 };
  const repository = { insert: async value => ({ ...value }), delete: async () => {},
    heartbeat: async () => { persistence.heartbeats++; }, updateBestDifficulty: async () => { persistence.best++; } };
  const statistics = { insert: async () => { persistence.inserts++; }, update: async () => { persistence.updates++; } };
  const candidates = [];
  const submitter = { submit: async value => { candidates.push(value); } };
  const miner = { getStatistics: async () => ({ bestDifficulty: Number.MAX_VALUE }), updateBestDifficulty: async () => {} };
  const client = new lib.Client(socket, jobs, submitter, repository, statistics, configuration(), miner);
  const { address } = environment(lib);
  client.extraNonceAndSessionId = '0102030405060708';
  client.clientAuthorization = { address, worker: 'worker' };
  client.clientSubscription = { userAgent: 'gc-comparison' };
  client.statistics = new lib.Statistics(statistics);
  client.stratumInitialized = true; client.usedSuggestedDifficulty = true;
  client.sessionDifficulty = 1e-100; client.sessionStart = new Date();
  client.entity = { address, clientName: 'worker', sessionId: client.extraNonceAndSessionId,
    userAgent: 'gc-comparison', updatedAt: new Date(), bestDifficulty: Number.MAX_VALUE };
  const miningJob = makeJob(lib, template, 'a', client.connectionId);
  jobs.addJob(miningJob);
  return { client, socket, jobs, persistence, candidates, miningJob };
}

function submission(lib, template, nonce, jobId = 'a') {
  return Object.assign(new lib.Submit(), { id: 1, userId: 'worker', jobId,
    extraNonce2: '11223344', ntime: template.block.timestamp.toString(16),
    nonce: (nonce >>> 0).toString(16).padStart(8, '0'), versionMask: '00000000' });
}

function memory() {
  const { rss, heapUsed, external, arrayBuffers } = process.memoryUsage();
  return { rss, heapUsed, external, arrayBuffers };
}

async function collect() {
  await immediate(); global.gc(); await immediate(); await immediate();
}

async function measured(operation) {
  await collect();
  const events = [];
  const observer = new PerformanceObserver(list => {
    for (const entry of list.getEntries()) events.push({ start: entry.startTime, duration: entry.duration, kind: entry.detail.kind });
  });
  observer.observe({ entryTypes: ['gc'] });
  const before = memory(); const maximum = { ...before };
  const sample = () => {
    const current = memory();
    for (const key of Object.keys(current)) maximum[key] = Math.max(maximum[key], current[key]);
  };
  const cpu = process.cpuUsage(); const start = performance.now();
  const result = await operation(sample);
  const end = performance.now(); const cpuUsed = process.cpuUsage(cpu); sample();
  const after = memory();
  await immediate(); await immediate(); observer.disconnect();
  const included = events.filter(event => event.start >= start && event.start <= end);
  const kinds = {};
  for (const event of included) kinds[event.kind] = (kinds[event.kind] || 0) + 1;
  await collect();
  return { elapsedMs: end - start, cpuUserMs: cpuUsed.user / 1000, cpuSystemMs: cpuUsed.system / 1000,
    gc: { count: included.length, totalEventDurationMs: included.reduce((total, event) => total + event.duration, 0),
      maxEventDurationMs: included.reduce((max, event) => Math.max(max, event.duration), 0), kinds },
    memoryBeforeBytes: before, memoryAfterBytes: after, maxObservedBytes: maximum,
    retainedMemoryAfterExplicitGcBytes: memory(), result };
}

function sharingProbe(lib, owners) {
  const template = fixture(lib);
  const branches = new Set(template.merkle_branch);
  let branchHexDecodes = 0;
  const original = Buffer.from;
  const jobs = [];
  try {
    Buffer.from = function (...args) {
      if (typeof args[0] === 'string' && args[1] === 'hex' && branches.has(args[0])) branchHexDecodes++;
      return Reflect.apply(original, Buffer, args);
    };
    for (let i = 0; i < owners; i++) jobs.push(makeJob(lib, template, i.toString(16), 'owner-' + i));
  } finally { Buffer.from = original; }
  const uniqueBranches = new Set(jobs.flatMap(job => job.branches));
  return { owners, merkleBranchCount: template.merkle_branch.length, observedBranchHexDecodeCalls: branchHexDecodes,
    uniqueBranchBufferObjects: uniqueBranches.size, allJobsUseSameBranchArray: jobs.every(job => job.branches === jobs[0].branches),
    instrumentedOutsideTimedRegion: true };
}

async function fanout(lib, opts) {
  const template = fixture(lib);
  for (let i = 0; i < 1024; i++) makeJob(lib, template, i.toString(16), 'warm-' + i).response(template);
  let retained;
  const report = await measured(async sample => {
    const checksum = createHash('sha256'); let bytes = 0;
    for (let batch = 0; batch < opts.batches; batch++) {
      retained = [];
      for (let owner = 0; owner < opts.owners; owner++) {
        const index = batch * opts.owners + owner;
        const job = makeJob(lib, template, index.toString(16), 'owner-' + owner);
        retained.push(job);
        const notify = job.response(template); checksum.update(notify); bytes += Buffer.byteLength(notify);
      }
      sample(); await immediate();
    }
    return { jobsCreated: opts.owners * opts.batches, notifyCount: opts.owners * opts.batches,
      notifyBytes: bytes, notifySha256: checksum.digest('hex'), retainedJobs: retained.length };
  });
  report.microsecondsPerJobAndNotify = report.elapsedMs * 1000 / report.result.jobsCreated;
  report.sharing = sharingProbe(lib, Math.min(opts.owners, 1024));
  retained = undefined;
  await collect(); report.memoryAfterReleaseBytes = memory();
  return report;
}

async function shares(lib, opts) {
  const template = fixture(lib);
  const warmup = setupClient(lib, template);
  for (let i = 0; i < 2000; i++) await warmup.client.handleMiningSubmission(submission(lib, template, i));
  await warmup.client.destroy();
  const context = setupClient(lib, template);
  const report = await measured(async sample => {
    let accepted = 0; let duplicates = 0;
    for (let i = 0; i < opts.shares; i++) {
      const request = submission(lib, template, i);
      if (await context.client.handleMiningSubmission(request)) accepted++;
      if (i % 16 === 0) {
        request.nonce = request.nonce.toUpperCase();
        if (!await context.client.handleMiningSubmission(request)) duplicates++;
      }
      if ((i + 1) % 1000 === 0) { sample(); await immediate(); }
    }
    assert.equal(accepted, opts.shares);
    assert.equal(duplicates, Math.ceil(opts.shares / 16));
    assert.equal(context.client.statistics.acceptedCount, opts.shares);
    assert.equal(context.client.miningSubmissionHashes.size, opts.shares);
    assert.equal(context.candidates.length, 0);
    assert(context.socket.errors.every(code => code === 22));
    return { accepted, duplicatesRejected: duplicates, validations: accepted + duplicates,
      candidateCount: context.candidates.length, retainedDedupeEntries: context.client.miningSubmissionHashes.size,
      acceptedStatisticsCount: context.client.statistics.acceptedCount, persistenceCalls: { ...context.persistence },
      dedupeKeyType: typeof context.client.miningSubmissionHashes.values().next().value };
  });
  report.microsecondsPerAcceptedShareIncludingDuplicateChecks = report.elapsedMs * 1000 / opts.shares;
  report.microsecondsPerValidation = report.elapsedMs * 1000 / report.result.validations;
  await context.client.destroy(); await collect();
  report.memoryAfterReleaseBytes = memory();
  return report;
}

function inspectPendingWrites(client, delivered, started) {
  let deliveryMode; let entries; let pendingQueueLength;
  if (Array.isArray(client.jobWriteQueue)) {
    deliveryMode = 'explicit-fifo'; entries = client.jobWriteQueue;
    pendingQueueLength = entries.length;
  } else if ('pendingJobWriteCount' in client) {
    deliveryMode = 'latest-wins-single-pending';
    pendingQueueLength = client.pendingJobWriteCount;
    assert(Number.isSafeInteger(pendingQueueLength) && pendingQueueLength >= 0 && pendingQueueLength <= 1,
      'Single pending-job count must be zero or one');
    entries = pendingQueueLength && client.pendingJobWrite ? [client.pendingJobWrite] : [];
  } else {
    deliveryMode = 'promise-chain-implicit-queue'; pendingQueueLength = null;
  }
  return { deliveryMode, pendingQueueLength,
    implicitPendingCallbacksEstimate: deliveryMode === 'promise-chain-implicit-queue'
      ? Math.max(0, delivered - started) : null,
    inspectedEntries: entries?.length ?? 0,
    entriesContainOnlyPrimitiveIdsOrKinds: entries?.length ? entries.every(item => item &&
      Object.values(item).every(value => ['string', 'number', 'boolean', 'undefined'].includes(typeof value))) : null };
}

async function blocked(lib, opts) {
  const templates = new lib.rxjs.Subject();
  const jobs = new lib.Jobs({ blockTemplate$: templates.asObservable() }, undefined, configuration());
  const base = fixture(lib);
  const context = setupClient(lib, base, jobs);
  const weak = []; let delivered = 0; let started = 0; let maxPending = null;
  let queueEntriesAlwaysPrimitive = true; let queueEntrySnapshotsInspected = 0;
  function observePending() {
    const observation = inspectPendingWrites(context.client, delivered, started);
    if (observation.pendingQueueLength !== null) maxPending = Math.max(maxPending ?? 0, observation.pendingQueueLength);
    queueEntrySnapshotsInspected += observation.inspectedEntries;
    if (observation.entriesContainOnlyPrimitiveIdsOrKinds === false) queueEntriesAlwaysPrimitive = false;
    return observation;
  }
  const { tap } = require('rxjs/operators');
  jobs.newMiningJob$ = jobs.newMiningJob$.pipe(tap(() => { delivered++; }));
  const originalSend = context.client.sendNewMiningJob.bind(context.client);
  context.client.sendNewMiningJob = async (...args) => { started++; return originalSend(...args); };
  context.socket.block = true;
  context.socket.on('close', () => { void context.client.destroy(); });
  await context.client.initStratum();
  await collect(); const before = memory();
  const creation = Date.now();
  function publish(i) {
    const next = { ...base, blockData: { ...base.blockData, id: (i + 1).toString(16), creation: creation + i },
      diagnosticPayload: Buffer.alloc(opts.payloadBytes, i & 255) };
    weak.push(new WeakRef(next)); jobs.publish(next);
    observePending();
  }
  publish(0); await immediate(); observePending();
  for (let i = 1; i < opts.publications; i++) {
    publish(i);
    if (i % opts.blockedYieldEvery === 0) { await immediate(); observePending(); }
  }
  await collect();
  const pending = observePending();
  const retained = { memoryBytes: memory(), published: opts.publications, deliveredToClient: delivered,
    sendNewMiningJobCalls: started, socketDestroyed: context.socket.destroyed,
    deliveryMode: pending.deliveryMode, pendingQueueLength: pending.pendingQueueLength,
    maxPendingQueueLengthObserved: maxPending,
    implicitPendingCallbacksEstimate: pending.implicitPendingCallbacksEstimate,
    liveTemplateWeakRefs: weak.reduce((total, ref) => total + (ref.deref() ? 1 : 0), 0),
    retainedServiceTemplates: Object.keys(jobs.blocks).length,
    pendingWriteCallbacks: context.socket.callbacks.length,
    socketWritableLength: context.socket.writableLength,
    historicalQueueEntriesContainOnlyPrimitiveIdsOrKinds: queueEntrySnapshotsInspected > 0
      ? queueEntriesAlwaysPrimitive : null,
    queueEntrySnapshotsInspected: pending.pendingQueueLength !== null ? queueEntrySnapshotsInspected : null };
  if (pending.deliveryMode === 'latest-wins-single-pending') {
    assert.equal(retained.pendingQueueLength, 1, 'Blocked writer must retain the latest pending publication');
    assert.equal(retained.maxPendingQueueLengthObserved, 1, 'Latest-wins writer exceeded its single pending slot');
    assert.equal(retained.historicalQueueEntriesContainOnlyPrimitiveIdsOrKinds, true,
      'Pending job slot must hold primitive identifiers, not templates');
  } else if (retained.historicalQueueEntriesContainOnlyPrimitiveIdsOrKinds !== null) {
    assert.equal(retained.historicalQueueEntriesContainOnlyPrimitiveIdsOrKinds, true,
      'Explicit FIFO entries must hold primitive identifiers, not templates');
  }
  context.socket.release();
  await context.client.destroy(); await context.client.jobWrites;
  await immediate();
  const releasedOwnerJobs = Object.values(jobs.jobs).filter(job => job.ownerId === context.client.connectionId).length;
  const pendingAfterDisconnect = inspectPendingWrites(context.client, delivered, started).pendingQueueLength;
  assert.equal(releasedOwnerJobs, 0, 'Disconnected owner retained jobs');
  assert.equal(context.client.miningSubmissionHashes.size, 0, 'Disconnected client retained share keys');
  assert.equal(context.socket.callbacks.length, 0, 'Disconnected client retained write callbacks');
  assert.equal(context.client.messages.length, 0, 'Disconnected client retained protocol messages');
  if (pendingAfterDisconnect !== null) assert.equal(pendingAfterDisconnect, 0, 'Disconnected client retained pending jobs');
  jobs.onModuleDestroy();
  await collect();
  return { kind: 'deterministic-controlled-blocked-write', measuredGcScenario: false,
    publicationSchedule: { firstPublicationYielded: true, yieldEverySubsequentPublications: opts.blockedYieldEvery,
      serviceMicrotaskCoalescingIncluded: true },
    payloadBytesPerPublishedTemplate: opts.payloadBytes, memoryBeforeBytes: before, whileBlocked: retained,
    afterDisconnect: { closed: context.client.closed, ownerJobs: releasedOwnerJobs,
      dedupeEntries: context.client.miningSubmissionHashes.size, queuedMessages: context.client.messages.length,
      pendingQueueLength: pendingAfterDisconnect,
      pendingWriteCallbacks: context.socket.callbacks.length, memoryBytes: memory() } };
}

async function correctness(lib) {
  const headers = []; const notifies = []; const candidates = [];
  let lifetimeChecks = 0;
  for (const count of [0, 3, 500]) {
    const template = fixture(lib, count);
    for (const [n1, n2] of [[1, 1], [4, 4], [8, 8], [1, 8], [8, 1]]) {
      for (const mask of [0, 0x1fffe000]) {
        const job = makeJob(lib, template, 'abcdef', 'owner', 1e-100, mask, n1, n2);
        notifies.push(job.response(template, false), job.response(template, true));
        let previous; let saved;
        for (let i = 0; i < 8; i++) {
          const nonce = [0, 1, 0x7fffffff, 0xffffffff, 5, 6, 7, 8][i];
          const x1 = Buffer.alloc(n1, i).toString('hex');
          const x2 = Buffer.alloc(n2, 255 - i).toString('hex').toUpperCase();
          const header = job.buildHeader(template, mask & 0x00ffe000, nonce, x1, x2, template.block.timestamp + i);
          if (previous) { assert.deepEqual(previous, saved, 'a returned header was mutated'); lifetimeChecks++; }
          previous = header; saved = Buffer.from(header); headers.push(header.toString('hex'));
          if (i === 0 && n1 === 4 && n2 === 4 && mask === 0) {
            const block = job.buildBlock(template, header, x1, x2);
            assert.deepEqual(bytes(block.toBuffer(true)), header);
            assert.deepEqual(Buffer.from(lib.bitcoin.Block.calculateMerkleRoot(block.transactions, false)),
              Buffer.from(header.subarray(36, 68)));
            candidates.push(block.toHex(false));
          }
        }
      }
    }
  }
  const template = fixture(lib, 3); const context = setupClient(lib, template);
  assert.equal(await context.client.handleMiningSubmission(submission(lib, template, 0xabcdef01)), true);
  const duplicate = submission(lib, template, 0xabcdef01); duplicate.nonce = duplicate.nonce.toUpperCase();
  assert.equal(await context.client.handleMiningSubmission(duplicate), false);
  const second = makeJob(lib, template, 'b', context.client.connectionId); context.jobs.addJob(second);
  assert.equal(await context.client.handleMiningSubmission(submission(lib, template, 0xabcdef01, 'b')), false);
  const foreign = makeJob(lib, template, 'c', 'another-owner'); context.jobs.addJob(foreign);
  assert.equal(await context.client.handleMiningSubmission(submission(lib, template, 0, 'c')), false);
  assert.deepEqual(context.socket.errors, [22, 22, 21]);
  const behavior = { acceptedStatisticsCount: context.client.statistics.acceptedCount,
    duplicateAndOwnerErrors: [...context.socket.errors], dedupeEntries: context.client.miningSubmissionHashes.size };
  await context.client.destroy();
  const candidateTemplate = fixture(lib, 3); candidateTemplate.block.bits = 0x207fffff;
  const solved = setupClient(lib, candidateTemplate); solved.miningJob.difficulty = 1e100;
  let nonce = 0;
  while (!lib.Difficulty.meetsTarget(lib.Difficulty.calculateDifficulty(solved.miningJob.buildHeader(candidateTemplate,
    0, nonce, solved.client.extraNonceAndSessionId, '11223344', candidateTemplate.block.timestamp)).hashValue, candidateTemplate.block.bits)) {
    assert(++nonce < 1024, 'candidate fixture unexpectedly failed to find a nonce');
  }
  assert.equal(await solved.client.handleMiningSubmission(submission(lib, candidateTemplate, nonce)), false);
  assert.equal(solved.candidates.length, 1);
  behavior.candidateBelowShareDifficulty = { nonce, errorCodes: [...solved.socket.errors],
    candidateBlock: solved.candidates[0].blockData, acceptedStatisticsCount: solved.client.statistics.acceptedCount };
  await solved.client.destroy();
  return { headers, notifies, candidates, lifetimeChecks, behavior };
}

function compareCorrectness(before, after) {
  for (const field of ['headers', 'notifies', 'candidates', 'lifetimeChecks', 'behavior']) {
    assert.deepEqual(after[field], before[field], `Project correctness differs: ${field}`);
  }
  return { status: 'passed', headerByteComparisons: before.headers.length,
    notifyByteComparisons: before.notifies.length, completeCandidateByteComparisons: before.candidates.length,
    returnedHeaderLifetimeChecksPerVersion: before.lifetimeChecks,
    headerSha256: sha256(JSON.stringify(before.headers)), notifySha256: sha256(JSON.stringify(before.notifies)),
    candidateSha256: sha256(JSON.stringify(before.candidates)),
    duplicateAndOwnerErrors: before.behavior.duplicateAndOwnerErrors,
    candidateBelowShareDifficultyPreserved: true };
}

function summarize(rounds) {
  const median = values => { const sorted = [...values].sort((a, b) => a - b); const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2; };
  return SCENARIOS.filter(scenario => rounds.some(row => row.scenario === scenario)).map(scenario => ({
    scenario, projects: [...new Set(rounds.filter(row => row.scenario === scenario).map(row => row.side))].map(side => {
      const selected = rounds.filter(row => row.scenario === scenario && row.side === side);
      assert(selected.length, `Missing ${side} ${scenario} measurements`);
      if (scenario === 'blocked') return { side, rounds: selected.length,
        deliveryMode: selected.map(row => row.measurement.whileBlocked.deliveryMode),
        deliveredToClient: selected.map(row => row.measurement.whileBlocked.deliveredToClient),
        liveTemplateWeakRefs: selected.map(row => row.measurement.whileBlocked.liveTemplateWeakRefs),
        maxPendingQueueLengthObserved: selected.map(row => row.measurement.whileBlocked.maxPendingQueueLengthObserved),
        inferredPendingCallbacks: selected.map(row => row.measurement.whileBlocked.implicitPendingCallbacksEstimate),
        socketDestroyed: selected.map(row => row.measurement.whileBlocked.socketDestroyed),
        releasedOwnerJobs: selected.map(row => row.measurement.afterDisconnect.ownerJobs) };
      const measurements = selected.map(row => row.measurement);
      return { side, rounds: selected.length, medianElapsedMs: median(measurements.map(row => row.elapsedMs)),
        medianMicrosecondsPerOperation: median(measurements.map(row => scenario === 'fanout'
          ? row.microsecondsPerJobAndNotify : row.microsecondsPerValidation)),
        medianGcCount: median(measurements.map(row => row.gc.count)),
        medianGcTotalEventDurationMs: median(measurements.map(row => row.gc.totalEventDurationMs)),
        maxObservedRssBytes: Math.max(...measurements.map(row => row.maxObservedBytes.rss)),
        maxObservedHeapUsedBytes: Math.max(...measurements.map(row => row.maxObservedBytes.heapUsed)),
        medianRetainedHeapUsedBytes: median(measurements.map(row => row.retainedMemoryAfterExplicitGcBytes.heapUsed)),
        result: measurements[0].result, sharing: measurements[0].sharing };
    }) }));
}

function childArguments(opts, scenario, versionRoot) {
  return ['--expose-gc', __filename, '--worker', scenario, '--version-root', versionRoot,
    '--owners', String(opts.owners), '--batches', String(opts.batches), '--shares', String(opts.shares),
    '--publications', String(opts.publications), '--payload-bytes', String(opts.payloadBytes),
    '--blocked-yield-every', String(opts.blockedYieldEvery)];
}

function runChild(opts, scenario, versionRoot) {
  return runJsonWorker(process.execPath, childArguments(opts, scenario, versionRoot), { cwd: ROOT });
}

function assertChildProvenance(child, version, inputs, harnessSha256) {
  assert.deepEqual(child.provenance, version, 'Worker loaded unexpected source/build');
  assert.deepEqual(child.runtimeInputs, inputs, 'Worker loaded unexpected dependency/shared-package inputs');
  assert.equal(child.harnessSha256, harnessSha256, 'Worker loaded unexpected benchmark harness');
}

async function main(argv = process.argv.slice(2)) {
  const opts = options(argv);
  assert.equal(Number(process.versions.node.split('.')[0]), 26, 'Use the project-supported Node.js 26 runtime');
  if (opts.worker) {
    assert.equal(typeof global.gc, 'function', 'Worker requires --expose-gc');
    assert(opts.versionRoot, 'Worker requires --version-root');
    const initialIdentity = identity(opts.versionRoot);
    const initialInputs = runtimeInputs();
    const harnessSha256 = sha256(fs.readFileSync(__filename));
    const lib = loadVersion(opts.versionRoot);
    const routines = { correctness, fanout, shares, blocked };
    const measurement = await routines[opts.worker](lib, opts);
    assert.deepEqual(identity(opts.versionRoot), initialIdentity, 'Source/build changed while worker ran');
    assert.deepEqual(runtimeInputs(), initialInputs, 'Dependency/shared-package inputs changed while worker ran');
    assert.equal(sha256(fs.readFileSync(__filename)), harnessSha256, 'Benchmark harness changed while worker ran');
    writeWorkerResult({ provenance: initialIdentity, runtimeInputs: initialInputs, harnessSha256, measurement });
    return;
  }
  const startedAt = new Date().toISOString();
  const projects = { ...(opts.referenceRoot ? { reference: opts.referenceRoot } : {}), project: opts.projectRoot };
  const provenance = { projects: Object.fromEntries(Object.entries(projects).map(([name, directory]) => [name, identity(directory)])),
    dependencyLockSha256: sha256(fs.readFileSync(path.join(ROOT, 'package-lock.json'))),
    runtimeInputs: runtimeInputs(), harnessSha256: sha256(fs.readFileSync(__filename)) };
  const sourceBuildVerification = { projects: Object.fromEntries(Object.entries(projects).map(([name, directory]) =>
    [name, verifyCompiledSource(directory)])), shared: verifyCompiledSource(path.join(ROOT, 'packages', 'shared'), 'tsconfig.json') };
  const checks = {};
  for (const [name, directory] of Object.entries(projects)) {
    const child = runChild(opts, 'correctness', directory);
    assertChildProvenance(child, provenance.projects[name], provenance.runtimeInputs, provenance.harnessSha256);
    checks[name] = child.measurement;
  }
  const validation = compareCorrectness(checks.reference || checks.project, checks.project);
  const rounds = [];
  const scenarios = opts.verifyOnly || opts.scenario === 'correctness' ? [] : opts.scenario === 'all' ? SCENARIOS : [opts.scenario];
  for (let round = 0; round < opts.rounds; round++) {
    for (const scenario of scenarios) {
      const names = Object.keys(projects); if (round % 2) names.reverse();
      const measurements = [];
      for (const side of names) {
        const child = runChild(opts, scenario, projects[side]);
        assertChildProvenance(child, provenance.projects[side], provenance.runtimeInputs, provenance.harnessSha256);
        rounds.push({ round: round + 1, scenario, side, measurement: child.measurement });
        measurements.push(child.measurement);
      }
      if (measurements.length === 2 && scenario === 'fanout') assert.equal(measurements[0].result.notifySha256, measurements[1].result.notifySha256);
      if (measurements.length === 2 && scenario === 'shares') {
        for (const field of ['accepted', 'duplicatesRejected', 'candidateCount', 'acceptedStatisticsCount'])
          assert.equal(measurements[0].result[field], measurements[1].result[field], `Share behavior differs: ${field}`);
      }
      process.stderr.write(`Round ${round + 1}/${opts.rounds}: ${scenario} completed\n`);
    }
  }
  for (const [name, directory] of Object.entries(projects))
    assert.deepEqual(identity(directory), provenance.projects[name], 'Project changed during measurement: ' + name);
  assert.deepEqual(runtimeInputs(), provenance.runtimeInputs, 'Dependency/shared-package inputs changed during measurement');
  assert.equal(sha256(fs.readFileSync(__filename)), provenance.harnessSha256, 'Benchmark harness changed during measurement');
  const report = { schemaVersion: 3, kind: 'compiled-project-gc-benchmark', startedAt,
    completedAt: new Date().toISOString(), environment: { node: process.version, platform: process.platform,
      arch: process.arch, cpu: os.cpus()[0]?.model, logicalCpus: os.cpus().length }, provenance, sourceBuildVerification,
    settings: { rounds: opts.rounds, scenario: opts.scenario, owners: opts.owners, batches: opts.batches,
      shares: opts.shares, duplicateEvery: 16, publications: opts.publications, payloadBytes: opts.payloadBytes,
      blockedYieldEvery: opts.blockedYieldEvery },
    correctness: validation, summary: summarize(rounds), rounds, limitations: [
      'Measurements use compiled project files; a reference project is optional and must be supplied explicitly.',
      'Each scenario runs in a fresh child process, and emitted JavaScript is checked against source before measurement.',
      'All projects use the installed dependency tree and shared package; their input hashes are checked per worker.',
      'Synthetic transaction fixtures do not establish consensus acceptance or production throughput.',
      'Fanout and share workloads use controlled persistence and sockets; actual SQL, RPC and network latency are excluded.',
      'Memory snapshots, sampled maxima and GC events are diagnostics, not exact allocation or peak-resource guarantees.',
      'Blocked writes use a controlled socket; pending slots and inferred callbacks are reported separately.',
      'Local short measurements do not establish long-term memory stability or deployment capacity.',
    ] };
  const destination = path.resolve(opts.output); fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.writeFileSync(destination, JSON.stringify(report, null, 2) + '\n');
  process.stdout.write(JSON.stringify({ output: destination, correctness: validation, summary: report.summary }, null, 2) + '\n');
}

module.exports = { options, treeIdentity, identity, runtimeInputs, verifyCompiledSource, inspectPendingWrites,
  assertChildProvenance, compareCorrectness, summarize, fixture, main };
if (require.main === module) main().catch(error => { process.stderr.write(error.stack + '\n'); process.exitCode = 1; });
