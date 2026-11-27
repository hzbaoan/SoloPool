// Exercise the compiled P2P client against an owned Bitcoin Core regtest daemon.
// Transport/recovery retains normal regtest policy. A separately labelled
// in-process combination case selects mainnet fast policy over real regtest
// wire/consensus, matching the .NET test harness without a production bypass.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const EXPECTED_CASES = ['handshake', 'header', 'zmq-before-restart', 'core-restart',
  'reconnected-header', 'zmq-after-restart', 'fast-job-combination', 'abort'];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const sha256 = bytes => createHash('sha256').update(bytes).digest();
const sha256d = bytes => sha256(sha256(bytes));

function findExecutable(executable) {
  const candidates = [executable];
  if (!path.isAbsolute(executable) && !executable.includes('/') && !executable.includes('\\')) {
    for (const folder of (process.env.PATH || '').split(path.delimiter)) {
      candidates.push(path.join(folder, executable));
      if (process.platform === 'win32' && !path.extname(executable)) candidates.push(path.join(folder, executable + '.exe'));
    }
  }
  return candidates.find(candidate => fs.existsSync(candidate) && fs.statSync(candidate).isFile());
}

function parseOptions(args) {
  const installed = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Bitcoin', 'daemon', 'bitcoind.exe');
  const options = {
    output: path.join(ROOT, 'artifacts', 'p2p-regtest.json'),
    executable: process.env.BITCOIND_PATH || (process.platform === 'win32' && fs.existsSync(installed) ? installed : 'bitcoind'),
  };
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--output' || args[index] === '--bitcoind') {
      const flag = args[index];
      const value = args[++index];
      assert(value && !value.startsWith('--'), flag + ' requires a value');
      options[flag === '--output' ? 'output' : 'executable'] = value;
    } else if (args[index] === '--help' || args[index] === '-h') options.help = true;
    else throw new Error('Unknown argument: ' + args[index]);
  }
  options.output = path.resolve(ROOT, options.output);
  return options;
}

async function bounded(task, milliseconds, label) {
  let timer;
  try {
    return await Promise.race([task, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Timed out: ' + label)), milliseconds);
    })]);
  } finally { clearTimeout(timer); }
}

