const { bytes, satoshis } = require('./bitcoin-data.cjs');
// Consensus integration checks against isolated, real Bitcoin Core regtest nodes.
// Build dist/ before running. No existing node, wallet, or data directory is used.
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { randomBytes, createHash, hash: cryptoHash } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
require('reflect-metadata');
const bitcoin = require('bitcoinjs-lib');
const { findExecutable } = require('./p2p-regtest.cjs');

bitcoin.initEccLib(require('tiny-secp256k1'));

const root = path.resolve(__dirname, '..');
const bitcoinPackage = JSON.parse(fs.readFileSync(path.join(path.dirname(require.resolve('bitcoinjs-lib')), '..', '..', 'package.json'), 'utf8'));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const children = [];
const miners = [];
const services = [];
const allocatedPorts = new Set();
let directory;
let cleanupPromise;
let matrixReport;
let matrixOutput;
const EXTRANONCE_MATRIX_WIDTHS = Object.freeze([1, 4, 8]);

function regtestSubsidySatoshis(height) {
  assert(Number.isSafeInteger(height) && height >= 0, 'Invalid regtest height');
  const halvings = Math.floor(height / 150);
  return halvings >= 64 ? 0 : Number(5000000000n >> BigInt(halvings));
}

function extranonce2Pattern(bytes, versionRolling) {
  assert(Number.isInteger(bytes) && bytes >= 1 && bytes <= 8, 'Invalid extranonce2 width');
  // Distinct byte strings exercise leading zeros and high-bit/unsafe-integer
  // values. They must never be parsed through JavaScript's Number type.
  const patterns = versionRolling
    ? ['80', '80ff', '80ff01', '80ff01a5', '80ff01a55a', '80ff01a55a7f', '80ff01a55a7fe1', '80ff01a55a7fe1cd']
    : ['01', '00ff', '00ff01', '00ff01a5', '00ff01a55a', '00ff01a55a7f', '00ff01a55a7fe1', '00ff01a55a7fe1cd'];
  return patterns[bytes - 1];
}

function enumerateExtranonceCases() {
  assert.equal(arguments.length, 0, 'The extranonce matrix uses the fixed 1/4/8-byte width set');
  const cases = [];
  const heights = [...Array.from({ length: 15 }, (_, index) => 102 + index), 128, 149, 150];
  for (const extranonce1Bytes of EXTRANONCE_MATRIX_WIDTHS) {
    for (const extranonce2Bytes of EXTRANONCE_MATRIX_WIDTHS) {
      for (const versionRolling of [false, true]) {
        cases.push({ caseId: `ex1-${extranonce1Bytes}-ex2-${extranonce2Bytes}-${versionRolling ? 'bip310' : 'standard'}`,
          mode: versionRolling ? 'bip310' : 'standard', extranonce1Bytes, extranonce2Bytes,
          versionRolling, extranonce2Hex: extranonce2Pattern(extranonce2Bytes, versionRolling), height: heights[cases.length] });
      }
    }
  }
  return cases;
}

function parseOptions(args) {
  const options = { extranonceMatrix: false, output: null, help: false };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--extranonce-matrix') options.extranonceMatrix = true;
    else if (args[i] === '--extranonce-full') options.extranonceMatrix = true;
    else if (args[i] === '--output') {
      assert(args[i + 1] && !args[i + 1].startsWith('--'), '--output requires a JSON file path');
      options.output = path.resolve(root, args[++i]);
    } else if (args[i] === '--help' || args[i] === '-h') options.help = true;
    else throw new Error(`Unknown argument: ${args[i]}`);
  }
  assert(!options.output || options.extranonceMatrix, '--output requires --extranonce-matrix or --extranonce-full');
  if (options.extranonceMatrix && !options.output) options.output = path.join(root, 'artifacts', 'extranonce-matrix.json');
  return options;
}

function hashFiles(paths) {
  const files = {};
  function visit(file) {
    if (!fs.existsSync(file)) return;
    const stat = fs.statSync(file);
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(file).sort()) {
        // The independent Python oracle may create bytecode while tests run.
        // Interpreter caches are not source or release artifacts.
        if (name !== '__pycache__') visit(path.join(file, name));
      }
    } else {
      files[path.relative(root, file).split(path.sep).join('/')] = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    }
  }
  paths.forEach(file => visit(path.join(root, file)));
  const sorted = Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b, 'en')));
  return { sha256: createHash('sha256').update(JSON.stringify(sorted)).digest('hex'), fileCount: Object.keys(sorted).length, files: sorted };
}

function captureProvenance() {
  const git = args => {
    const result = spawnSync('git', args, { cwd: root, windowsHide: true, encoding: 'utf8' });
    return result.status === 0 ? result.stdout.trim() : null;
  };
  return {
    gitHead: git(['rev-parse', 'HEAD']),
    source: hashFiles(['src', 'packages/shared/src', 'ui/src', 'scripts', 'package.json', 'package-lock.json',
      'packages/shared/package.json', 'packages/shared/tsconfig.json', 'ui/package.json', 'ui/angular.json',
      'ui/tsconfig.json', 'ui/tsconfig.app.json', 'ui/tsconfig.spec.json', 'test', '.github/workflows',
      'tsconfig.base.json', 'tsconfig.json', 'tsconfig.build.json', 'tsconfig.test.json', 'biome.json', 'ui/vite.config.mjs', 'Dockerfile',
      'docker-compose.yml', 'docker-compose.umbrel.yml', '.dockerignore', '.env.example']),
    build: hashFiles(['dist', 'packages/shared/dist', 'ui/dist/solo-pool']),
  };
}

