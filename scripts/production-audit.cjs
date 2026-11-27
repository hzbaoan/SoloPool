const { bytes, satoshis } = require('./bitcoin-data.cjs');
// Real-Core production regression. RPC successes always come from actual Core.
// Build first. All listed production cases are required passing regressions.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { randomBytes, createHash, hash: cryptoHash } = require('node:crypto');
require('reflect-metadata');
const bitcoin = require('bitcoinjs-lib');
bitcoin.initEccLib(require('tiny-secp256k1'));
const { ConfigService } = require('@nestjs/config');
const { Subject } = require('rxjs');
const { captureProvenance, regtestSubsidySatoshis } = require('./regtest.cjs');
const { findExecutable } = require('./p2p-regtest.cjs');

const root = path.resolve(__dirname, '..');
const arguments_ = process.argv.slice(2);
const positional = arguments_.filter(value => !value.startsWith('-'));
assert(positional.length <= 1, 'Specify only one output file');
for (const argument of arguments_.filter(value => value.startsWith('-'))) {
  assert(['--stress', '--strict-mempool'].includes(argument), 'Unknown argument: ' + argument);
}
const stress = arguments_.includes('--stress');
const strictMempool = arguments_.includes('--strict-mempool');
assert(!strictMempool || stress, '--strict-mempool requires --stress');
const output = path.resolve(positional[0] || path.join(root, 'artifacts/production-audit.json'));
const installed = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Bitcoin', 'daemon', 'bitcoind.exe');
const executable = findExecutable(process.env.BITCOIND_PATH ||
  (process.platform === 'win32' && fs.existsSync(installed) ? installed : 'bitcoind'));
assert(executable, 'Bitcoin Core executable not found; set BITCOIND_PATH');
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'solo-pool-production-audit-'));
const processes = [];
const sockets = [];
const services = [];
const ports = new Set();
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const report = { schemaVersion: 3, mode: stress ? 'stress' : 'standard', expectedCases: stress ? 14 : 10,
  largeMempoolCheckRatio: stress ? (strictMempool ? 1 : 0) : null,
  startedAt: new Date().toISOString(), status: 'running',
  executable, executableSha256: createHash('sha256').update(fs.readFileSync(executable)).digest('hex'),
  auditScriptSha256: createHash('sha256').update(fs.readFileSync(__filename)).digest('hex'),
  node: process.version, provenance: captureProvenance(), cases: [], findings: [], cleanupCompleted: false };

