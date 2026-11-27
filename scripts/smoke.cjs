const { bytes, satoshis } = require('./bitcoin-data.cjs');
// Full process integration with a deterministic local RPC double; no live funds.
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const bitcoin = require('bitcoinjs-lib');

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}
async function freePort() {
  const server = net.createServer();
  const port = await listen(server);
  await new Promise(resolve => server.close(resolve));
  return port;
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function miner(port) {
  const socket = net.connect(port, '127.0.0.1');
  const messages = [];
  let buffer = '';
  socket.on('error', () => {});
  socket.on('data', chunk => {
    buffer += chunk.toString();
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (line) messages.push(JSON.parse(line));
    }
  });
  return {
    socket,
    send(message) { socket.write(JSON.stringify(message) + '\n'); },
    async wait(predicate) {
      for (let i = 0; i < 300; i++) {
        const index = messages.findIndex(predicate);
        if (index >= 0) return messages.splice(index, 1)[0];
        if (socket.destroyed) throw new Error('Miner connection closed before response');
        await sleep(50);
      }
      throw new Error('Timed out waiting for Stratum response');
    },
  };
}

async function main() {
  const directory = mkdtempSync(join(tmpdir(), 'solo-pool-smoke-'));
  const managementUuid = randomUUID();
  const payout = bitcoin.payments.p2wpkh({ hash: Buffer.alloc(20, 7), network: bitcoin.networks.regtest });
  const prevHash = '11'.repeat(32);
  let submitted = 0;
  let lastBlock;
  const rpc = http.createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const call = JSON.parse(body);
    let result;
    switch (call.method) {
      case 'getblockchaininfo': result = { chain: 'regtest', blocks: 0, headers: 0, bestblockhash: prevHash, initialblockdownload: false }; break;
      case 'getblockhash': result = '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206'; break;
      case 'getblockheader': result = { hash: call.params[0], height: 1, confirmations: 1 }; break;
      case 'getmininginfo': result = { blocks: 0, difficulty: 4.656542373906925e-10, networkhashps: 1, chain: 'regtest', pooledtx: 0, warnings: '' }; break;
      case 'getblocktemplate': result = {
        version: 0x20000000, previousblockhash: prevHash, transactions: [],
        coinbaseaux: {}, coinbasevalue: 5000000000, longpollid: 'smoke',
        target: '7fffff' + '00'.repeat(29), mintime: Math.floor(Date.now() / 1000) - 1,
        mutable: ['time', 'transactions', 'prevblock'], noncerange: '00000000ffffffff',
        sigoplimit: 80000, sizelimit: 4000000, weightlimit: 4000000,
        curtime: Math.floor(Date.now() / 1000), bits: '207fffff', height: 1,
      }; break;
      case 'submitblock': {
        const hex = Array.isArray(call.params) ? call.params[0] : call.params.hexdata;
        lastBlock = bitcoin.Block.fromHex(hex);
        submitted++;
        result = null;
        break;
      }
      default:
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ id: call.id, result: null, error: { code: -32601, message: call.method } }));
        return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ id: call.id, result, error: null }));
  });
  let child;
  let output = '';
  const miners = [];
  try {
    const rpcPort = await listen(rpc);
    const apiPort = await freePort();
    const stratumPort = await freePort();
    child = spawn(process.execPath, [resolve('dist/main.js')], {
      cwd: resolve('.'), windowsHide: true,
      env: { ...process.env, API_HOST: '127.0.0.1', API_PORT: String(apiPort),
        STRATUM_PORT: String(stratumPort), NETWORK: 'regtest',
        STRATUM_PUBLIC_URL: 'stratum+tcp://mine.example.com:4333',
        BITCOIN_RPC_URL: 'http://127.0.0.1', BITCOIN_RPC_PORT: String(rpcPort),
        BITCOIN_RPC_USER: 'smoke', BITCOIN_RPC_PASSWORD: 'smoke',
        BITCOIN_RPC_COOKIEFILE: '', BITCOIN_RPC_TIMEOUT: '1000', BITCOIN_ZMQ_HOST: '',
        DATABASE_PATH: join(directory, 'nested', 'pool.sqlite'),
        P2P_FAST_PEER_UUID: managementUuid, P2P_FAST_DATA_DIR: join(directory, 'nested'),
        BITCOIN_P2P_FAST_PEERS: '', BITCOIN_P2P_FAST_PEER: '',
        // Undocumented P2P settings do not override fixed connection timings.
        BITCOIN_P2P_FAST_MAX_PEERS: 'ignored', BITCOIN_P2P_FAST_CONNECT_TIMEOUT_MS: 'ignored',
        BITCOIN_P2P_FAST_RECONNECT_DELAY_MS: 'ignored', BITCOIN_P2P_FAST_PING_INTERVAL_MS: 'ignored',
        DIFFICULTY_DEFAULT: '0.00001', DIFFICULTY_MIN: '0.00001', DIFFICULTY_MAX: '1',
        EXTRANONCE2_BYTES: '4',
        POOL_IDENTIFIER: 'Solo-Smoke',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', data => { output += data; });
    child.stderr.on('data', data => { output += data; });
    const origin = `http://127.0.0.1:${apiPort}`;
    let ready = false;
    for (let i = 0; i < 500; i++) {
      if (child.exitCode != null) throw new Error(`Pool exited: ${output}`);
      try {
        const response = await fetch(`${origin}/api/info`);
        if (response.ok) { ready = true; break; }
      } catch {}
      await sleep(50);
    }
    assert(ready, 'API did not start');
    const dashboard = await fetch(`${origin}/`);
    assert.equal(dashboard.status, 200, 'Build UI before running smoke');
    const html = await dashboard.text();
    assert(html.includes('<title>Solo Pool</title>'));
    assert(html.includes('assets/brand/solo-pool.svg'));
    const logo = await fetch(`${origin}/assets/brand/solo-pool.svg`);
    assert.equal(logo.status, 200);
    assert(logo.headers.get('content-type').includes('image/svg+xml'));
    assert((await logo.text()).includes('Solo Pool'));
    assert.deepEqual(await (await fetch(`${origin}/api/config`)).json(), {
      name: 'Solo Pool', network: 'regtest', stratumPort,
      stratumPublicUrl: 'stratum+tcp://mine.example.com:4333',
    });
    assert.equal((await fetch(`${origin}/app/${payout.address}/smoke/1`)).status, 200);
    for (const path of ['/api/missing', '/api/address/settings', '/settings', '/missing.js', '/.env']) {
      assert.equal((await fetch(origin + path)).status, 404, path);
    }
    assert.equal((await (await fetch(`${origin}/api/network`)).json()).blocks, 0);
    assert.equal((await fetch(`${origin}/api/p2p-fast/peers`)).status, 401);
    const entry = await fetch(`${origin}/${managementUuid}`, { redirect: 'manual' });
    assert.equal(entry.status, 302);
    const cookie = entry.headers.get('set-cookie').split(';')[0];
    assert.equal(entry.headers.get('location'), '/p2p-fast-peers');
    const managementPage = await fetch(`${origin}/p2p-fast-peers`, { headers: { cookie } });
    assert.equal(managementPage.status, 200);
    const managementHtml = await managementPage.text();
    assert(managementHtml.includes('P2P Fast Peers - Solo Pool'));
    const csrfToken = managementHtml.match(/name="p2p-csrf-token" content="([0-9a-f]{64})"/)?.[1];
    assert(csrfToken, 'Management page must provide a CSRF token');
    const autoSettings = { enabled: false, targetPeers: 30, inactiveHours: 24, enableIpv6: false, fixedInactiveHours: 12 };
    const updated = await fetch(`${origin}/api/p2p-fast/auto`, {
      method: 'PUT', headers: { cookie, origin: 'null', 'X-P2P-CSRF-Token': csrfToken,
        'Content-Type': 'application/json' }, body: JSON.stringify(autoSettings),
    });
    assert.equal(updated.status, 200);
    assert.deepEqual((await updated.json()).settings, autoSettings);
    assert.deepEqual(JSON.parse(readFileSync(join(directory, 'nested', 'p2p-fast-auto.json'), 'utf8')).settings, autoSettings);
    let client;
    for (let i = 0; i < 300; i++) {
      client = miner(stratumPort);
      try { await once(client.socket, 'connect'); break; }
      catch { client.socket.destroy(); client = null; await sleep(50); }
    }
    assert(client, 'Stratum listener did not start');
    miners.push(client);
    // Send several lines in one TCP packet to exercise ordered framing.
    client.socket.write([
      { id: 1, method: 'mining.subscribe', params: ['solo-smoke/1.0'] },
      { id: 2, method: 'mining.suggest_difficulty', params: [0.00001] },
      { id: 3, method: 'mining.authorize', params: [`${payout.address}.smoke`, 'x'] },
    ].map(JSON.stringify).join('\n') + '\n');
    const subscription = await client.wait(message => message.id === 1);
    assert.equal((await client.wait(message => message.id === 3)).result, true);
    const job = (await client.wait(message => message.method === 'mining.notify')).params;
    const extraNonce1 = subscription.result[1];
    const extraNonce2 = '00000000';
    const coinbase = Buffer.from(job[2] + extraNonce1 + extraNonce2 + job[3], 'hex');
    const tx = bitcoin.Transaction.fromBuffer(coinbase);
    const payouts = tx.outs.filter(output => output.value > 0);
    assert.equal(payouts.length, 1);
    assert.equal(payouts[0].value, BigInt(5000000000));
    assert(bytes(payouts[0].script).equals(bytes(payout.output)));
    let merkle = bitcoin.crypto.hash256(coinbase);
    for (const branch of job[4]) merkle = bitcoin.crypto.hash256(Buffer.concat([merkle, Buffer.from(branch, 'hex')]));
    const header = Buffer.alloc(80);
    header.writeUInt32LE(parseInt(job[5], 16), 0);
    Buffer.from(job[1], 'hex').swap32().copy(header, 4);
    header.set(merkle, 36);
    header.writeUInt32LE(parseInt(job[7], 16), 68);
    header.writeUInt32LE(parseInt(job[6], 16), 72);
    // Regtest's network target is easier than the minimum accepted share target.
    // Mine work that satisfies both, so this also verifies successful share accounting.
    const networkTarget = bitcoin.Block.calculateTarget(parseInt(job[6], 16));
    const shareTarget = Buffer.from(((0xffffn << 208n) * 100000n).toString(16).padStart(64, '0'), 'hex');
    const target = Buffer.compare(networkTarget, shareTarget) < 0 ? networkTarget : shareTarget;
    let nonce = 0;
    for (; nonce < 5000000; nonce++) {
      header.writeUInt32LE(nonce, 76);
      if (Buffer.compare(Buffer.from(bitcoin.crypto.hash256(header)).reverse(), target) <= 0) break;
    }
    assert(nonce < 5000000, 'Failed to find regtest candidate meeting the assigned share target');
    const submission = { id: 4, method: 'mining.submit', params: [
      `${payout.address}.smoke`, job[0], extraNonce2, job[7], nonce.toString(16).padStart(8, '0'),
    ] };
    client.send(submission);
    assert.equal((await client.wait(message => message.id === 4)).result, true);
    assert.equal(submitted, 1);
    assert(bytes(lastBlock.toBuffer(true)).equals(header), 'Submitted header differs from miner work');
    assert(lastBlock.checkProofOfWork(), 'Candidate does not meet compact target');
    assert(lastBlock.checkTxRoots(), 'Coinbase/Merkle/witness commitment mismatch');
    client.send({ ...submission, id: 5 });
    const duplicate = await client.wait(message => message.id === 5);
    assert(duplicate.error, 'Duplicate share was accepted');
    assert.equal(submitted, 1, 'Duplicate block reached RPC');
    console.log('PASS: fresh DB, integrated UI/API, UUID P2P management and persistence, height-zero RPC, ordered Stratum handshake, full solo payout, candidate block/Merkle/witness, duplicate rejection');
  } catch (error) {
    if (output) console.error(output.slice(-16000));
    throw error;
  } finally {
    for (const client of miners) client.socket.destroy();
    if (child && child.exitCode == null) {
      child.kill('SIGTERM');
      const exited = await Promise.race([once(child, 'exit').then(() => true), sleep(7000).then(() => false)]);
      if (!exited) { child.kill('SIGKILL'); await once(child, 'exit'); }
    }
    await new Promise(resolve => rpc.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