function writeMatrixReport() {
  if (!matrixReport || !matrixOutput) return;
  matrixReport.updatedAt = new Date().toISOString();
  matrixReport.summary = {
    expected: matrixReport.expectedCases, completed: matrixReport.cases.filter(item => ['passed', 'failed'].includes(item.status)).length,
    passed: matrixReport.cases.filter(item => item.status === 'passed').length,
    failed: matrixReport.cases.filter(item => item.status === 'failed').length,
    coreAccepted: matrixReport.cases.filter(item => item.checks.coreAccepted).length,
    activeChainConfirmed: matrixReport.cases.filter(item => item.checks.activeChain).length,
    finalActiveChainConfirmed: matrixReport.cases.filter(item => item.checks.finalActiveChain).length,
  };
  matrixReport.summary.remaining = matrixReport.expectedCases - matrixReport.summary.completed;
  if (matrixReport.lowHeightRegression) {
    const low = matrixReport.lowHeightRegression;
    low.passed = low.cases.filter(item => item.status === 'passed').length;
    low.failed = low.cases.filter(item => item.status === 'failed').length;
    low.completed = low.passed + low.failed;
  }
  fs.mkdirSync(path.dirname(matrixOutput), { recursive: true });
  const temporary = `${matrixOutput}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(matrixReport, null, 2) + '\n', 'utf8');
    fs.renameSync(temporary, matrixOutput);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

function markMatrixPartial(error) {
  if (!matrixReport) return;
  matrixReport.status = 'partial';
  matrixReport.passedMatrix = false;
  matrixReport.completedAt = new Date().toISOString();
  matrixReport.error = { message: error.message || String(error), stack: error.stack || null };
  const active = matrixReport.cases.find(item => item.status === 'running') ||
    matrixReport.lowHeightRegression?.cases.find(item => item.status === 'running');
  if (active) {
    active.status = 'failed';
    active.completedAt = matrixReport.completedAt;
    active.error = matrixReport.error.message;
  }
  writeMatrixReport();
}

async function freePort() {
  for (;;) {
    const server = net.createServer();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = server.address().port;
    await new Promise(resolve => server.close(resolve));
    if (allocatedPorts.has(port)) continue;
    allocatedPorts.add(port);
    return port;
  }
}

async function waitFor(label, check, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await sleep(50);
  }
  throw new Error(`Timed out: ${label}`);
}

function startProcess(label, executable, args, options = {}) {
  const child = spawn(executable, args, {
    cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], ...options,
  });
  const processInfo = { label, child, output: '', error: null };
  children.push(processInfo);
  const capture = chunk => { processInfo.output = (processInfo.output + chunk).slice(-32000); };
  child.stdout.on('data', capture);
  child.stderr.on('data', capture);
  child.on('error', error => { processInfo.error = error; });
  return processInfo;
}

function assertRunning(info) {
  if (info.error) throw new Error(`${info.label}: ${info.error.message}. Set BITCOIND_PATH to the daemon executable if necessary.`);
  if (info.child.exitCode !== null || info.child.signalCode !== null) {
    throw new Error(`${info.label} exited before the check completed.\n${info.output}`);
  }
}

function makeRpc(port, user, password) {
  let sequence = 0;
  return (method, params = [], wallet = '') => new Promise((resolve, reject) => {
    const id = ++sequence;
    const payload = JSON.stringify({ jsonrpc: '1.0', id, method, params });
    const request = http.request({
      hostname: '127.0.0.1', port, path: wallet ? `/wallet/${encodeURIComponent(wallet)}` : '/',
      method: 'POST', auth: `${user}:${password}`,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (body.error) {
            const error = new Error(`${method}: ${body.error.message}`);
            error.code = body.error.code;
            reject(error);
          } else {
            assert.equal(body.id, id, 'RPC response ID');
            resolve(body.result);
          }
        } catch (error) { reject(error); }
      });
    });
    request.on('error', reject);
    request.setTimeout(10000, () => request.destroy(new Error(`${method}: RPC timeout`)));
    request.end(payload);
  });
}

async function startCore(name, walletEnabled) {
  const installed = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Bitcoin', 'daemon', 'bitcoind.exe');
  const executable = findExecutable(process.env.BITCOIND_PATH ||
    (process.platform === 'win32' && fs.existsSync(installed) ? installed : 'bitcoind'));
  assert(executable, 'Bitcoin Core executable not found; set BITCOIND_PATH');
  const datadir = path.join(directory, name);
  fs.mkdirSync(datadir);
  const rpcPort = await freePort();
  const p2pPort = await freePort();
  const hashblockUrl = `tcp://127.0.0.1:${await freePort()}`;
  const user = 'regtest';
  const password = randomBytes(24).toString('hex');
  const info = startProcess(`Bitcoin Core ${name}`, executable, [
    '-regtest', '-server=1', `-datadir=${datadir}`, '-listen=0', '-connect=0',
    '-dnsseed=0', '-discover=0', '-dbcache=32', '-par=1', '-printtoconsole=1',
    '-rpcbind=127.0.0.1', '-rpcallowip=127.0.0.1', `-rpcport=${rpcPort}`, `-port=${p2pPort}`,
    `-rpcuser=${user}`, `-rpcpassword=${password}`, '-fallbackfee=0.00001',
    `-zmqpubhashblock=${hashblockUrl}`,
    ...(walletEnabled ? [] : ['-disablewallet=1']),
  ]);
  const rpc = makeRpc(rpcPort, user, password);
  info.rpc = rpc;
  await waitFor(`${name} RPC startup`, async () => {
    assertRunning(info);
    try { return await rpc('getblockchaininfo'); } catch { return false; }
  });
  return { info, rpc, rpcPort, user, password, hashblockUrl, executable };
}

// Forward the pool's unmodified HTTP requests to the real daemon and retain
// submitblock receipts by header hash. No RPC responses are synthesized.
async function observePoolRpc(core) {
  core.submissions = [];
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on('error', error => response.destroy(error));
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      const payload = Buffer.concat(chunks);
      let submission;
      try {
        const body = JSON.parse(payload.toString('utf8'));
        if (body.method === 'submitblock') {
          const header = Buffer.from(body.params[0].slice(0, 160), 'hex');
          submission = { blockHash: Buffer.from(bitcoin.crypto.hash256(header)).reverse().toString('hex'),
            requestedAt: new Date().toISOString(), completed: false };
          core.submissions.push(submission);
        }
      } catch (error) { response.destroy(error); return; }
      const coreRequest = http.request({ hostname: '127.0.0.1', port: core.rpcPort,
        path: request.url, method: request.method, headers: request.headers }, received => {
        const receivedChunks = [];
        received.on('error', error => response.destroy(error));
        received.on('data', chunk => receivedChunks.push(chunk));
        received.on('end', () => {
          const bytes = Buffer.concat(receivedChunks);
          if (submission) {
            submission.receivedAt = new Date().toISOString();
            submission.httpStatus = received.statusCode;
            try {
              const body = JSON.parse(bytes.toString('utf8'));
              submission.result = body.result;
              submission.error = body.error;
            } catch (error) { submission.transportError = error.message; }
            submission.completed = true;
          }
          response.writeHead(received.statusCode, received.headers);
          response.end(bytes);
        });
      });
      coreRequest.on('error', error => {
        if (submission) Object.assign(submission, { completed: true, transportError: error.message });
        response.destroy(error);
      });
      response.on('close', () => { if (!response.writableEnded) coreRequest.destroy(); });
      coreRequest.end(payload);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  core.poolRpcPort = server.address().port;
  services.push({ onModuleDestroy: () => new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  }) });
}

function rpcConfig(core, databasePath) {
  return {
    NETWORK: 'regtest',
    BITCOIN_RPC_URL: 'http://127.0.0.1', BITCOIN_RPC_PORT: String(core.rpcPort),
    BITCOIN_RPC_USER: core.user, BITCOIN_RPC_PASSWORD: core.password,
    BITCOIN_RPC_COOKIEFILE: '', BITCOIN_RPC_TIMEOUT: '5000', BITCOIN_LONGPOLL_TIMEOUT_MS: '10000',
    BITCOIN_ZMQ_HOST: '', BITCOIN_ZMQ_HASHBLOCK_URL: '', DATABASE_PATH: databasePath,
  };
}

