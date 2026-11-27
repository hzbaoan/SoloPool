const { bytes, satoshis } = require('./bitcoin-data.cjs');
'use strict';

// Measure header construction and candidate assembly from the compiled project.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const bitcoin = require('bitcoinjs-lib');
const root = path.resolve(__dirname, '..');

function options(argv) {
  const result = { iterations: 2000, rounds: 5, output: path.join(root, 'artifacts/benchmark-headers.json'), verifyOnly: false };
  const fields = { '--iterations': 'iterations', '--rounds': 'rounds', '--output': 'output' };
  for (let index = 0; index < argv.length; index++) {
    if (argv[index] === '--verify-only') { result.verifyOnly = true; continue; }
    const field = fields[argv[index]];
    assert(field && argv[index + 1] && !argv[index + 1].startsWith('--'), 'Unknown or incomplete option: ' + argv[index]);
    result[field] = argv[++index];
  }
  result.iterations = Number(result.iterations); result.rounds = Number(result.rounds);
  assert(Number.isSafeInteger(result.iterations) && result.iterations > 0 && result.iterations <= 1000000);
  assert(Number.isSafeInteger(result.rounds) && result.rounds > 0 && result.rounds <= 100);
  return result;
}

function fixture(count) {
  const placeholder = new bitcoin.Transaction();
  placeholder.version = 2;
  placeholder.addInput(Buffer.alloc(32), 0xffffffff, 0xffffffff);
  placeholder.ins[0].witness = [Buffer.alloc(32)];
  const transactions = [placeholder];
  for (let i = 0; i < count; i++) {
    const tx = new bitcoin.Transaction();
    tx.version = 2;
    const previous = Buffer.alloc(32, 2);
    previous.writeUInt32LE(i, 0);
    tx.addInput(previous, 0, 0xfffffffe);
    tx.ins[0].witness = [Buffer.alloc(72, 3), Buffer.alloc(33, 4)];
    tx.addOutput(Buffer.from('0014' + '11'.repeat(20), 'hex'), BigInt(10000));
    transactions.push(tx);
  }
  const block = new bitcoin.Block();
  block.version = 0x20000000;
  block.prevHash = Buffer.alloc(32, 5);
  block.bits = 0x207fffff;
  block.timestamp = 1700000000;
  block.transactions = transactions;
  block.witnessCommit = bitcoin.Block.calculateMerkleRoot(transactions, true);
  let level = transactions.map(tx => tx.getHash(false));
  const branches = [];
  while (level.length > 1) {
    branches.push(bytes(level[1]).toString('hex'));
    const next = [];
    for (let i = 0; i < level.length; i += 2) {
      next.push(bitcoin.crypto.hash256(Buffer.concat([level[i], level[i + 1] || level[i]])));
    }
    level = next;
  }
  block.merkleRoot = level[0];
  return { block, merkle_branch: branches, blockData: {
    id: '1', creation: Date.now(), height: 840000, coinbasevalue: 312500000,
    clearJobs: false, networkDifficulty: 1,
    nonCoinbaseWeight: block.weight() - placeholder.weight(),
  } };
}


function memory() {
  const { rss, heapUsed, external, arrayBuffers } = process.memoryUsage();
  return { rss, heapUsed, external, arrayBuffers };
}
function median(values) {
  const sorted = [...values].sort((a, b) => a - b), middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}