function save() {
  fs.mkdirSync(path.dirname(output), { recursive: true });
  const temporary = output + '.' + process.pid + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify(report, null, 2) + '\n');
  fs.renameSync(temporary, output);
}
function result(name, evidence, finding) {
  assert(!report.cases.some(item => item.name === name), 'Repeated production regression: ' + name);
  report.cases.push({ name, status: finding ? 'finding' : 'passed', completedAt: new Date().toISOString(), evidence });
  if (finding) report.findings.push(finding);
  save();
  console.log(`${finding ? 'FINDING' : 'PASS'}: ${name}`);
}
function healthcheck(pool) {
  const run = spawnSync(process.execPath, ['scripts/healthcheck.cjs'], {
    cwd: root, env: pool.env, windowsHide: true, encoding: 'utf8', timeout: 8000,
  });
  if (run.error) throw run.error;
  return run.status;
}
async function waitFor(label, check, timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(50);
  }
  throw new Error(`Timed out: ${label}`);
}
async function port() {
  for (;;) {
    const server = net.createServer();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const value = server.address().port;
    await new Promise(resolve => server.close(resolve));
    if (!ports.has(value)) { ports.add(value); return value; }
  }
}
function start(label, command, args, env) {
  const child = spawn(command, args, { cwd: root, env: env || process.env, windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'] });
  const info = { label, child, log: '', error: null };
  processes.push(info);
  child.on('error', error => { info.error = error; });
  const capture = bytes => { info.log = (info.log + bytes).slice(-40000); };
  child.stdout.on('data', capture);
  child.stderr.on('data', capture);
  return info;
}
async function stop(info) {
  if (info.child.exitCode !== null || info.child.signalCode !== null) return;
  const exited = once(info.child, 'exit');
  info.child.kill();
  await Promise.race([exited, sleep(5000)]);
  if (info.child.exitCode === null && info.child.signalCode === null) {
    info.child.kill('SIGKILL');
    await Promise.race([exited, sleep(2000)]);
  }
  assert(info.child.exitCode !== null || info.child.signalCode !== null, `Cannot stop ${info.label}`);
}
function rpcRequest(core, method, params = [], wallet = '', credential) {
  return new Promise((resolve, reject) => {
    const auth = credential || (core.cookie ? fs.readFileSync(core.cookie, 'utf8').trim() : `${core.user}:${core.password}`);
    const body = JSON.stringify({ id: 1, method, params });
    const request = http.request({ host: '127.0.0.1', port: core.rpcPort,
      path: wallet ? '/wallet/' + encodeURIComponent(wallet) : '/', method: 'POST', auth,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, response => {
      const chunks = [];
      response.on('error', reject);
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let value;
        try { value = JSON.parse(text); } catch { value = { result: null, error: { message: text } }; }
        resolve({ httpStatus: response.statusCode, ...value });
      });
    });
    request.setTimeout(60000, () => request.destroy(new Error('Audit RPC timeout: ' + method)));
    request.on('error', reject);
    request.end(body);
  });
}
async function startCore(name, cookie = false, previous, extraArgs = []) {
  const core = previous || { name, rpcPort: await port(), p2pPort: await port(),
    datadir: path.join(directory, name), user: 'audit', password: randomBytes(24).toString('hex') };
  fs.mkdirSync(core.datadir, { recursive: true });
  if (cookie) core.cookie = path.join(core.datadir, 'regtest', '.cookie');
  const args = ['-regtest', '-server=1', `-datadir=${core.datadir}`, '-listen=1', '-bind=127.0.0.1', '-connect=0',
    '-dnsseed=0', '-discover=0', '-dbcache=32', '-par=1', '-printtoconsole=1', '-fallbackfee=0.00001',
    '-rpcbind=127.0.0.1', '-rpcallowip=127.0.0.1', `-rpcport=${core.rpcPort}`, `-port=${core.p2pPort}`, ...extraArgs,
    ...(cookie ? [] : [`-rpcuser=${core.user}`, `-rpcpassword=${core.password}`])];
  core.info = start('Core ' + name, executable, args);
  core.rpc = async (method, params = [], wallet = '') => {
    const value = await rpcRequest(core, method, params, wallet);
    if (value.httpStatus !== 200 || value.error) throw new Error(`${method}: ${value.error?.message || value.httpStatus}`);
    return value.result;
  };
  await waitFor('Core startup', async () => {
    if (core.info.error) throw core.info.error;
    if (core.info.child.exitCode !== null) throw new Error(core.info.log);
    try { return (await core.rpc('getblockchaininfo')).chain === 'regtest'; } catch { return false; }
  });
  return core;
}
async function stopCore(core) {
  if (core.info.child.exitCode !== null || core.info.child.signalCode !== null) return;
  const exited = once(core.info.child, 'exit');
  await core.rpc('stop');
  await Promise.race([exited, sleep(5000)]);
  await stop(core.info);
}
async function startPool(core, name, overrides = {}) {
  const pool = { name, apiPort: await port(), stratumPort: await port(), directory: path.join(directory, name) };
  const emptyEnv = path.join(directory, 'empty.env');
  fs.writeFileSync(emptyEnv, '');
  pool.env = { ...process.env, DOTENV_CONFIG_PATH: emptyEnv, NODE_ENV: 'production',
    API_HOST: '127.0.0.1', API_PORT: String(pool.apiPort), STRATUM_HOST: '127.0.0.1',
    STRATUM_PORT: String(pool.stratumPort), NETWORK: 'regtest',
    DATABASE_PATH: path.join(pool.directory, 'pool.sqlite'), BLOCK_SUBMIT_DATA_DIR: pool.directory,
    P2P_FAST_DATA_DIR: pool.directory, P2P_FAST_PEER_UUID: '', p2p_fast_peer_uuid: '',
    BITCOIN_P2P_FAST_PEER: '', BITCOIN_P2P_FAST_PEERS: '',
    BITCOIN_RPC_URL: 'http://127.0.0.1', BITCOIN_RPC_PORT: String(core.rpcPort),
    BITCOIN_RPC_USER: core.user, BITCOIN_RPC_PASSWORD: core.password, BITCOIN_RPC_COOKIEFILE: core.cookie || '',
    BITCOIN_RPC_TIMEOUT: '1000', BITCOIN_LONGPOLL_TIMEOUT_MS: '10000',
    BITCOIN_ZMQ_HOST: '', BITCOIN_ZMQ_HASHBLOCK_URL: '',
    EXTRANONCE1_BYTES: '4', EXTRANONCE2_BYTES: '8', POOL_IDENTIFIER: 'Solo-Production-Audit',
    DIFFICULTY_DEFAULT: '0.00001', DIFFICULTY_MIN: '0.00001', DIFFICULTY_MAX: '1000000000000',
    DIFFICULTY_RETARGET_INTERVAL_SECONDS: '86400', STRATUM_MAX_CONNECTIONS: '16', ...overrides };
  pool.info = start('Pool ' + name, process.execPath, [path.join(root, 'dist/main.js')], pool.env);
  await waitFor('Pool startup', async () => {
    if (pool.info.error) throw pool.info.error;
    if (pool.info.child.exitCode !== null) throw new Error(pool.info.log);
    try { return (await fetch(`http://127.0.0.1:${pool.apiPort}/api/config`)).ok; } catch { return false; }
  });
  return pool;
}
async function miner(pool, address, versionRolling = false) {
  const socket = net.connect(pool.stratumPort, '127.0.0.1');
  sockets.push(socket);
  const messages = [];
  let buffer = '';
  let messageId = 10;
  socket.on('error', () => {});
  socket.on('data', bytes => {
    buffer += bytes;
    let end;
    while ((end = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (line) messages.push(JSON.parse(line));
    }
  });
  await once(socket, 'connect');
  const connection = { socket, worker: address + '.audit',
    send(message) { socket.write(JSON.stringify(message) + '\n'); },
    wait(predicate) { return waitFor('Stratum response', () => {
      const index = messages.findIndex(predicate);
      if (index >= 0) return messages.splice(index, 1)[0];
      assert(!socket.destroyed, 'Miner disconnected');
      return false;
    }); },
    async submit(params) {
      const id = ++messageId;
      this.send({ id, method: 'mining.submit', params });
      return this.wait(message => message.id === id);
    } };
  if (versionRolling) {
    connection.send({ id: 1, method: 'mining.configure', params: [['version-rolling'], { 'version-rolling.mask': '1fffe000' }] });
    assert.equal((await connection.wait(message => message.id === 1)).result['version-rolling'], true);
  }
  connection.send({ id: 2, method: 'mining.subscribe', params: ['production-audit/1'] });
  connection.send({ id: 3, method: 'mining.authorize', params: [connection.worker, 'x'] });
  const subscription = await connection.wait(message => message.id === 2);
  const authorization = await connection.wait(message => message.id === 3);
  assert.equal(authorization.result, true, JSON.stringify(authorization));
  connection.ex1 = subscription.result[1];
  connection.ex2Bytes = subscription.result[2];
  assert.equal(connection.ex1.length, 8);
  assert.equal(connection.ex2Bytes, 8);
  connection.difficulty = (await connection.wait(message => message.method === 'mining.set_difficulty')).params[0];
  return connection;
}
function solve(connection, job, extra = '00ff01a55a7fe1cd', versionRolling = false, shareTarget = true) {
  const coinbase = bitcoin.Transaction.fromHex(job[2] + connection.ex1 + extra + job[3]);
  let merkle = coinbase.getHash(false);
  for (const branch of job[4]) merkle = bitcoin.crypto.hash256(Buffer.concat([merkle, Buffer.from(branch, 'hex')]));
  const header = Buffer.alloc(80);
  header.writeUInt32LE(versionRolling ? ((parseInt(job[5], 16) & ~0x1fffe000) | 0x2000) >>> 0 : parseInt(job[5], 16), 0);
  Buffer.from(job[1], 'hex').swap32().copy(header, 4);
  header.set(merkle, 36);
  header.writeUInt32LE(parseInt(job[7], 16), 68);
  header.writeUInt32LE(parseInt(job[6], 16), 72);
  const networkTarget = bitcoin.Block.calculateTarget(parseInt(job[6], 16));
  const difficultyTarget = Buffer.from(((0xffffn << 208n) * 100000n).toString(16).padStart(64, '0'), 'hex');
  const target = shareTarget && Buffer.compare(difficultyTarget, networkTarget) < 0 ? difficultyTarget : networkTarget;
  for (let nonce = 0; nonce < 10000000; nonce++) {
    header.writeUInt32LE(nonce, 76);
    const hash = cryptoHash('sha256', cryptoHash('sha256', header, 'buffer'), 'buffer').reverse();
    if (Buffer.compare(hash, target) <= 0) return { hash: hash.toString('hex'), header, coinbase, params: [connection.worker,
      job[0], extra, job[7], nonce.toString(16).padStart(8, '0'), ...(versionRolling ? ['00002000'] : [])] };
  }
  throw new Error('Cannot solve regtest work');
}
async function readBlocks(pool) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(pool.directory, 'pool.sqlite'), { readOnly: true });
  try { return db.prepare('SELECT * FROM blocks_entity').all().map(row => ({ ...row })); }
  finally { db.close(); }
}