async function startPool(core, { name = 'pool', extranonce1Bytes = 8, extranonce2Bytes = 4, hashblockEvents = false } = {}) {
  if (!core.poolRpcPort) await observePoolRpc(core);
  const poolDirectory = path.join(directory, name);
  const apiPort = await freePort();
  const stratumPort = await freePort();
  const dotenvPath = path.join(directory, 'empty.env');
  fs.writeFileSync(dotenvPath, '');
  const info = startProcess(`Solo pool ${name}`, process.execPath, [path.join(root, 'dist', 'main.js')], {
    env: {
      ...process.env, ...rpcConfig(core, path.join(poolDirectory, 'pool.sqlite')),
      BITCOIN_RPC_PORT: String(core.poolRpcPort),
      BITCOIN_ZMQ_HASHBLOCK_URL: hashblockEvents ? core.hashblockUrl : '',
      DOTENV_CONFIG_PATH: dotenvPath, API_HOST: '127.0.0.1', API_PORT: String(apiPort),
      STRATUM_HOST: '127.0.0.1', STRATUM_PORT: String(stratumPort),
      NETWORK: 'regtest', BITCOIN_P2P_FAST_PEER: '', BITCOIN_P2P_FAST_PEERS: '',
      P2P_FAST_PEER_UUID: '', p2p_fast_peer_uuid: '', P2P_FAST_DATA_DIR: poolDirectory,
      BLOCK_SUBMIT_DATA_DIR: poolDirectory, BLOCK_SUBMIT_RETRY_DELAY_MS: '1000',
      BLOCK_SUBMIT_SHUTDOWN_TIMEOUT_MS: '5000', STRATUM_MAX_CONNECTIONS: '16',
      DIFFICULTY_DEFAULT: '0.00001', DIFFICULTY_MIN: '0.00001', DIFFICULTY_MAX: '1',
      DIFFICULTY_TARGET_SHARES_PER_MINUTE: '6', DIFFICULTY_RETARGET_INTERVAL_SECONDS: '30',
      DIFFICULTY_RETARGET_SHARE_BURST: '8', DIFFICULTY_VARIANCE_PERCENT: '30',
      DIFFICULTY_RETARGET_SMOOTHING: '0.25', DIFFICULTY_MAX_STEP_UP: '2',
      DIFFICULTY_MAX_STEP_UP_BURST: '32', DIFFICULTY_MAX_STEP_DOWN: '0.5',
      EXTRANONCE1_BYTES: String(extranonce1Bytes), EXTRANONCE2_BYTES: String(extranonce2Bytes), POOL_IDENTIFIER: 'Solo-Core-Regtest',
    },
  });
  await waitFor('pool HTTP startup', async () => {
    assertRunning(info);
    try { return (await fetch(`http://127.0.0.1:${apiPort}/api/info`)).ok; } catch { return false; }
  });
  return { info, apiPort, stratumPort, extranonce1Bytes, extranonce2Bytes, directory: poolDirectory };
}

async function connectMiner(port) {
  const socket = net.connect(port, '127.0.0.1');
  miners.push(socket);
  const messages = [];
  let buffer = '';
  let parseError;
  socket.on('error', () => {});
  socket.on('data', chunk => {
    buffer += chunk.toString('utf8');
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (line) {
        try { messages.push(JSON.parse(line)); } catch (error) { parseError = error; }
      }
    }
  });
  await once(socket, 'connect');
  return {
    socket,
    send: message => socket.write(JSON.stringify(message) + '\n'),
    wait: predicate => waitFor('Stratum response', () => {
      if (parseError) throw parseError;
      const index = messages.findIndex(predicate);
      if (index >= 0) return messages.splice(index, 1)[0];
      assert(!socket.destroyed, 'Stratum connection closed before its response');
      return false;
    }, 15000),
  };
}