function main(argv = process.argv.slice(2)) {
  const opts = options(argv);
  assert.equal(process.versions.node.split('.')[0], '26', 'Use the project Node.js 26 runtime');
  const compiled = path.join(root, 'dist/models/MiningJob.js');
  assert(fs.existsSync(compiled), 'Run npm run build:server before benchmarking');
  const { MiningJob } = require(compiled);
  const sourceSha256 = createHash('sha256').update(fs.readFileSync(path.join(root, 'src/models/MiningJob.ts'))).digest('hex');
  const compiledSha256 = createHash('sha256').update(fs.readFileSync(compiled)).digest('hex');
  let checksum = 0;
  function measure(run) {
    global.gc?.(); const before = memory(), cpu = process.cpuUsage(), started = process.hrtime.bigint();
    for (let nonce = 0; nonce < opts.iterations; nonce++) checksum ^= run(nonce)[36];
    const elapsed = Number(process.hrtime.bigint() - started), used = process.cpuUsage(cpu);
    return { elapsedMs: elapsed / 1e6, microsecondsPerOperation: elapsed / opts.iterations / 1000,
      cpuUserMs: used.user / 1000, cpuSystemMs: used.system / 1000, memoryBeforeBytes: before, memoryAfterBytes: memory() };
  }
  const results = [];
  for (const transactionCount of [0, 500, 2000]) {
    const template = fixture(transactionCount), network = bitcoin.networks.testnet;
    const config = { get: key => key === 'POOL_IDENTIFIER' ? 'Header-Benchmark' : undefined };
    const address = bitcoin.payments.p2wpkh({ hash: Buffer.alloc(20, 1), network }).address;
    const job = new MiningJob(config, network, 'benchmark', address, template, 'benchmark-owner', 1, 0, 8, 4);
    const extraNonce1 = '0123456789abcdef', extraNonce2 = '89abcdef', timestamp = template.block.timestamp;
    const runHeader = nonce => job.buildHeader(template, 0, nonce, extraNonce1, extraNonce2, timestamp);
    const runCandidate = nonce => job.buildBlock(template, runHeader(nonce), extraNonce1, extraNonce2).toBuffer(true);
    for (const nonce of [...Array.from({ length: 64 }, (_, index) => index), 0x7fffffff, 0xffffffff]) {
      const header = runHeader(nonce), candidate = job.buildBlock(template, header, extraNonce1, extraNonce2);
      assert.equal(header.length, 80); assert.deepEqual(bytes(candidate.toBuffer(true)), header);
      assert(candidate.checkTxRoots(), 'Candidate Merkle or witness roots differ from its transactions');
    }
    const measurements = { header: [], candidate: [] };
    if (!opts.verifyOnly) {
      for (let nonce = 0; nonce < 200; nonce++) { runHeader(nonce); runCandidate(nonce); }
      for (let round = 0; round < opts.rounds; round++) {
        const order = round % 2 ? ['candidate', 'header'] : ['header', 'candidate'];
        for (const operation of order) measurements[operation].push(measure(operation === 'header' ? runHeader : runCandidate));
      }
    }
    results.push({ transactionCount, merkleBranchCount: template.merkle_branch.length, correctnessChecks: 66,
      iterationsPerRound: opts.iterations, measurements,
      medianMicroseconds: Object.fromEntries(Object.entries(measurements).map(([name, rows]) =>
        [name, rows.length ? median(rows.map(row => row.microsecondsPerOperation)) : null])) });
  }
  assert.equal(createHash('sha256').update(fs.readFileSync(compiled)).digest('hex'), compiledSha256);
  assert.equal(createHash('sha256').update(fs.readFileSync(path.join(root, 'src/models/MiningJob.ts'))).digest('hex'), sourceSha256);
  const report = { generatedAt: new Date().toISOString(), kind: 'project-header-and-candidate-benchmark',
    sourceSha256, compiledSha256, verifyOnly: opts.verifyOnly, rounds: opts.rounds,
    environment: { node: process.version, platform: process.platform, arch: process.arch,
      cpu: os.cpus()[0]?.model, logicalCpus: os.cpus().length, explicitGc: !!global.gc },
    limitations: ['Synthetic transaction fixtures are not consensus-acceptance evidence.',
      'Measures header construction and candidate assembly, excluding share hashing, RPC, SQL and actual sockets.',
      'Memory snapshots and local timings do not establish production throughput or exact allocation rates.'],
    results, checksum };
  const destination = path.resolve(opts.output); fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.writeFileSync(destination, JSON.stringify(report, null, 2) + '\n');
  process.stdout.write(JSON.stringify({ output: destination, correctnessChecks: 198, results: results.map(row =>
    ({ transactionCount: row.transactionCount, medianMicroseconds: row.medianMicroseconds })) }, null, 2) + '\n');
  return report;
}
module.exports = { options, fixture, main };
if (require.main === module) { try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; } }