async function accepted(core, solution, active = true) {
  const decoded = await waitFor('Core block', async () => {
    try {
      const block = await core.rpc('getblock', [solution.hash, 2]);
      if (active && (block.confirmations <= 0 || await core.rpc('getblockhash', [block.height]) !== solution.hash)) return false;
      return block;
    } catch { return false; }
  });
  const raw = bitcoin.Block.fromHex(await core.rpc('getblock', [solution.hash, 0]));
  assert(bytes(raw.toBuffer(true)).equals(solution.header));
  assert(raw.checkProofOfWork());
  assert(raw.checkTxRoots());
  if (active) {
    assert(decoded.confirmations > 0);
    assert.equal(await core.rpc('getblockhash', [decoded.height]), solution.hash);
  }
  return { decoded, raw };
}
async function makeFeeChain(core, funding, count) {
  const source = (await core.rpc('listunspent', [101, 9999999, [funding]], 'audit'))[0];
  assert(source);
  let txid = source.txid, vout = source.vout, value = Math.round(source.amount * 1e8);
  const txids = [];
  const destination = await core.rpc('getnewaddress', ['fee-chain', 'bech32'], 'audit');
  for (let i = 0; i < count; i++) {
    value -= 3300;
    const hex = await core.rpc('createrawtransaction', [[{ txid, vout }], { [destination]: value / 1e8 }]);
    const signed = await core.rpc('signrawtransactionwithwallet', [hex], 'audit');
    assert(signed.complete);
    assert(bitcoin.Transaction.fromHex(signed.hex).hasWitnesses());
    txid = await core.rpc('sendrawtransaction', [signed.hex]);
    vout = 0;
    txids.push(txid);
  }
  await waitFor('Fee-chain GBT', async () => {
    const template = await core.rpc('getblocktemplate', [{ rules: ['segwit'] }]);
    return txids.every(txid => template.transactions.some(tx => tx.txid === txid));
  });
  return { txids, fee: count * 3300 };
}
async function rewardAndSidechain(core) {
  await core.rpc('createwallet', ['audit']);
  const funding = await core.rpc('getnewaddress', ['funding', 'bech32'], 'audit');
  // Four regtest halvings reproduce today's 3.125 BTC mainnet subsidy.
  await core.rpc('generatetoaddress', [600, funding]);
  const peer = await startCore('relay-peer');
  await peer.rpc('addnode', [`127.0.0.1:${core.p2pPort}`, 'onetry']);
  await waitFor('Independent peer initial sync', async () => (await peer.rpc('getblockcount')) === 600);
  let pool;
  const rewards = [];
  let stale;
  for (const [type, count, rolling] of [['bech32', 3, false], ['bech32m', 9, true]]) {
    const address = await core.rpc('getnewaddress', ['reward-' + type, type], 'audit');
    const chain = await makeFeeChain(core, funding, count);
    // Start after Core's same-tip template cache contains the entire package.
    // Mempool longpoll notifications alone can take up to one minute.
    pool = await startPool(core, 'reward-pool');
    const connection = await miner(pool, address, rolling);
    const expected = regtestSubsidySatoshis((await core.rpc('getblockcount')) + 1) + chain.fee;
    const job = (await connection.wait(message => message.method === 'mining.notify' &&
      bitcoin.Transaction.fromHex(message.params[2] + connection.ex1 + '00'.repeat(8) + message.params[3]).outs[0].value === BigInt(expected))).params;
    const solution = solve(connection, job, undefined, rolling);
    const wrongTime = [...solution.params]; wrongTime[3] = '00000001';
    assert.equal((await connection.submit(wrongTime)).error?.[0], 20);
    const wrongNonce = [...solution.params]; wrongNonce[2] = '00';
    assert.equal((await connection.submit(wrongNonce)).error?.[0], 20);
    assert.equal((await connection.submit(solution.params)).result, true);
    const { decoded, raw } = await accepted(core, solution);
    await waitFor('Mined block propagated through Bitcoin P2P', async () =>
      (await peer.rpc('getbestblockhash')) === solution.hash);
    assert.equal(await peer.rpc('getblock', [solution.hash, 0]), raw.toHex());
    assert.equal(raw.transactions.length, count + 1);
    assert.equal(raw.transactions[0].outs[0].value, BigInt(expected));
    assert(bytes(raw.transactions[0].outs[0].script).equals(bitcoin.address.toOutputScript(address, bitcoin.networks.regtest)));
    for (const txid of chain.txids) assert(decoded.tx.some(tx => tx.txid === txid));
    const coinbase = raw.transactions[0];
    const destination = await core.rpc('getnewaddress', ['spend-' + type, 'bech32'], 'audit');
    const unsigned = await core.rpc('createrawtransaction', [[{ txid: coinbase.getId(), vout: 0 }], { [destination]: (expected - 5000) / 1e8 }]);
    const signed = await core.rpc('signrawtransactionwithwallet', [unsigned], 'audit');
    assert(signed.complete, 'Actual payout private key cannot sign');
    const immature = (await core.rpc('testmempoolaccept', [[signed.hex]]))[0];
    assert.equal(immature.allowed, false);
    assert(immature['reject-reason'].includes('premature-spend-of-coinbase'));
    rewards.push({ type, blockHash: solution.hash, height: decoded.height, coinbaseTxid: coinbase.getId(),
      valueSatoshis: expected, feeSatoshis: chain.fee, transactionCount: count + 1, immature,
      signedHex: signed.hex, destination });
    result(type + ' full reward and dependent witness transactions', { blockHash: solution.hash,
      height: decoded.height, expectedReward: expected, transactionCount: count + 1, version: decoded.versionHex,
      invalidTimeRejected: true, invalidExtranonceRejected: true, immatureRejected: true,
      subsidySatoshis: regtestSubsidySatoshis(decoded.height), independentlyRelayed: true });
    if (!rolling) {
      const side = solve(connection, job, '80ff01a55a7fe1cd');
      assert.equal((await connection.submit(side.params)).result, true);
      const observed = await accepted(core, side, false);
      assert.equal(observed.decoded.confirmations, -1);
      stale = { solution: side, height: observed.decoded.height };
    }
    connection.socket.destroy();
    await waitFor('Found block committed', async () =>
      (await readBlocks(pool)).some(row => row.blockData.startsWith(solution.header.toString('hex'))));
    if (stale) await waitFor('Sidechain committed', async () =>
      (await readBlocks(pool)).some(row => row.blockData.startsWith(stale.solution.header.toString('hex'))));
    await stop(pool.info);
  }
  await core.rpc('generatetoaddress', [100, funding]);
  for (const reward of rewards) {
    const mature = (await core.rpc('testmempoolaccept', [[reward.signedHex]]))[0];
    assert.equal(mature.allowed, true, JSON.stringify(mature));
    const txid = await core.rpc('sendrawtransaction', [reward.signedHex]);
    const blockHash = (await core.rpc('generatetoaddress', [1, funding]))[0];
    assert((await core.rpc('getblock', [blockHash, 1])).tx.includes(txid));
    await waitFor('Reward spend propagated and confirmed by independent peer', async () =>
      (await peer.rpc('getbestblockhash')) === blockHash);
    assert((await peer.rpc('getblock', [blockHash, 1])).tx.includes(txid));
    assert.equal(await core.rpc('gettxout', [reward.coinbaseTxid, 0, false]), null);
    const confirmations = (await core.rpc('getblockheader', [reward.blockHash])).confirmations;
    result(reward.type + ' coinbase matured, signed, broadcast and spent on active chain', {
      blockHash: reward.blockHash, coinbaseTxid: reward.coinbaseTxid, rewardSatoshis: reward.valueSatoshis,
      rewardConfirmations: confirmations, spendTxid: txid, spendBlockHash: blockHash });
  }
  pool = await startPool(core, 'reward-pool');
  const found = async () => (await (await fetch(`http://127.0.0.1:${pool.apiPort}/api/info`)).json()).blockData;
  const rows = await waitFor('Sidechain database record', async () => {
    const rows = await readBlocks(pool);
    return rows.some(row => row.blockData.startsWith(stale.solution.header.toString('hex'))) ? rows : false;
  });
  const sideRow = rows.find(row => row.blockData.startsWith(stale.solution.header.toString('hex')));
  const tracked = await found();
  assert.equal(tracked.find(block => block.hash === stale.solution.hash)?.status, 'orphaned');
  for (const reward of rewards) assert.equal(tracked.find(block => block.hash === reward.blockHash)?.status, 'mature');
  const reorgHash = rewards[1].blockHash;
  await core.rpc('invalidateblock', [reorgHash]);
  await waitFor('Reward marked orphaned after a real reorg', async () =>
    (await found()).find(block => block.hash === reorgHash)?.status === 'orphaned');
  await core.rpc('reconsiderblock', [reorgHash]);
  await waitFor('Reward maturity restored after chain recovery', async () =>
    (await found()).find(block => block.hash === reorgHash)?.status === 'mature');
  assert.equal(healthcheck(pool), 0);
  const pending = path.join(pool.directory, 'pending-blocks'), backup = pending + '.backup';
  fs.renameSync(pending, backup);
  fs.writeFileSync(pending, 'storage unavailable');
  try {
    assert.equal((await fetch(`http://127.0.0.1:${pool.apiPort}/api/health/ready`)).status, 503);
    assert.equal(healthcheck(pool), 1);
    assert.equal((await fetch(`http://127.0.0.1:${pool.apiPort}/api/health/live`)).status, 200);
  } finally { fs.unlinkSync(pending); fs.renameSync(backup, pending); }
  assert.equal(healthcheck(pool), 0);
  result('Actual container health command detects submission storage failure and recovery', {
    healthyExitCode: 0, unavailableExitCode: 1, restoredExitCode: 0, liveDuringStorageFailure: 200 });
  result('Sidechain, maturity, reorg and chain restoration are tracked through the public API', {
    sidechainHash: stale.solution.hash, confirmations: (await core.rpc('getblockheader', [stale.solution.hash])).confirmations,
    recordedAsFound: !!sideRow, databaseColumns: Object.keys(sideRow), height: sideRow.height,
    sidechainStatus: 'orphaned', matureRewards: 2, reorgThenRestoreVerified: true });
  return { funding, pool };
}
async function wrongNetwork(core) {
  const regtestAddress = await core.rpc('getnewaddress', ['wrong-network', 'bech32'], 'audit');
  const address = bitcoin.address.fromOutputScript(bitcoin.address.toOutputScript(regtestAddress, bitcoin.networks.regtest), bitcoin.networks.bitcoin);
  const pool = await startPool(core, 'wrong-network-pool', { NETWORK: 'mainnet', DIFFICULTY_DEFAULT: '16384' });
  const config = await (await fetch(`http://127.0.0.1:${pool.apiPort}/api/config`)).json();
  const socket = net.connect(pool.stratumPort, '127.0.0.1');
  sockets.push(socket);
  let bytes = '';
  socket.on('error', () => {});
  socket.on('data', chunk => { bytes += chunk; });
  await once(socket, 'connect');
  socket.write(JSON.stringify({ id: 1, method: 'mining.subscribe', params: ['wrong-network'] }) + '\n' +
    JSON.stringify({ id: 2, method: 'mining.authorize', params: [address + '.wrong', 'x'] }) + '\n');
  await waitFor('Wrong-network miner disconnected', () => socket.destroyed);
  assert(!bytes.includes('mining.notify'));
  const readiness = await fetch(`http://127.0.0.1:${pool.apiPort}/api/health/ready`);
  assert.equal(readiness.status, 503);
  assert.equal(healthcheck(pool), 1);
  result('NETWORK=mainnet rejects real regtest work and reports not ready', {
    configuredNetwork: config.network, actualCoreChain: (await core.rpc('getblockchaininfo')).chain,
    readyHttpStatus: readiness.status, miningJobPublished: false, minerDisconnected: true });
}
async function cookieRestart() {
  let core = await startCore('cookie-core', true);
  await core.rpc('createwallet', ['audit']);
  const address = await core.rpc('getnewaddress', ['cookie-restart', 'bech32'], 'audit');
  await core.rpc('generatetoaddress', [101, address]);
  const initialCookie = fs.readFileSync(core.cookie, 'utf8').trim();
  const pool = await startPool(core, 'cookie-pool');
  const pid = pool.info.child.pid;
  const before = await miner(pool, address);
  await before.wait(message => message.method === 'mining.notify');
  await stopCore(core);
  const health = route => fetch(`http://127.0.0.1:${pool.apiPort}/api/health/${route}`);
  await waitFor('Readiness drops after real Core shutdown', async () => (await health('ready')).status === 503);
  assert.equal((await health('live')).status, 200);
  assert.equal(healthcheck(pool), 1);
  await waitFor('Old miner disconnected while Core is down', () => before.socket.destroyed);
  core = await startCore('cookie-core', true, core);
  const freshCookie = fs.readFileSync(core.cookie, 'utf8').trim();
  assert.notEqual(initialCookie, freshCookie, 'Real Core did not rotate its cookie');
  const fresh = await rpcRequest(core, 'getmininginfo');
  const stale = await rpcRequest(core, 'getmininginfo', [], '', initialCookie);
  assert.equal(fresh.httpStatus, 200);
  assert.equal(stale.httpStatus, 401);
  await waitFor('Pool automatically reloads cookie and recovers readiness', async () => (await health('ready')).status === 200, 40000);
  assert.equal(pool.info.child.pid, pid);
  assert.equal(healthcheck(pool), 0);
  const connection = await miner(pool, address, true);
  const tip = (await core.rpc('generatetoaddress', [1, address]))[0];
  const job = (await connection.wait(message => message.method === 'mining.notify' && message.params[8] &&
    Buffer.from(message.params[1], 'hex').swap32().reverse().toString('hex') === tip)).params;
  const solution = solve(connection, job, undefined, true);
  assert.equal((await connection.submit(solution.params)).result, true);
  await accepted(core, solution);
  result('Real Core cookie restart recovers readiness, templates and block submission without restarting the pool', {
    cookieRotated: true, newCredentialHttpStatus: fresh.httpStatus, oldCredentialHttpStatus: stale.httpStatus,
    samePoolProcess: true, livenessDuringOutage: 200, readinessDuringOutage: 503, readinessRecovered: 200,
    recoveredBlockHash: solution.hash });
  connection.socket.destroy();
  await stopCore(core);
}
async function crashBeforeRpc(core, address) {
  let held;
  const coreRequests = new Set();
  // All requests reach real Core except the one candidate held before network delivery.
  // No JSON-RPC success or rejection response is synthesized.
  const proxy = http.createServer((request, response) => {
    const chunks = [];
    request.on('error', error => response.destroy(error));
    request.on('data', bytes => chunks.push(bytes));
    request.on('end', () => {
      const payload = Buffer.concat(chunks);
      const call = JSON.parse(payload.toString('utf8'));
      if (call.method === 'submitblock') { held = call; return; }
      const coreRequest = http.request({ host: '127.0.0.1', port: core.rpcPort, path: request.url,
        method: request.method, headers: request.headers }, received => {
        response.writeHead(received.statusCode, received.headers);
        received.pipe(response);
      });
      coreRequests.add(coreRequest);
      coreRequest.on('close', () => coreRequests.delete(coreRequest));
      coreRequest.on('error', error => response.destroy(error));
      response.on('close', () => coreRequest.destroy());
      coreRequest.end(payload);
    });
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  services.push({ async onModuleDestroy() {
    coreRequests.forEach(coreRequest => coreRequest.destroy());
    proxy.closeAllConnections();
    await new Promise(resolve => proxy.close(resolve));
  } });
  const pool = await startPool(core, 'crash-pool', { BITCOIN_RPC_PORT: String(proxy.address().port), BITCOIN_RPC_TIMEOUT: '10000' });
  const connection = await miner(pool, address);
  const job = (await connection.wait(message => message.method === 'mining.notify')).params;
  const solution = solve(connection, job);
  const response = await connection.submit(solution.params);
  assert.equal(response.result, true);
  await waitFor('Candidate held before real Core', () => held);
  assert.equal(held.params[0].slice(0, 160), solution.header.toString('hex'));
  const pendingPath = path.join(pool.directory, 'pending-blocks');
  const beforeKill = fs.readdirSync(pendingPath).filter(name => name.endsWith('.json'));
  assert.deepEqual(beforeKill, [solution.hash + '.json']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(pendingPath, beforeKill[0]), 'utf8')).block.blockData, held.params[0]);
  const tipBeforeKill = await core.rpc('getbestblockhash');
  const exited = once(pool.info.child, 'exit');
  pool.info.child.kill('SIGKILL');
  await exited;
  assert.equal(await core.rpc('getbestblockhash'), tipBeforeKill);
  const restarted = await startPool(core, 'crash-pool');
  await waitFor('Durable candidate recovered automatically after hard kill', async () =>
    (await core.rpc('getbestblockhash')) === solution.hash &&
    (await readBlocks(restarted)).some(row => row.blockData.startsWith(solution.header.toString('hex'))) &&
    fs.readdirSync(pendingPath).filter(name => name.endsWith('.json')).length === 0);
  const records = await readBlocks(restarted);
  assert.equal(records.filter(row => row.blockData === held.params[0]).length, 1);
  result('Acknowledged candidate survives hard kill and reaches real Core without miner resubmission', {
    blockHash: solution.hash, stratumResult: response.result, pendingFilesBeforeKill: beforeKill.length,
    pendingFilesAfterRestart: 0, recoveredDatabaseRecord: true, manuallyResubmittedToRealCore: false,
    activeAfterAutomaticRecovery: true });
  connection.socket.destroy();
}
async function fastFallback() {
  const { StratumV1JobsService } = require('../dist/services/stratum-v1-jobs.service');
  const { parseBitcoinP2pHeader } = require('../dist/services/bitcoin-p2p-fast.service');
  const first = parseBitcoinP2pHeader(Buffer.from('010000006fe28c0ab6f1b372c1a6a246ae63f74f931e8365e15a089c68d6190000000000' +
    '982051fd1e4ba744bbbe680e1fee14677ba1a3c3540bf7b1cdb606e857233e0e61bc6649ffff001d01e36299', 'hex'), 'historical:8333');
  const second = parseBitcoinP2pHeader(Buffer.from('010000004860eb18bf1b1620e37e9490fc8a427514416fd75159ab86688e9a8300000000' +
    'd5fdcc541e25de1c7a5addedf24858b8bb665c9f36ef744ee42c316022c90f9bb0bc6649ffff001d08d2bd61', 'hex'), 'historical:8333');
  const templates = new Subject();
  const announcements = new Subject();
  const jobs = new StratumV1JobsService({ blockTemplate$: templates.asObservable() },
    { announcements$: announcements.asObservable(), setLocalTip() {}, setAuthoritativeTip() {}, markFastBlockPublished() {} },
    new ConfigService({ NETWORK: 'mainnet', BITCOIN_P2P_FAST_JOB_TIMEOUT_MS: '100' }));
  const published = [];
  jobs.newMiningJob$.subscribe(template => published.push(template));
  try {
    const base = { height: 1, previousblockhash: first.previousBlockHash, transactions: [], version: 0x20000000,
      bits: '1d00ffff', target: (0xffffn << 208n).toString(16).padStart(64, '0'), mintime: first.time,
      curtime: first.time, coinbasevalue: 5000000000, coinbaseaux: {} };
    templates.next(base);
    // Observe separate public dispatch rounds; a synchronous burst intentionally coalesces.
    await Promise.resolve();
    announcements.next({ ...first, height: 1 });
    await Promise.resolve();
    announcements.next({ ...second, height: 2 });
    await Promise.resolve();
    assert.deepEqual(published.map(job => job.blockData.source), ['GBT', 'P2P_FAST', 'P2P_FAST']);
    for (let i = 1; i <= 10; i++) templates.next({ ...base, height: 2, previousblockhash: first.blockHash,
      curtime: base.curtime + i, submitold: false });
    await Promise.resolve();
    assert.equal(published.length, 3);
    await waitFor('Mainnet fast task expires and restores authoritative template', () => published.at(-1).blockData.source === 'GBT');
    assert.equal(published.at(-1).blockData.height, 2);
    assert.equal(published.at(-1).blockData.clearJobs, true);
    const count = published.length;
    announcements.next({ ...second, height: 2 });
    await Promise.resolve();
    assert.equal(published.length, count, 'Expired speculative parent was republished');
    result('Mainnet fast jobs expire, restore Core work and reject expired speculative parents', {
      validation: 'Compiled mainnet-only component with real historical mainnet PoW headers; not real-Core regtest P2P publication',
      speculativeHeight: 3, authoritativeHeight: 2, expiredParentRejected: true,
      authoritativeTemplatesTemporarilyDeferred: 10, latestSource: published.at(-1).blockData.source });
  } finally { jobs.onModuleDestroy(); }
}
async function minerLifecycle(core, address) {
  const pool = await startPool(core, 'lifecycle-pool');
  const clients = await Promise.all(Array.from({ length: 16 }, (_, index) => miner(pool, address, index % 2 === 1)));
  assert.equal(new Set(clients.map(client => client.ex1)).size, 16);
  const original = await Promise.all(clients.map(client => client.wait(message => message.method === 'mining.notify')));
  const originalTip = await core.rpc('getbestblockhash');
  const blocks = await core.rpc('generatetoaddress', [3, address]);
  const current = await Promise.all(clients.map(client => client.wait(message => message.method === 'mining.notify' && message.params[8] &&
    Buffer.from(message.params[1], 'hex').swap32().reverse().toString('hex') === blocks.at(-1))));
  const late = solve(clients[0], original[0].params);
  assert.equal((await clients[0].submit(late.params)).result, true);
  const lateBlock = await accepted(core, late, false);
  assert.equal(lateBlock.decoded.confirmations, -1);
  assert.equal((await clients[0].submit(late.params)).error?.[0], 22);
  assert.equal((await clients[1].submit([clients[1].worker, ...late.params.slice(1)])).error?.[0], 21);
  const missing = [...late.params]; missing[1] = 'ffffffffffffffff';
  assert.equal((await clients[0].submit(missing)).error?.[0], 21);
  const candidate = solve(clients[2], current[2].params);
  assert.equal((await clients[2].submit(candidate.params)).result, true);
  await accepted(core, candidate);
  clients.forEach(client => client.socket.destroy());
  result('16 miners, three-block clean-job burst, late sidechain, duplicate and cross-owner rejection', {
    miners: 16, uniqueExtranonces: 16, cleanBurstBlocks: blocks, originalTip,
    lateBlock: late.hash, lateConfirmations: -1, currentBlock: candidate.hash,
    duplicateCode: 22, wrongOwnerCode: 21, expiredJobCode: 21 });
  await stop(pool.info);
}