async function mineStratumBlock(core, pool, {
  address, height, feeSatoshis = 0, witnessTxid, versionRolling = false,
  extranonce1Bytes = pool.extranonce1Bytes, extranonce2Bytes = pool.extranonce2Bytes,
  extranonce2Hex = '00'.repeat(extranonce2Bytes),
}, evidence = {}) {
  const checks = evidence.checks ||= {};
  const subsidySatoshis = regtestSubsidySatoshis(height);
  Object.assign(evidence, { height, subsidySatoshis, feeSatoshis, witnessTxid: witnessTxid || null,
    payoutAddress: address, extranonce1Bytes, extranonce2Bytes, extranonce2Hex,
    mode: versionRolling ? 'bip310' : 'standard' });
  assert.equal(await core.rpc('getblockcount'), height - 1, 'Unexpected initial chain height');
  assert(new RegExp(`^[0-9a-f]{${extranonce2Bytes * 2}}$`, 'i').test(extranonce2Hex), 'Invalid test extranonce2 pattern');
  const miner = await connectMiner(pool.stratumPort);
  try {
    const worker = `${address}.regtest`;
    const handshake = [
      ...(versionRolling ? [{ id: 1, method: 'mining.configure', params: [
        ['version-rolling'], { 'version-rolling.mask': '1fffe000' },
      ] }] : []),
      { id: 2, method: 'mining.subscribe', params: ['solo-real-core-regtest/1'] },
      { id: 3, method: 'mining.suggest_difficulty', params: [0.00001] },
      { id: 4, method: 'mining.authorize', params: [worker, 'x'] },
    ].map(JSON.stringify).join('\n') + '\n';
    // Blank-only and partial first reads must not strand the request-drain promise.
    miner.socket.write('\n\n');
    await sleep(30);
    miner.socket.write(handshake.slice(0, 13));
    await sleep(30);
    miner.socket.write(handshake.slice(13));
    if (versionRolling) {
      const configured = await miner.wait(message => message.id === 1);
      assert.equal(configured.result['version-rolling'], true);
      assert.equal(configured.result['version-rolling.mask'], '1fffe000');
      checks.bip310Negotiated = true;
    }
    const subscription = await miner.wait(message => message.id === 2);
    assert.equal((await miner.wait(message => message.id === 4)).result, true);
    const assignedDifficulty = (await miner.wait(message => message.method === 'mining.set_difficulty')).params[0];
    assert.equal(assignedDifficulty, 0.00001);
    assert.equal(subscription.result[2], extranonce2Bytes, 'Advertised extranonce2 size');
    const extraNonce1 = subscription.result[1];
    assert(typeof extraNonce1 === 'string' && new RegExp(`^[0-9a-f]{${extranonce1Bytes * 2}}$`, 'i').test(extraNonce1), 'Advertised extranonce1 width');
    const extraNonce2 = extranonce2Hex.toLowerCase();
    Object.assign(evidence, { extranonce1Hex: extraNonce1, extranonce2Hex: extraNonce2,
      advertisedExtranonce2Bytes: subscription.result[2], assignedDifficulty,
      extranonce2AboveSafeInteger: BigInt('0x' + extraNonce2) > BigInt(Number.MAX_SAFE_INTEGER) });
    checks.subscribeExtranonce1Width = true;
    checks.subscribeExtranonce2Size = true;
    checks.fragmentedAndBlankHandshake = true;
    const parentHash = await core.rpc('getblockhash', [height - 1]);
    const expectedReward = subsidySatoshis + feeSatoshis;
    const notification = await miner.wait(message => {
      if (message.method !== 'mining.notify') return false;
      const p = message.params;
      const parent = Buffer.from(p[1], 'hex').swap32().reverse().toString('hex');
      const cb = bitcoin.Transaction.fromHex(p[2] + extraNonce1 + extraNonce2 + p[3]);
      return parent === parentHash && cb.outs[0].value === BigInt(expectedReward);
    });
    const job = notification.params;
    const coinbase = Buffer.from(job[2] + extraNonce1 + extraNonce2 + job[3], 'hex');
    const advertisedCoinbase = bitcoin.Transaction.fromBuffer(coinbase);
    let merkle = bitcoin.crypto.hash256(coinbase);
    for (const branch of job[4]) merkle = bitcoin.crypto.hash256(Buffer.concat([merkle, Buffer.from(branch, 'hex')]));
    const header = Buffer.alloc(80);
    const versionBits = versionRolling ? 0x00002000 : 0;
    const version = versionRolling ? ((parseInt(job[5], 16) & ~0x1fffe000) | versionBits) >>> 0 : parseInt(job[5], 16);
    header.writeUInt32LE(version, 0);
    Buffer.from(job[1], 'hex').swap32().copy(header, 4);
    header.set(merkle, 36);
    header.writeUInt32LE(parseInt(job[7], 16), 68);
    header.writeUInt32LE(parseInt(job[6], 16), 72);
    const networkTarget = bitcoin.Block.calculateTarget(parseInt(job[6], 16));
    const shareTarget = Buffer.from(((0xffffn << 208n) * 100000n).toString(16).padStart(64, '0'), 'hex');
    const target = Buffer.compare(networkTarget, shareTarget) < 0 ? networkTarget : shareTarget;
    let nonce = 0;
    for (; nonce < 10000000; nonce++) {
      header.writeUInt32LE(nonce, 76);
      if (Buffer.compare(cryptoHash('sha256', cryptoHash('sha256', header, 'buffer'), 'buffer').reverse(), target) <= 0) break;
    }
    assert(nonce < 10000000, 'Failed to find a candidate satisfying the assigned share target');
    const params = [worker, job[0], extraNonce2, job[7], nonce.toString(16).padStart(8, '0'),
      ...(versionRolling ? ['00002000'] : [])];
    assert.equal(params.length, versionRolling ? 6 : 5, 'Stratum submit parameter count');
    Object.assign(evidence, { parentHash, jobId: job[0], ntimeHex: job[7], nonce,
      nonceHex: nonce.toString(16).padStart(8, '0'), submitParameterCount: params.length,
      templateVersionHex: job[5], versionRollingMaskHex: versionRolling ? '1fffe000' : '00000000',
      submittedVersionBitsHex: versionRolling ? '00002000' : null,
      headerHex: header.toString('hex'), targetHex: target.toString('hex') });
    miner.send({ id: 5, method: 'mining.submit', params });
    const response = await miner.wait(message => message.id === 5);
    evidence.stratumSubmit = { result: response.result, error: response.error ?? null };
    assert.equal(response.result, true, JSON.stringify(response));
    const hash = Buffer.from(bitcoin.crypto.hash256(header)).reverse().toString('hex');
    evidence.blockHash = hash;
    const receipt = await waitFor('real Core submitblock receipt', () =>
      core.submissions.find(item => item.blockHash === hash && item.completed));
    evidence.coreSubmission = { ...receipt };
    writeMatrixReport();
    assert.equal(receipt.httpStatus, 200, 'Core submitblock HTTP status');
    assert.equal(receipt.transportError, undefined, 'Core submitblock transport');
    assert.equal(receipt.error, null, 'Core submitblock RPC error');
    assert.equal(receipt.result, null, `Core rejected candidate: ${JSON.stringify(receipt)}`);
    checks.coreAccepted = true;
    await waitFor(`Core active chain at height ${height}`, async () => (await core.rpc('getblockcount')) >= height);
    const activeChainHash = await core.rpc('getblockhash', [height]);
    assert.equal(activeChainHash, hash, 'Core accepted a different active-chain block');
    const decoded = await core.rpc('getblock', [hash, 2]);
    const block = bitcoin.Block.fromHex(await core.rpc('getblock', [hash, 0]));
    assert.equal(decoded.height, height, 'Accepted block height');
    assert.equal(decoded.previousblockhash, parentHash, 'Accepted block parent');
    assert(decoded.confirmations >= 1, 'Block is not on the active chain');
    assert.equal(decoded.version, version);
    assert(bytes(block.toBuffer(true)).equals(header), 'Core header differs from the advertised miner work');
    assert(block.checkProofOfWork(), 'Compact-target PoW');
    assert(Buffer.compare(Buffer.from(bitcoin.crypto.hash256(header)).reverse(), shareTarget) <= 0, 'Assigned share target');
    assert(block.checkTxRoots(), 'Merkle/witness commitment');
    assert(bytes(block.transactions[0].outs[0].script).equals(bitcoin.address.toOutputScript(address, bitcoin.networks.regtest)));
    assert.equal(block.transactions[0].outs[0].value, BigInt(expectedReward), 'Full subsidy plus transaction fees');
    assert.deepEqual(block.transactions[0].ins[0].witness.map(bytes), [Buffer.alloc(32)], 'Coinbase witness reserved value');
    const scriptSig = bytes(block.transactions[0].ins[0].script);
    const nonceBytes = Buffer.from(extraNonce1 + extraNonce2, 'hex');
    assert(scriptSig.subarray(-nonceBytes.length).equals(nonceBytes), 'Coinbase must preserve every extranonce byte');
    assert(bytes(block.transactions[0].getHash(false)).equals(bytes(advertisedCoinbase.getHash(false))), 'Advertised coinbase txid');
    const heightPrefix = bytes(bitcoin.script.compile([bitcoin.script.number.encode(height)]));
    assert(scriptSig.subarray(0, heightPrefix.length).equals(heightPrefix), 'Minimal BIP34 height prefix');
    Object.assign(evidence, { activeChainHash, acceptedHeight: decoded.height, acceptedVersionHex: decoded.versionHex,
      confirmations: decoded.confirmations, payoutType: decoded.tx[0].vout[0].scriptPubKey.type,
      coinbaseValueSatoshis: satoshis(block.transactions[0].outs[0].value),
      coinbaseScriptSigHex: scriptSig.toString('hex'), coinbaseNoncesHex: nonceBytes.toString('hex'),
      coinbaseHeightPrefixHex: heightPrefix.toString('hex') });
    Object.assign(checks, { activeChain: true, headerMatches: true, versionMatches: true,
      networkPow: true, assignedShareTarget: true, merkleAndWitness: true, payoutScript: true,
      fullSubsidyAndFees: true, coinbaseWitnessReservedValue: true,
      completeExtranonceBytes: true, advertisedCoinbaseMatches: true, minimalBip34Height: true,
      submitParameterCount: true });
    if (witnessTxid) {
      const witnessTx = decoded.tx.find(tx => tx.txid === witnessTxid);
      assert(witnessTx, 'Expected witness transaction is missing');
      assert(witnessTx.vin.some(input => input.txinwitness?.length), 'Transaction has no witness data');
      assert.equal(block.transactions.length, 2, 'Only the expected witness transaction and coinbase should be present');
      checks.witnessTransactionIncluded = true;
    }
    await miner.wait(message => message.method === 'mining.notify' && message.params[8] === true &&
      Buffer.from(message.params[1], 'hex').swap32().reverse().toString('hex') === hash);
    miner.send({ id: 6, method: 'mining.submit', params });
    const duplicate = await miner.wait(message => message.id === 6);
    evidence.duplicateSubmit = { result: duplicate.result, error: duplicate.error };
    assert.equal(duplicate.error?.[0], 22, 'Duplicate candidate must remain rejected across clean_jobs');
    checks.cleanNotifyBeforeReplay = true;
    checks.duplicateRejectedAcrossClean = true;
    const payoutLabel = evidence.payoutType === 'witness_v1_taproot' ? 'Taproot' : 'P2WPKH';
    console.log(`PASS: Core accepted height ${height}, ${payoutLabel}${versionRolling ? ' + BIP310' : ''}${witnessTxid ? ' + witness transaction + fees' : ''}, extranonce ${extranonce1Bytes}/${extranonce2Bytes}, fragmented/blank first reads, header/PoW/Merkle/witness and duplicate rejection across clean_jobs (${hash})`);
    return evidence;
  } finally { miner.socket.destroy(); }
}