async function main(options) {
  if (options.help) {
    console.log('node scripts/p2p-regtest.cjs [--output artifacts/p2p-regtest.json] [--bitcoind PATH]');
    return;
  }
  const report = {
    schemaVersion: 2, status: 'running', startedAt: new Date().toISOString(),
    node: process.version, executable: options.executable, expectedCases: EXPECTED_CASES,
    cases: [], peerEvents: [], ownedProcesses: [], cleanupCompleted: false,
    scope: 'Real Core transport/hashblock recovery plus controlled mainnet fast policy on regtest; no live-mainnet claim',
  };
  let directory, core, rpcService, p2pService, peerTask, peerError;
  let serviceIdentity;
  const lifetime = new AbortController();
  const allocatedPorts = new Set();
  const subscriptions = [];
  const headers = [];
  const children = [];
  const wireEvents = [];
  const zmqRefreshes = [];
  const submissions = [];
  report.wireEvents = wireEvents;
  report.zmqRefreshes = zmqRefreshes;
  let observer, observerReading, observerError, observerClosed = false, interruption;
  const onInterrupt = signal => {
    interruption = new Error('Interrupted by ' + signal);
    lifetime.abort();
  };
  const onSigint = () => onInterrupt('SIGINT');
  const onSigterm = () => onInterrupt('SIGTERM');
  process.once('SIGINT', onSigint);
  process.once('SIGTERM', onSigterm);
  function save() {
    fs.mkdirSync(path.dirname(options.output), { recursive: true });
    const temporary = options.output + '.' + process.pid + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify(report, null, 2) + '\n');
    fs.renameSync(temporary, options.output);
  }
  function record(id, evidence) {
    assert(EXPECTED_CASES.includes(id), 'Unexpected case: ' + id);
    assert(!report.cases.some(item => item.id === id), 'Repeated case: ' + id);
    report.cases.push({ id, status: 'passed', completedAt: new Date().toISOString(), evidence });
    save();
    console.log('PASS: P2P ' + id);
  }
  async function waitFor(label, check, timeoutMs = 25000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (interruption) throw interruption;
      if (peerError) throw peerError;
      if (observerError) throw observerError;
      const value = await check();
      if (value) return value;
      await sleep(40);
    }
    throw new Error('Timed out: ' + label);
  }
  async function port() {
    for (;;) {
      const server = net.createServer();
      const value = await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolve(server.address().port));
      });
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      if (!allocatedPorts.has(value)) { allocatedPorts.add(value); return value; }
    }
  }
  async function rpc(method, params = [], wallet) {
    const auth = fs.readFileSync(path.join(directory, 'regtest', '.cookie'), 'utf8').trim();
    const id = ++core.sequence;
    const payload = JSON.stringify({ jsonrpc: '1.0', id, method, params });
    return new Promise((resolve, reject) => {
      const request = http.request({ host: '127.0.0.1', port: core.rpcPort,
        path: wallet ? '/wallet/' + encodeURIComponent(wallet) : '/', method: 'POST', auth,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
      }, response => {
        const chunks = [];
        response.on('error', reject);
        response.on('data', bytes => chunks.push(bytes));
        response.on('end', () => {
          try {
            const receipt = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (method === 'submitblock') submissions.push({
              blockHash: sha256d(Buffer.from(params[0], 'hex').subarray(0, 80)).reverse().toString('hex'),
              httpStatus: response.statusCode, result: receipt.result, error: receipt.error,
              completed: true, completedAt: new Date().toISOString(),
            });
            if (response.statusCode !== 200 || receipt.error) {
              throw new Error(method + ': ' + JSON.stringify(receipt.error || response.statusCode));
            }
            assert.equal(receipt.id, id, 'Harness RPC response ID');
            resolve(receipt.result);
          } catch (error) { reject(error); }
        });
      });
      request.setTimeout(5000, () => request.destroy(new Error(method + ' RPC timeout')));
      request.on('error', reject);
      request.end(payload);
    });
  }
  async function startCore() {
    const child = spawn(options.executable, [
      '-regtest', '-server=1', '-datadir=' + directory, '-listen=1',
      '-bind=127.0.0.1', '-port=' + core.p2pPort, '-rpcbind=127.0.0.1',
      '-rpcallowip=127.0.0.1', '-rpcport=' + core.rpcPort, '-connect=0',
      '-dnsseed=0', '-discover=0', '-dbcache=32', '-par=1', '-printtoconsole=1',
      '-fallbackfee=0.00001',
      '-zmqpubhashblock=' + core.hashblockUrl,
    ], { cwd: ROOT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const info = { child, output: '', error: null };
    info.finished = new Promise(resolve => {
      child.once('exit', (code, signal) => { info.exitCode = code; info.signal = signal; resolve(); });
      child.once('error', error => { info.error = error; resolve(); });
    });
    children.push(info);
    core.info = info;
    const capture = bytes => { info.output = (info.output + bytes).slice(-18000); };
    child.stdout.on('data', capture); child.stderr.on('data', capture);
    report.ownedProcesses.push({ pid: child.pid, executable: options.executable, generation: children.length,
      dataDirectory: directory, startedAt: new Date().toISOString() });
    await waitFor('owned Core RPC startup', async () => {
      if (info.error) throw info.error;
      assert(child.exitCode === null && child.signalCode === null, 'Core exited: ' + info.output);
      try { return (await rpc('getblockchaininfo')).chain === 'regtest'; } catch { return false; }
    });
  }
  async function stopCore() {
    const info = core?.info;
    if (!info || info.error || info.child.exitCode !== null || info.child.signalCode !== null) return;
    await rpc('stop');
    await bounded(info.finished, 15000, 'owned Core RPC stop');
    assert.equal(info.child.exitCode, 0, 'Core must stop cleanly through RPC');
  }
  async function verifyHeader(hash, expectedHeight, parent) {
    const announcement = await waitFor('Core header ' + hash, () => headers.find(item => item.blockHash === hash));
    const encoded = await rpc('getblockheader', [hash, false]);
    const decoded = await rpc('getblockheader', [hash, true]);
    assert.equal(announcement.header.toString('hex'), encoded);
    assert.equal(announcement.blockHash, sha256d(Buffer.from(encoded, 'hex')).reverse().toString('hex'));
    assert.equal(announcement.previousBlockHash, parent);
    assert.equal(announcement.height, expectedHeight);
    assert.equal(decoded.height, expectedHeight);
    assert(decoded.confirmations > 0);
    assert.equal(await rpc('getblockhash', [expectedHeight]), hash);
    const bits = announcement.header.readUInt32LE(72);
    const exponent = bits >>> 24;
    const coefficient = BigInt(bits & 0x007fffff);
    const target = exponent <= 3 ? coefficient >> BigInt(8 * (3 - exponent)) : coefficient << BigInt(8 * (exponent - 3));
    assert(!(bits & 0x00800000) && target > 0n && target < (1n << 256n));
    assert(BigInt('0x' + hash) <= target, 'Independent SHA256d and compact-target check');
    assert.equal(announcement.peer, core.endpoint);
    assert.equal(announcement.signal.aborted, false);
    return { hash, parent, height: decoded.height, confirmations: decoded.confirmations,
      header: encoded, inferredHeight: announcement.height, bits: bits.toString(16),
      exactCoreHeader: true, proofOfWork: true, activeChain: true };
  }
  async function verifyZmq(hash, checkpoint) {
    await waitFor('ZMQ hashblock triggers a real GBT refresh for ' + hash, () =>
      wireEvents.some(event => event.hash === hash && event.topic === 'hashblock' && event.bytes === 32) &&
      zmqRefreshes.slice(checkpoint).some(refresh => refresh.previousBlockHash === hash));
    const event = wireEvents.find(item => item.hash === hash && item.topic === 'hashblock');
    const refresh = zmqRefreshes.slice(checkpoint).find(item => item.previousBlockHash === hash);
    assert.equal(event.bytes, 32);
    assert.equal(event.sequenceFrameBytes, 4);
    assert(wireEvents.every(item => item.topic === 'hashblock'), 'Only hashblock may satisfy the block-event gate');
    return { wire: event, refresh, actualCoreRpc: true, longpollCannotSatisfyZmqAssertion: true };
  }
  try {
    save();
    assert(fs.existsSync(path.join(ROOT, 'dist', 'main.js')), 'Build the production server first');
    require('reflect-metadata');
    const { ConfigService } = require('@nestjs/config');
    const { captureProvenance } = require('./regtest.cjs');
    const { BitcoinRpcService } = require('../dist/services/bitcoin-rpc.service.js');
    const { BitcoinP2pFastService } = require('../dist/services/bitcoin-p2p-fast.service.js');
    const { Subscriber } = require('zeromq');
    report.provenance = captureProvenance();
    const binary = findExecutable(options.executable);
    // Core's network RPC records the actual daemon version, while an explicit
    // binary path also binds this run to its exact executable bytes.
    assert(binary, 'Use --bitcoind or BITCOIND_PATH with an existing absolute executable path');
    report.executableResolved = path.resolve(binary);
    report.executableSha256 = sha256(fs.readFileSync(binary)).toString('hex');
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'solo-pool-p2p-regtest-'));
    core = { rpcPort: await port(), p2pPort: await port(), sequence: 0 };
    core.hashblockUrl = 'tcp://127.0.0.1:' + await port();
    core.endpoint = '127.0.0.1:' + core.p2pPort;
    report.endpoint = core.endpoint;
    await startCore();
    report.coreVersion = (await rpc('getnetworkinfo')).subversion;
    await rpc('createwallet', ['p2p-regtest']);
    const payout = await rpc('getnewaddress', ['p2p-regtest', 'bech32'], 'p2p-regtest');
    // Leave Core out of IBD before asking it to announce subsequent blocks.
    await rpc('generatetoaddress', [1, payout]);
    const initialTip = await rpc('getbestblockhash');
    const config = new ConfigService({ NETWORK: 'regtest', BITCOIN_RPC_URL: 'http://127.0.0.1',
      BITCOIN_RPC_PORT: String(core.rpcPort), BITCOIN_RPC_COOKIEFILE: path.join(directory, 'regtest', '.cookie'),
      BITCOIN_RPC_TIMEOUT: '2000', BITCOIN_LONGPOLL_TIMEOUT_MS: '10000',
      BITCOIN_ZMQ_HASHBLOCK_URL: core.hashblockUrl, BITCOIN_GBT_EVENT_MIN_INTERVAL_MS: '25' });
    observer = new Subscriber();
    observer.connect(core.hashblockUrl);
    observer.subscribe('hashblock');
    observerReading = (async () => {
      try {
        for await (const [topic, payload, sequence] of observer) {
          if (topic.toString() === 'hashblock' && payload.length === 32 && sequence?.length === 4) wireEvents.push({
            at: new Date().toISOString(), topic: 'hashblock', bytes: payload.length,
            hash: payload.toString('hex'),
            sequenceFrameBytes: sequence?.length,
          });
        }
      } catch (error) { if (!observerClosed) observerError = error; }
    })();
    rpcService = new BitcoinRpcService(config);
    // Every recovery assertion below must be satisfied by hashblock itself.
    rpcService.runLongpoll = async () => {};
    const actualRefresh = rpcService.refreshBlockTemplate.bind(rpcService);
    rpcService.refreshBlockTemplate = async reason => {
      const template = await actualRefresh(reason);
      if (reason === 'ZMQ hashblock') zmqRefreshes.push({ at: new Date().toISOString(),
        reason, previousBlockHash: template?.previousblockhash });
      return template;
    };
    await rpcService.onModuleInit();
    p2pService = new BitcoinP2pFastService(config, rpcService);
    serviceIdentity = p2pService;
    p2pService.setLocalTip(initialTip, 1);
    p2pService.setAuthoritativeTip(initialTip, 1);
    subscriptions.push(p2pService.events$.subscribe(event => {
      report.peerEvents.push({ at: new Date().toISOString(), ...event });
    }));
    subscriptions.push(p2pService.announcements$.subscribe(announcement => headers.push(announcement)));
    peerTask = p2pService.runPeer(core.endpoint, lifetime.signal).catch(error => { peerError = error; });
    await waitFor('P2P version/verack', () => report.peerEvents.some(item => item.state === 'connected'));
    const peers = await waitFor('Core sees the compiled SoloPool client', async () => {
      const found = (await rpc('getpeerinfo')).filter(peer => peer.subver === '/solo-pool:1.0/');
      return found.length === 1 && found[0].version >= 70016 ? found : false;
    });
    record('handshake', { endpoint: core.endpoint, corePeer: { id: peers[0].id,
      subver: peers[0].subver, version: peers[0].version, inbound: peers[0].inbound,
      transport: peers[0].transport_protocol_type }, compiledService: true, network: 'regtest' });
    // ZMQ subscription propagation is asynchronous; neither observation socket
    // is reconstructed during the subsequent Core restart.
    await sleep(250);
    const beforeFirstZmq = zmqRefreshes.length;
    const firstHash = (await rpc('generatetoaddress', [1, payout]))[0];
    record('header', await verifyHeader(firstHash, 2, initialTip));
    record('zmq-before-restart', await verifyZmq(firstHash, beforeFirstZmq));
    const firstAnnouncement = headers.find(item => item.blockHash === firstHash);
    p2pService.setLocalTip(firstHash, 2);
    p2pService.setAuthoritativeTip(firstHash, 2);
    const firstPid = core.info.child.pid;
    const cookieBefore = fs.readFileSync(path.join(directory, 'regtest', '.cookie'), 'utf8');
    const connectedBefore = report.peerEvents.filter(item => item.state === 'connected').length;
    await stopCore();
    await waitFor('Old P2P session is invalidated', () => firstAnnouncement.signal.aborted);
    assert(report.peerEvents.some(item => item.state === 'failed'), 'Disconnect must be observable');
    await startCore();
    assert.notEqual(core.info.child.pid, firstPid);
    const cookieAfter = fs.readFileSync(path.join(directory, 'regtest', '.cookie'), 'utf8');
    assert.notEqual(cookieAfter, cookieBefore, 'The real Core restart must rotate its RPC cookie');
    assert.equal(await rpc('getbestblockhash'), firstHash, 'Core data must survive restart');
    await waitFor('Same client automatically reconnects', () =>
      report.peerEvents.filter(item => item.state === 'connected').length > connectedBefore, 35000);
    assert.equal(p2pService, serviceIdentity, 'No service reconstruction may hide failed reconnection');
    const peersAfter = await waitFor('Core sees reconnected SoloPool client', async () => {
      const found = (await rpc('getpeerinfo')).filter(peer => peer.subver === '/solo-pool:1.0/');
      return found.length === 1 ? found : false;
    });
    record('core-restart', { oldPid: firstPid, newPid: core.info.child.pid,
      cookieRotated: true, sameDataDirectory: true, sameServiceInstance: true,
      oldSessionAborted: firstAnnouncement.signal.aborted, connectedSessions:
        report.peerEvents.filter(item => item.state === 'connected').length, corePeerId: peersAfter[0].id });
    const beforeRestartedZmq = zmqRefreshes.length;
    const secondHash = (await rpc('generatetoaddress', [1, payout]))[0];
    record('reconnected-header', await verifyHeader(secondHash, 3, firstHash));
    record('zmq-after-restart', await verifyZmq(secondHash, beforeRestartedZmq));
    const { runFastJobCombination } = require('./p2p-fast-combination.cjs');
    record('fast-job-combination', await runFastJobCombination({
      rpc, rpcService, endpoint: core.endpoint, payout, submissions, signal: lifetime.signal,
    }));
    const stopStarted = Date.now();
    lifetime.abort();
    await bounded(peerTask, 2500, 'P2P cancellation');
    assert(!peerError, peerError?.message);
    assert(headers.every(item => item.signal.aborted), 'All terminated-session announcements must be invalidated');
    await waitFor('Core sees SoloPool socket close', async () =>
      !(await rpc('getpeerinfo')).some(peer => peer.subver === '/solo-pool:1.0/'), 5000);
    record('abort', { elapsedMs: Date.now() - stopStarted, allSessionSignalsAborted: true,
      remainingCoreSoloPoolPeers: 0, runPeerSettled: true });
    assert.deepEqual(report.cases.map(item => item.id), EXPECTED_CASES);
    if (interruption) throw interruption;
    report.finalProvenance = captureProvenance();
    assert.equal(report.finalProvenance.source.sha256, report.provenance.source.sha256, 'Sources changed during P2P validation');
    assert.equal(report.finalProvenance.build.sha256, report.provenance.build.sha256, 'Build changed during P2P validation');
    report.status = 'awaiting-cleanup';
  } catch (error) {
    report.status = 'failed'; report.error = { message: error.message, stack: error.stack };
    process.exitCode = 1;
    console.error(error);
    for (const info of children) console.error(info.output.slice(-6000));
  } finally {
    try {
      lifetime.abort();
      p2pService?.onModuleDestroy();
      if (peerTask) await bounded(peerTask, 5000, 'P2P cleanup');
      rpcService?.onModuleDestroy();
      observerClosed = true;
      observer?.close();
      if (observerReading) await bounded(observerReading, 3000, 'ZMQ observer cleanup');
      subscriptions.forEach(subscription => subscription.unsubscribe());
      if (core?.info && !core.info.error && core.info.child.exitCode === null && core.info.child.signalCode === null) {
        try { await stopCore(); } catch { /* The owned PID fallback below remains bounded. */ }
      }
      for (const info of children) {
        if (!info.error && info.child.exitCode === null && info.child.signalCode === null) {
          info.child.kill('SIGKILL');
          await bounded(info.finished, 5000, 'owned Core process cleanup');
        }
        const entry = report.ownedProcesses.find(item => item.pid === info.child.pid);
        if (entry) Object.assign(entry, { exited: true, exitCode: info.child.exitCode, signal: info.child.signalCode });
      }
      if (directory) {
        const target = path.resolve(directory);
        assert(path.dirname(target) === path.resolve(os.tmpdir()) && path.basename(target).startsWith('solo-pool-p2p-regtest-'));
        fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      }
      report.cleanupCompleted = true;
      if (report.status === 'awaiting-cleanup') report.status = 'passed';
    } catch (error) {
      report.status = 'failed'; report.cleanupError = error.message; process.exitCode = 1;
    }
    report.completedAt = new Date().toISOString();
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
    save();
    console.log('REPORT: ' + options.output);
  }
}

module.exports = { parseOptions, findExecutable, EXPECTED_CASES };
if (require.main === module) {
  Promise.resolve().then(() => main(parseOptions(process.argv.slice(2)))).catch(error => {
    console.error(error); process.exitCode = 1;
  });
}