async function syntheticGbt() {
  const { StratumV1JobsService } = require('../dist/services/stratum-v1-jobs.service');
  const { MiningJob } = require('../dist/models/MiningJob');
  const address = bitcoin.payments.p2wpkh({ hash: Buffer.alloc(20, 7), network: bitcoin.networks.regtest }).address;
  for (const count of [10000, 20000]) {
    const transactions = Array.from({ length: count }, (_, index) => {
      const tx = new bitcoin.Transaction();
      const previous = Buffer.alloc(32); previous.writeUInt32LE(index);
      tx.addInput(previous, 0, 0xfffffffd);
      tx.addOutput(Buffer.from('6a0400000000', 'hex'), BigInt(0));
      return { data: tx.toHex(), txid: tx.getId(), hash: tx.getId() };
    });
    const raw = JSON.stringify({ height: 1000000, previousblockhash: '11'.repeat(32), transactions,
      version: 0x20000000, bits: '207fffff', target: '7fffff' + '00'.repeat(29), mintime: 1,
      curtime: Math.floor(Date.now() / 1000), coinbasevalue: 312500000 });
    const templates = new Subject();
    const jobs = new StratumV1JobsService({ blockTemplate$: templates.asObservable() }, undefined, new ConfigService({ NETWORK: 'regtest' }));
    const published = [];
    jobs.newMiningJob$.subscribe(template => published.push(template));
    try {
      templates.next(JSON.parse(raw));
      await Promise.resolve();
      assert.equal(published.length, 1, 'Large template was not published');
      templates.next(JSON.parse(raw));
      await Promise.resolve();
      assert.equal(published.length, 1, 'Same large template was republished');
      const template = published[0];
      if (count === 20000) {
        assert.throws(() => new MiningJob(new ConfigService(), bitcoin.networks.regtest, '1', address, template,
          'synthetic', 1, 0, 4, 8), /insufficient space/);
        result('Synthetic GBT 20000 transactions parses and rejects an overweight mining job', {
          transactions: count, jsonBytes: Buffer.byteLength(raw), merkleBranches: template.merkle_branch.length,
          oversizedTemplateRejected: true, consensusAcceptanceClaimed: false });
        continue;
      }
      const job = new MiningJob(new ConfigService(), bitcoin.networks.regtest, '1', address, template, 'synthetic', 1, 0, 4, 8);
      const header = job.buildHeader(template, 0, 1, '00ff01a5', '80ff01a55a7fe1cd', template.block.timestamp);
      const block = job.buildBlock(template, header, '00ff01a5', '80ff01a55a7fe1cd');
      assert(block.checkTxRoots());
      assert.equal(block.transactions.length, count + 1);
      assert(bytes(bitcoin.Block.fromHex(block.toHex()).toBuffer(true)).equals(header));
      result('Synthetic GBT ' + count + ' transaction parse, fingerprint, Merkle and header validation', {
        transactions: count, jsonBytes: Buffer.byteLength(raw), merkleBranches: template.merkle_branch.length,
        blockWeight: block.weight(), byteSerializationRoundtrip: true, consensusAcceptanceClaimed: false });
    } finally { jobs.onModuleDestroy(); }
  }
}