async function createWitnessTransaction(core, fundingAddress, label, afterBroadcast) {
  assert.deepEqual(await core.rpc('getrawmempool'), [], 'Each fee case must start with an empty mempool');
  // Core excludes immature coinbases from listunspent. Confirmed non-coinbase
  // outputs can be recycled after one block instead of consuming only the
  // finite set of initially matured coinbases across witness fee cases.
  const source = (await core.rpc('listunspent', [1, 9999999, [fundingAddress]], 'regtest'))
    .find(output => output.spendable && output.safe);
  assert(source, `No confirmed spendable regtest funding output for ${label}`);
  const destination = fundingAddress;
  const feeSatoshis = 3300;
  const unsigned = await core.rpc('createrawtransaction', [
    [{ txid: source.txid, vout: source.vout }],
    { [destination]: (Math.round(source.amount * 1e8) - feeSatoshis) / 1e8 },
  ]);
  const signed = await core.rpc('signrawtransactionwithwallet', [unsigned], 'regtest');
  assert(signed.complete, 'Witness transaction was not signed');
  assert(bitcoin.Transaction.fromHex(signed.hex).hasWitnesses(), 'Signed transaction has no witness');
  const witnessTxid = await core.rpc('sendrawtransaction', [signed.hex]);
  assert.equal(Math.round((await core.rpc('getmempoolentry', [witnessTxid])).fees.base * 1e8), feeSatoshis);
  await afterBroadcast?.();
  const gbt = await waitFor('witness transaction in Core GBT', async () => {
    const template = await core.rpc('getblocktemplate', [{ rules: ['segwit'] }]);
    return template.transactions.some(tx => tx.txid === witnessTxid) ? template : false;
  });
  assert.equal(gbt.transactions.length, 1, 'Unexpected extra transaction in fee case');
  assert.equal(gbt.transactions[0].fee, feeSatoshis, 'Core GBT transaction fee');
  assert.equal(gbt.coinbasevalue, regtestSubsidySatoshis(gbt.height) + feeSatoshis, 'Core GBT subsidy plus fee');
  return { witnessTxid, feeSatoshis, template: { height: gbt.height,
    coinbaseValueSatoshis: gbt.coinbasevalue, transactionCount: gbt.transactions.length,
    witnessTxid, transactionFeeSatoshis: gbt.transactions[0].fee, bits: gbt.bits,
    previousBlockHash: gbt.previousblockhash,
    funding: { txid: source.txid, vout: source.vout, confirmations: source.confirmations,
      amountSatoshis: Math.round(source.amount * 1e8), returnedToFundingAddress: true } } };
}

async function runExtranonceMatrix() {
  const plan = enumerateExtranonceCases();
  const expected = matrixReport.expectedCases;
  const finalHeight = plan.at(-1).height;
  assert.equal(plan.length, expected);
  assert.equal(new Set(plan.map(item => item.caseId)).size, expected);
  const core = await startCore('matrix-core', true);
  const networkInfo = await core.rpc('getnetworkinfo');
  matrixReport.environment.core = { subversion: networkInfo.subversion, version: networkInfo.version,
    executable: core.executable, network: 'regtest',
    executableSha256: createHash('sha256').update(fs.readFileSync(core.executable)).digest('hex') };
  console.log(`Bitcoin Core: ${networkInfo.subversion}; extranonce matrix: ${expected / 2} width combinations / ${expected} cases`);
  await core.rpc('createwallet', ['regtest']);
  const p2wpkh = await core.rpc('getnewaddress', ['matrix-p2wpkh', 'bech32'], 'regtest');
  const taproot = await core.rpc('getnewaddress', ['matrix-taproot', 'bech32m'], 'regtest');
  const initialMockTime = Math.floor(Date.now() / 1000);
  await core.rpc('setmocktime', [initialMockTime]);
  matrixReport.clock = { mode: 'isolated-core-setmocktime', initialMockTime,
    advanceSecondsPerCase: 6, maximumAdvanceSeconds: expected * 6,
    purpose: 'Advance the real regtest node clock past its same-tip GBT transaction cache; RPC, transactions, PoW and consensus validation remain real.' };
  writeMatrixReport();
  const lowPool = await startPool(core, { name: 'matrix-low-height', extranonce1Bytes: 1, extranonce2Bytes: 1 });
  try {
    for (let height = 1; height <= 16; height++) {
      const versionRolling = height % 2 === 0;
      const row = { caseId: `bip34-height-${height}`, phase: 'low-height-regression',
        status: 'running', startedAt: new Date().toISOString(), checks: {},
        clock: { mockTime: initialMockTime, advanceSeconds: 0, totalAdvanceSeconds: 0 } };
      matrixReport.lowHeightRegression.cases.push(row);
      writeMatrixReport();
      await mineStratumBlock(core, lowPool, { address: p2wpkh, height, versionRolling,
        extranonce2Hex: extranonce2Pattern(1, versionRolling) }, row);
      assert.equal(row.coinbaseHeightPrefixHex, (0x50 + height).toString(16), 'Low-height BIP34 must use OP_1 through OP_16');
      row.checks.opNHeightPrefix = true;
      row.status = 'passed';
      row.completedAt = new Date().toISOString();
      row.durationMs = Date.parse(row.completedAt) - Date.parse(row.startedAt);
      writeMatrixReport();
    }
  } finally { await stopProcess(lowPool.info); }
  assert.equal(matrixReport.lowHeightRegression.passed, 16, 'Low-height guard incomplete');
  await core.rpc('generatetoaddress', [85, p2wpkh]);
  assert.equal(await core.rpc('getblockcount'), 101, 'Matrix must begin after height 101');
  for (let group = 0; group < plan.length; group += 2) {
    let pool;
    const width = plan[group];
    try {
      for (const planned of plan.slice(group, group + 2)) {
        const index = matrixReport.cases.length;
        const row = { ...planned, status: 'running', startedAt: new Date().toISOString(), checks: {} };
        matrixReport.cases.push(row);
        writeMatrixReport();
        const mockTime = initialMockTime + (index + 1) * 6;
        assert(mockTime - initialMockTime < 7200, 'Regtest mock time advance exceeds the Stratum future-time bound');
        row.clock = { mockTime, advanceSeconds: 6, totalAdvanceSeconds: (index + 1) * 6,
          localUnixTime: Math.floor(Date.now() / 1000) };
        const currentHeight = await core.rpc('getblockcount');
        const fundingBlocks = planned.height - currentHeight - 1;
        assert(fundingBlocks >= 0, 'Planned matrix height is behind the active chain');
        if (fundingBlocks > 0) {
          // Reach consensus boundaries with ordinary Core blocks; only the
          // planned Stratum submissions count as matrix cases.
          const hashes = await core.rpc('generatetoaddress', [fundingBlocks, p2wpkh]);
          assert.equal(hashes.length, fundingBlocks, 'Boundary funding block count');
          row.precedingCoreBlocks = { firstHeight: currentHeight + 1, lastHeight: planned.height - 1,
            count: fundingBlocks, blockHashes: hashes };
        }
        assert.equal(await core.rpc('getblockcount'), planned.height - 1, 'Planned matrix parent height');
        const transaction = await createWitnessTransaction(core, p2wpkh, `matrix-${planned.caseId}`, async () => {
          // A live pool can cache the new tip's empty GBT during boundary fill.
          // Advance only after the fee transaction is present in the mempool.
          await core.rpc('setmocktime', [mockTime]);
        });
        row.coreTemplate = transaction.template;
        if (!pool) {
          pool = await startPool(core, { name: `matrix-ex1-${width.extranonce1Bytes}-ex2-${width.extranonce2Bytes}`,
            extranonce1Bytes: width.extranonce1Bytes, extranonce2Bytes: width.extranonce2Bytes, hashblockEvents: true });
        }
        const height = planned.height;
        assert.equal(transaction.template.height, height, 'Planned matrix height');
        await mineStratumBlock(core, pool, { address: planned.versionRolling ? taproot : p2wpkh,
          height, ...transaction, ...planned }, row);
        if (planned.extranonce2Bytes === 8) assert(row.extranonce2AboveSafeInteger, 'Eight-byte pattern did not exceed Number.MAX_SAFE_INTEGER');
        row.checks.realWitnessFee3300 = true;
        row.status = 'passed';
        row.completedAt = new Date().toISOString();
        row.durationMs = Date.parse(row.completedAt) - Date.parse(row.startedAt);
        writeMatrixReport();
      }
    } finally {
      if (pool) await stopProcess(pool.info);
    }
  }
  assert.equal(matrixReport.cases.length, expected, 'Incomplete matrix');
  assert.equal(matrixReport.lowHeightRegression.passed, 16, 'Low-height guard must pass before matrix success');
  assert(matrixReport.cases.every((item, index) => item.status === 'passed' && item.caseId === plan[index].caseId &&
    item.height === plan[index].height), 'Missing, repeated, misplaced or failed matrix case');
  assert.equal(await core.rpc('getblockcount'), finalHeight);
  matrixReport.coverage = { widthCombinations: expected / 2, standardCases: expected / 2, bip310Cases: expected / 2,
    witnessFeeCases: expected, firstHeight: 102, lastHeight: finalHeight,
    bip34SignExtensionHeight128: matrixReport.cases.some(item => item.height === 128 && item.coinbaseHeightPrefixHex === '028000'),
    regtestHalving149To150: matrixReport.cases.some(item => item.height === 149 && item.subsidySatoshis === 5000000000) &&
      matrixReport.cases.some(item => item.height === 150 && item.subsidySatoshis === 2500000000) };
  assert(matrixReport.coverage.bip34SignExtensionHeight128, 'Height-128 ScriptNum sign-extension case missing');
  assert(matrixReport.coverage.regtestHalving149To150, 'Regtest subsidy halving case missing');
  const finalChain = await core.rpc('getblockchaininfo');
  matrixReport.finalChain = { checkedAt: new Date().toISOString(), network: finalChain.chain,
    height: finalChain.blocks, bestBlockHash: finalChain.bestblockhash, checkedBlocks: 0 };
  for (const row of [...matrixReport.lowHeightRegression.cases, ...matrixReport.cases]) {
    const activeChainHash = await core.rpc('getblockhash', [row.height]);
    const header = await core.rpc('getblockheader', [row.blockHash]);
    row.finalChainCheck = { checkedAt: new Date().toISOString(), activeChainHash,
      confirmations: header.confirmations, height: header.height,
      tipHeight: finalChain.blocks, tipHash: finalChain.bestblockhash };
    assert.equal(activeChainHash, row.blockHash, `Final active-chain hash: ${row.caseId}`);
    assert.equal(header.height, row.height, `Final height: ${row.caseId}`);
    assert.equal(header.confirmations, finalChain.blocks - row.height + 1, `Final confirmations: ${row.caseId}`);
    row.checks.finalActiveChain = true;
    matrixReport.finalChain.checkedBlocks++;
    writeMatrixReport();
  }
  console.log(`PASS: final active-chain recheck of all ${expected} matrix blocks and 16 low-height blocks at tip ${finalHeight}`);
  matrixReport.finalProvenance = captureProvenance();
  assert.equal(matrixReport.finalProvenance.source.sha256, matrixReport.provenance.source.sha256, 'Source files changed during the matrix');
  assert.equal(matrixReport.finalProvenance.build.sha256, matrixReport.provenance.build.sha256, 'Build files changed during the matrix');
  matrixReport.status = 'awaiting-cleanup';
  writeMatrixReport();
}