async function largeMempool() {
  const ecc = require('tiny-secp256k1');
  // Core's regtest default checks the ENTIRE mempool after EVERY transaction.
  // Use the mainnet default for this 10k fixture to avoid quadratic debug work.
  // Consensus/policy validation stays enabled; smaller fixtures keep deep checks.
  const core = await startCore('large-mempool-core', false, undefined, [`-checkmempool=${report.largeMempoolCheckRatio}`]);
  await core.rpc('createwallet', ['audit']);
  const funding = await core.rpc('getnewaddress', ['large-funding', 'bech32'], 'audit');
  await core.rpc('generatetoaddress', [101, funding]);
  const key = randomBytes(32);
  const pubkey = Buffer.from(ecc.pointFromScalar(key));
  const signer = { publicKey: pubkey, sign: hash => Buffer.from(ecc.sign(hash, key)) };
  const script = bitcoin.payments.p2wpkh({ pubkey, network: bitcoin.networks.regtest }).output;
  const count = 10001, value = 100000, outpoints = [];
  for (let offset = 0; offset < count; offset += 2000) {
    const source = (await core.rpc('listunspent', [101, 9999999, [funding]], 'audit'))[0];
    assert(source);
    const tx = new bitcoin.Transaction();
    tx.version = 2;
    tx.addInput(Buffer.from(source.txid, 'hex').reverse(), source.vout, 0xfffffffd);
    const size = Math.min(2000, count - offset);
    for (let i = 0; i < size; i++) tx.addOutput(script, BigInt(value));
    tx.addOutput(bitcoin.address.toOutputScript(funding, bitcoin.networks.regtest), BigInt(Math.round(source.amount * 1e8) - size * value - 100000));
    const signed = await core.rpc('signrawtransactionwithwallet', [tx.toHex()], 'audit');
    assert(signed.complete);
    const txid = await core.rpc('sendrawtransaction', [signed.hex]);
    await core.rpc('generatetoaddress', [1, funding]);
    for (let index = 0; index < size; index++) outpoints.push({ txid, index });
  }
  const txids = [];
  const rejectedTransactions = [];
  const spend = (outpoint, outputValue = 0, outputScript = Buffer.from('6a0400000000', 'hex'), locktime = 0) => {
    const psbt = new bitcoin.Psbt({ network: bitcoin.networks.regtest });
    psbt.setLocktime(locktime);
    psbt.addInput({ hash: outpoint.txid, index: outpoint.index, witnessUtxo: { script, value: BigInt(value) } });
    psbt.addOutput({ script: outputScript, value: BigInt(outputValue) });
    psbt.signInput(0, signer); psbt.finalizeAllInputs();
    return psbt.extractTransaction(true);
  };
  async function rejectTransaction(name, tx, pattern, errorCode) {
    const before = (await core.rpc('getmempoolinfo')).size;
    const preview = (await core.rpc('testmempoolaccept', [[tx.toHex()]]))[0];
    const submission = await rpcRequest(core, 'sendrawtransaction', [tx.toHex()]);
    assert.equal(preview.allowed, false, name + ' passed testmempoolaccept');
    assert.equal(submission.error?.code, errorCode, name + ' was not rejected by sendrawtransaction');
    assert.match(submission.error.message, pattern);
    const after = (await core.rpc('getmempoolinfo')).size;
    assert.equal(before, 0); assert.equal(after, before);
    rejectedTransactions.push({ name, txid: tx.getId(), allowed: preview.allowed,
      rejectReason: preview['reject-reason'], submission, mempoolBefore: before, mempoolAfter: after });
  }
  // Exercise actual acceptance paths with debug checks OFF, before a valid
  // same-txid witness can be cached and hide an invalid-signature test.
  const badSignature = spend(outpoints[0]);
  badSignature.ins[0].witness[0][0] ^= 1;
  await rejectTransaction('invalid-signature', badSignature, /signature|script-verify/i, -26);
  // PSBT refuses overspending before serialization. Mutate a valid transaction
  // and re-sign its new outputs so Core, rather than the fixture, rejects it.
  const overspend = spend(outpoints[0], value - 1000, script);
  overspend.outs[0].value = BigInt(value) + 1n;
  overspend.ins[0].witness[0] = bitcoin.script.signature.encode(signer.sign(overspend.hashForWitnessV0(0,
    bitcoin.payments.p2pkh({ pubkey }).output, BigInt(value), bitcoin.Transaction.SIGHASH_ALL)), bitcoin.Transaction.SIGHASH_ALL);
  await rejectTransaction('overspend', overspend, /in-belowout/i, -26);
  let weight = 0;
  for (let offset = 0; offset < count; offset += 100) {
    const batch = outpoints.slice(offset, offset + 100).map(outpoint => {
      const tx = spend(outpoint);
      weight += tx.weight();
      txids.push(tx.getId());
      return tx.toHex();
    });
    // Keep the batch small enough for Core's RPC worker pool and give event
    // processing time between groups. Every response comes from the daemon.
    for (let index = 0; index < batch.length; index += 4) {
      await Promise.all(batch.slice(index, index + 4).map(hex => core.rpc('sendrawtransaction', [hex])));
    }
    if (offset % 1000 === 0) console.log('PROGRESS: real large mempool ' + Math.min(offset + 100, count) + '/' + count);
  }
  assert.equal((await core.rpc('getmempoolinfo')).size, count);
  await waitFor('Core GBT includes all 10001 independent witness transactions', async () =>
    (await core.rpc('getblocktemplate', [{ rules: ['segwit'] }])).transactions.length === count, 60000);
  const pool = await startPool(core, 'large-mempool-pool', { BITCOIN_RPC_TIMEOUT: '30000' });
  const client = await miner(pool, funding, true);
  const expected = regtestSubsidySatoshis((await core.rpc('getblockcount')) + 1) + count * value;
  const job = (await client.wait(message => message.method === 'mining.notify' &&
    bitcoin.Transaction.fromHex(message.params[2] + client.ex1 + '00'.repeat(8) + message.params[3]).outs[0].value === BigInt(expected))).params;
  const solution = solve(client, job, undefined, true);
  assert.equal((await client.submit(solution.params)).result, true);
  const { decoded, raw } = await accepted(core, solution);
  assert.equal(raw.transactions.length, count + 1);
  assert.equal(raw.transactions[0].outs[0].value, BigInt(expected));
  const actual = new Set(decoded.tx.map(tx => tx.txid));
  for (const txid of txids) assert(actual.has(txid));
  assert.equal((await core.rpc('getmempoolinfo')).size, 0);
  await waitFor('Large candidate persisted and queue drained', async () =>
    (await readBlocks(pool)).some(row => row.hash === solution.hash) &&
    fs.readdirSync(path.join(pool.directory, 'pending-blocks')).filter(file => file.endsWith('.json')).length === 0);
  assert.equal(fs.readdirSync(path.join(pool.directory, 'failed-blocks')).length, 0);
  await rejectTransaction('spent-input', spend(outpoints[0], 0, undefined, 1), /missingorspent|missing.*spent/i, -25);

  // A separate Core validates all bytes with fresh caches, without replaying
  // 10k mempool insertions and their quadratic regtest sanity checks.
  const verifier = await startCore('large-mempool-verifier', false, undefined,
    ['-checkmempool=1', '-checkblockindex=1']);
  const parentHeight = decoded.height - 1;
  for (let height = 1; height <= parentHeight; height++) {
    const hash = await core.rpc('getblockhash', [height]);
    assert.equal(await verifier.rpc('submitblock', [await core.rpc('getblock', [hash, 0])]), null);
  }
  assert.equal(await verifier.rpc('getbestblockhash'), decoded.previousblockhash);
  const rejectedBlocks = [];
  for (const [name, mutate, reason] of [
    ['merkle-root', block => { block.merkleRoot[0] ^= 1; }, 'bad-txnmrklroot'],
    ['coinbase-reward', block => { block.transactions[0].outs[0].value++; }, 'bad-cb-amount'],
    ['witness-commitment', block => {
      const commitment = block.transactions[0].outs.find(output => bytes(output.script.subarray(0, 6)).equals(Buffer.from('6a24aa21a9ed', 'hex')));
      assert(commitment); commitment.script[6] ^= 1;
    }, 'bad-witness-merkle-match'],
  ]) {
    const block = bitcoin.Block.fromHex(raw.toHex());
    mutate(block);
    if (name !== 'merkle-root') block.merkleRoot = bitcoin.Block.calculateMerkleRoot(block.transactions);
    const result = await verifier.rpc('getblocktemplate', [{ mode: 'proposal', data: block.toHex(), rules: ['segwit'] }]);
    assert.equal(result, reason, name + ' was not rejected by strict Core');
    rejectedBlocks.push({ name, result });
  }
  const acceptance = await rpcRequest(verifier, 'submitblock', [raw.toHex()]);
  assert.equal(acceptance.httpStatus, 200); assert.equal(acceptance.error, null); assert.equal(acceptance.result, null);
  const independentlyDecoded = await accepted(verifier, solution);
  assert(bytes(independentlyDecoded.raw.toBuffer()).equals(bytes(raw.toBuffer())));
  const verifyChainResult = await verifier.rpc('verifychain', [4, 0]);
  assert.equal(verifyChainResult, true);
  const [primaryUtxo, independentUtxo] = await Promise.all([core.rpc('gettxoutsetinfo', ['muhash']),
    verifier.rpc('gettxoutsetinfo', ['muhash'])]);
  assert.equal(primaryUtxo.muhash, independentUtxo.muhash);
  assert.equal(primaryUtxo.bestblock, solution.hash); assert.equal(independentUtxo.bestblock, solution.hash);
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  const expectedTxidsSha256 = digest([...txids].sort().join(''));
  const minedTxidsSha256 = digest(raw.transactions.slice(1).map(tx => tx.getId()).sort().join(''));
  assert.equal(expectedTxidsSha256, minedTxidsSha256);
  const setting = (node, name) => Number(node.info.child.spawnargs.find(arg => arg.startsWith(name + '=')).split('=')[1]);
  result('Real Core accepts 10001 mempool transactions through production Stratum and durable submit queue', {
    transactionCount: count + 1, payloadTransactions: count, transactionWeight: weight, blockWeight: raw.weight(),
    coreMempoolCheckRatio: setting(core, '-checkmempool'), expectedTxidsSha256, minedTxidsSha256,
    rejectedTransactions, rejectedBlocks,
    strictValidation: { primaryPid: core.info.child.pid, verifierPid: verifier.info.child.pid,
      checkMempool: setting(verifier, '-checkmempool'), checkBlockIndex: setting(verifier, '-checkblockindex'),
      seededBlocks: parentHeight, acceptance,
      blockHash: independentlyDecoded.decoded.hash, activeChainHash: await verifier.rpc('getblockhash', [decoded.height]),
      height: independentlyDecoded.decoded.height, confirmations: independentlyDecoded.decoded.confirmations,
      headerHex: bytes(independentlyDecoded.raw.toBuffer(true)).toString('hex'),
      transactionCount: independentlyDecoded.raw.transactions.length,
      primaryBlockSha256: digest(raw.toBuffer()), independentBlockSha256: digest(independentlyDecoded.raw.toBuffer()),
      verifyChainResult, checkLevel: 4, checkBlocks: 0, primaryUtxo, independentUtxo },
    coinbaseValueSatoshis: expected, blockHash: solution.hash, height: decoded.height,
    pendingCandidates: 0, failedCandidates: 0, remainingMempool: 0 });
  client.socket.destroy();
}
async function main() {
  try {
    assert(fs.existsSync(path.join(root, 'dist/main.js')), 'Build the production server first');
    const core = await startCore('reward-core');
    report.coreVersion = (await core.rpc('getnetworkinfo')).subversion;
    const { funding } = await rewardAndSidechain(core);
    await wrongNetwork(core);
    await crashBeforeRpc(core, funding);
    await cookieRestart();
    await fastFallback();
    if (stress) {
      await minerLifecycle(core, funding);
      await syntheticGbt();
      await largeMempool();
    }
    assert.equal(report.cases.length, report.expectedCases, 'Production regression cases are incomplete');
    assert(report.cases.every(item => item.status === 'passed'), 'Production regression contains a finding');
    report.finalProvenance = captureProvenance();
    assert.equal(report.provenance.source.sha256, report.finalProvenance.source.sha256, 'Sources changed during audit');
    assert.equal(report.provenance.build.sha256, report.finalProvenance.build.sha256, 'Build changed during audit');
    report.status = report.findings.length ? 'completed-with-findings' : 'passed';
  } catch (error) {
    report.status = 'failed';
    report.error = { message: error.message, stack: error.stack };
    console.error(error);
    for (const info of processes) if (info.label.startsWith('Pool')) console.error(info.label + '\n' + info.log.slice(-4000));
    process.exitCode = 1;
  } finally {
    try {
      sockets.forEach(socket => socket.destroy());
      for (const service of services) await service.onModuleDestroy();
      for (const info of [...processes].reverse()) await stop(info);
      const resolved = path.resolve(directory);
      assert(resolved.startsWith(path.resolve(os.tmpdir()) + path.sep));
      assert(path.basename(resolved).startsWith('solo-pool-production-audit-'));
      fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      report.cleanupCompleted = true;
      console.log('CLEANUP: isolated audit processes stopped and temporary regtest data removed');
    } catch (error) {
      report.status = 'failed'; report.cleanupError = error.message; process.exitCode = 1;
    }
    report.completedAt = new Date().toISOString();
    save();
    if (report.status === 'completed-with-findings') process.exitCode = 2;
  }
}
main();