async function verifyUnknownParentRecovery(core, ancestors, address) {
  const { ConfigService } = require('@nestjs/config');
  const { BitcoinRpcService } = require('../dist/services/bitcoin-rpc.service');
  const { BitcoinBlockSubmitService } = require('../dist/services/bitcoin-block-submit.service');
  const replica = await startCore('core-b', false);
  // Import only the shared ancestors. Invalidating a known parent would not test
  // prev-blk-not-found, because Core retains invalidated blocks in its block index.
  for (const hash of ancestors) {
    assert.equal(await replica.rpc('submitblock', [await core.rpc('getblock', [hash, 0])]), null);
  }
  assert.equal(await replica.rpc('getbestblockhash'), ancestors.at(-1));
  const [parentHash, childHash] = await core.rpc('generatetoaddress', [2, address]);
  const childHex = await core.rpc('getblock', [childHash, 0]);
  const childHeight = ancestors.length + 2;
  await assert.rejects(replica.rpc('getblockheader', [parentHash]), error => error.code === -5);
  const queueRoot = path.join(directory, 'queue-recovery');
  const config = new ConfigService({
    ...rpcConfig(replica, path.join(queueRoot, 'pool.sqlite')),
    BLOCK_SUBMIT_DATA_DIR: queueRoot, BLOCK_SUBMIT_RETRY_DELAY_MS: '10000',
    BLOCK_SUBMIT_SHUTDOWN_TIMEOUT_MS: '5000',
  });
  const rpc = new BitcoinRpcService(config);
  services.push(rpc);
  const attempts = [];
  const actualSubmit = rpc.SUBMIT_BLOCK.bind(rpc);
  rpc.SUBMIT_BLOCK = async hex => {
    const result = await actualSubmit(hex);
    attempts.push(result);
    return result;
  };
  const observedTips = [];
  const subscription = rpc.blockTemplate$.subscribe(template => observedTips.push(template.previousblockhash));
  const saved = [];
  let resets = 0;
  const blocks = { async save(block) { saved.push({ ...block }); return true; } };
  const minerStats = { async resetBestDifficultyAndShares() { resets++; } };
  const metadata = {
    blockData: childHex, height: childHeight, minerAddress: address,
    worker: 'unknown-parent-regtest', sessionId: '0123456789abcdef',
  };
  await rpc.onModuleInit();
  let queue = new BitcoinBlockSubmitService(config, rpc, blocks, minerStats);
  services.push(queue);
  await queue.onModuleInit();
  await queue.submit(metadata);
  const pendingFile = path.join(queueRoot, 'pending-blocks', `${childHash}.json`);
  await waitFor('unknown-parent candidate persisted', () =>
    attempts.includes('prev-blk-not-found') && fs.existsSync(pendingFile));
  assert.deepEqual(JSON.parse(fs.readFileSync(pendingFile, 'utf8')).block, metadata, 'Durable candidate metadata');
  assert.equal(queue.pendingCount, 1);
  assert.equal(saved.length, 0, 'Unknown-parent candidate was recorded as accepted');
  // Recreate the service before the parent is known, proving that disk recovery
  // retains the exact candidate and payout attribution without miner resubmission.
  await queue.onModuleDestroy();
  services.splice(services.indexOf(queue), 1);
  const previousAttempts = attempts.length;
  queue = new BitcoinBlockSubmitService(config, rpc, blocks, minerStats);
  services.push(queue);
  await queue.onModuleInit();
  await waitFor('restored candidate submitted to real Core', () => attempts.length > previousAttempts);
  assert.equal(attempts.at(-1), 'prev-blk-not-found');
  assert.equal(await replica.rpc('submitblock', [await core.rpc('getblock', [parentHash, 0])]), null);
  // This deadline is below the configured ten-second retry timer. The real Core
  // longpoll/GBT publication must wake submission when the missing parent arrives.
  await waitFor('GBT wakes the restored child candidate', async () =>
    (await replica.rpc('getbestblockhash')) === childHash && saved.length === 1 && !fs.existsSync(pendingFile), 5000);
  assert(observedTips.includes(parentHash), 'The Core parent GBT was not observed');
  assert.equal(await replica.rpc('getblockhash', [childHeight]), childHash);
  const accepted = await replica.rpc('getblock', [childHash]);
  assert(accepted.confirmations >= 1);
  for (const [key, value] of Object.entries(metadata)) assert.equal(saved[0][key], value, `Recovered ${key}`);
  assert.equal(resets, 1, 'Accepted candidate statistics were not reset exactly once');
  assert.equal(queue.pendingCount, 0);
  assert(attempts.includes(null), 'The recovered child never received Core acceptance');
  subscription.unsubscribe();
  console.log(`PASS: real Core unknown-parent rejection, durable queue restart, original metadata and GBT-triggered recovery without miner resubmission (${childHash})`);
}

async function verifyHashblockEvents(core, address) {
  const { ConfigService } = require('@nestjs/config');
  const { Subscriber } = require('zeromq');
  const { BitcoinRpcService } = require('../dist/services/bitcoin-rpc.service');
  const rpc = new BitcoinRpcService(new ConfigService({
    ...rpcConfig(core, path.join(directory, 'hashblock', 'pool.sqlite')),
    BITCOIN_ZMQ_HASHBLOCK_URL: core.hashblockUrl, BITCOIN_GBT_EVENT_MIN_INTERVAL_MS: '25',
  }));
  services.push(rpc);
  // This case must be satisfied by hashblock, never by longpoll racing the event.
  rpc.runLongpoll = async () => {};
  const directRefreshes = [];
  const actualRefresh = rpc.refreshBlockTemplate.bind(rpc);
  rpc.refreshBlockTemplate = async reason => {
    const template = await actualRefresh(reason);
    if (reason === 'ZMQ hashblock') directRefreshes.push(template?.previousblockhash);
    return template;
  };
  const templates = [];
  const subscription = rpc.blockTemplate$.subscribe(template => templates.push(template.previousblockhash));
  // Observe Core's actual topic/body/counter separately from the RPC service.
  const observer = new Subscriber();
  observer.connect(core.hashblockUrl);
  observer.subscribe('hashblock');
  const wireEvents = [];
  let observerClosed = false;
  let observerError;
  const reading = (async () => {
    try {
      for await (const frames of observer) {
        const [topic, payload, counter] = frames;
        assert.equal(frames.length, 3, 'Core hashblock must have topic, hash and counter frames');
        assert.equal(topic.toString(), 'hashblock');
        assert.equal(payload.length, 32);
        assert.equal(counter.length, 4);
        // Core publishes hashblock in display order, unlike raw header hash fields.
        wireEvents.push({ topic: topic.toString(), hash: payload.toString('hex'),
          bytes: payload.length, sequenceFrameBytes: counter.length });
      }
    } catch (error) { if (!observerClosed) observerError = error; }
  })();
  try {
    await rpc.onModuleInit();
    await sleep(250);
    assert.deepEqual(await core.rpc('getrawmempool'), [], 'Hashblock case needs an empty mempool');
    const parentHash = await core.rpc('getbestblockhash');
    const beforeConnect = directRefreshes.length;
    const [emptyHash] = await core.rpc('generatetoaddress', [1, address]);
    assert.equal((await core.rpc('getblock', [emptyHash])).tx.length, 1, 'Hashblock case must mine a coinbase-only block');
    await waitFor('32-byte ZMQ hashblock triggers direct GBT refresh', () => {
      if (observerError) throw observerError;
      return wireEvents.some(item => item.hash === emptyHash) &&
        directRefreshes.slice(beforeConnect).includes(emptyHash) && templates.includes(emptyHash);
    }, 10000);
    await core.rpc('invalidateblock', [emptyHash]);
    assert.equal(await core.rpc('getbestblockhash'), parentHash);
    // hashblock announces connected blocks, not sequence D disconnect events.
    // Mine a distinct replacement and require its actual notification and GBT.
    const previousHeader = await core.rpc('getblockheader', [emptyHash]);
    await core.rpc('setmocktime', [previousHeader.time + 1]);
    const beforeReplacement = directRefreshes.length;
    const [replacementHash] = await core.rpc('generatetoaddress', [1, address]);
    assert.notEqual(replacementHash, emptyHash);
    await waitFor('replacement-chain hashblock triggers direct GBT refresh', () => {
      if (observerError) throw observerError;
      return wireEvents.some(item => item.hash === replacementHash) &&
        directRefreshes.slice(beforeReplacement).includes(replacementHash) && templates.at(-1) === replacementHash;
    }, 10000);
    assert.equal(await core.rpc('getbestblockhash'), replacementHash);
    console.log(`PASS: real 32-byte ZMQ hashblock notifications triggered direct GBT refreshes for the original and replacement chain tips, with longpoll disabled (${emptyHash}, ${replacementHash})`);
  } finally {
    subscription.unsubscribe();
    observerClosed = true;
    observer.close();
    await reading;
  }
}

async function stopProcess(info) {
  if (!info || info.child.exitCode !== null || info.child.signalCode !== null || !info.child.pid) return;
  const exited = once(info.child, 'exit').catch(() => {});
  info.child.kill('SIGTERM');
  await Promise.race([exited, sleep(5000)]);
  if (info.child.exitCode === null && info.child.signalCode === null) {
    info.child.kill('SIGKILL');
    await Promise.race([exited, sleep(2000)]);
  }
}

async function cleanup() {
  if (cleanupPromise) return cleanupPromise;
  cleanupPromise = (async () => {
    const failures = [];
    miners.forEach(socket => socket.destroy());
    for (const service of [...services].reverse()) {
      try { await service.onModuleDestroy?.(); } catch (error) { failures.push(error); }
    }
    for (const info of [...children].reverse()) {
      try {
        if (info.rpc && info.child.exitCode === null && info.child.signalCode === null) {
          const exited = once(info.child, 'exit').catch(() => {});
          try { await info.rpc('stop'); } catch {}
          await Promise.race([exited, sleep(5000)]);
        }
        await stopProcess(info);
      } catch (error) {
        failures.push(error);
        try { await stopProcess(info); } catch (stopError) { failures.push(stopError); }
      }
    }
    if (directory) {
      assert(path.resolve(directory).startsWith(path.resolve(os.tmpdir()) + path.sep));
      assert(path.basename(directory).startsWith('solo-pool-core-regtest-'));
      fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
    if (failures.length) throw new AggregateError(failures, 'Regtest cleanup failed');
  })();
  return cleanupPromise;
}

async function runStandardRegtest() {
    const core = await startCore('core-a', true);
    console.log(`Bitcoin Core: ${(await core.rpc('getnetworkinfo')).subversion}`);
    await core.rpc('createwallet', ['regtest']);
    const p2wpkh = await core.rpc('getnewaddress', ['p2wpkh-regtest', 'bech32'], 'regtest');
    const taproot = await core.rpc('getnewaddress', ['taproot-regtest', 'bech32m'], 'regtest');
    const ancestors = await core.rpc('generatetoaddress', [101, p2wpkh]);
    const transaction = await createWitnessTransaction(core, p2wpkh, 'witness-spend');
    const pool = await startPool(core);
    ancestors.push((await mineStratumBlock(core, pool, { address: p2wpkh, height: 102, ...transaction })).blockHash);
    ancestors.push((await mineStratumBlock(core, pool, { address: taproot, height: 103, versionRolling: true })).blockHash);
    await verifyUnknownParentRecovery(core, ancestors, p2wpkh);
    await verifyHashblockEvents(core, p2wpkh);
    console.log('PASS: real Bitcoin Core regtest checks completed');
}

async function main(options) {
  if (options.help) {
    console.log('Usage: node scripts/regtest.cjs [--extranonce-matrix | --extranonce-full] [--output <report.json>]');
    console.log('Both matrix flags run the same nine 1/4/8-byte width combinations in standard and BIP310 modes (18 cases).');
    return;
  }
  if (options.extranonceMatrix) {
    matrixOutput = options.output;
    matrixReport = { schemaVersion: 4, mode: 'extranonce-matrix',
      extranonce1Widths: [...EXTRANONCE_MATRIX_WIDTHS], extranonce2Widths: [...EXTRANONCE_MATRIX_WIDTHS],
      expectedWidthCombinations: 9, expectedCases: 18,
      status: 'running', passedMatrix: false,
      startedAt: new Date().toISOString(), cleanupCompleted: false,
      environment: { node: process.version, platform: process.platform, arch: process.arch,
        bitcoinjsLib: bitcoinPackage.version },
      provenance: captureProvenance(), lowHeightRegression: { expected: 16, passed: 0, failed: 0, completed: 0, cases: [] }, cases: [] };
    writeMatrixReport();
  }
  try {
    assert(fs.existsSync(path.join(root, 'dist', 'main.js')), 'Run npm run build before the real-Core regtest');
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'solo-pool-core-regtest-'));
    if (options.extranonceMatrix) await runExtranonceMatrix();
    else await runStandardRegtest();
  } catch (error) {
    markMatrixPartial(error);
    for (const info of new Set([children[0], ...children.slice(-2)])) {
      if (info?.output) console.error(`--- ${info.label} output ---\n${info.output.slice(-7000)}`);
    }
    throw error;
  } finally {
    try {
      await cleanup();
      console.log('CLEANUP: isolated processes stopped and temporary data removed');
      if (matrixReport) {
        matrixReport.cleanupCompleted = true;
        matrixReport.cleanupCompletedAt = new Date().toISOString();
      }
      if (matrixReport?.status === 'awaiting-cleanup') {
        const expected = matrixReport.expectedCases;
        assert.equal(matrixReport.summary.passed, expected);
        assert.equal(matrixReport.summary.failed, 0);
        assert.equal(matrixReport.summary.coreAccepted, expected);
        assert.equal(matrixReport.summary.finalActiveChainConfirmed, expected);
        assert.equal(matrixReport.finalChain.checkedBlocks, expected + 16);
        assert.equal(matrixReport.lowHeightRegression.passed, 16);
        matrixReport.status = 'passed';
        matrixReport.passedMatrix = true;
        matrixReport.completedAt = new Date().toISOString();
        matrixReport.durationMs = Date.parse(matrixReport.completedAt) - Date.parse(matrixReport.startedAt);
        writeMatrixReport();
        console.log(`PASS: extranonce matrix passed ${expected}/${expected}; report: ${matrixOutput}`);
      } else writeMatrixReport();
    } catch (error) {
      markMatrixPartial(error);
      throw error;
    }
  }
}

module.exports = { EXTRANONCE_MATRIX_WIDTHS, regtestSubsidySatoshis, extranonce2Pattern, enumerateExtranonceCases, parseOptions, captureProvenance };
if (require.main === module) {
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    process.once(signal, () => {
      try { markMatrixPartial(new Error(`Interrupted by ${signal}`)); } catch (error) { console.error(error); }
      void cleanup().finally(() => process.exit(code));
    });
  }
  Promise.resolve().then(() => main(parseOptions(process.argv.slice(2)))).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
