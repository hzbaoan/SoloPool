const { bytes, satoshis } = require('./bitcoin-data.cjs');
// Controlled policy integration: real regtest wire,
// regtest GBT/PoW and Core acceptance, with only the in-process fast-job policy
// switched to mainnet after loading a valid regtest template. No production
// configuration option permits mainnet to inherit regtest's PoW limit.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { ConfigService } = require('@nestjs/config');
const { BehaviorSubject, Subject } = require('rxjs');
const bitcoin = require('bitcoinjs-lib');

const sha256d = bytes => createHash('sha256').update(
  createHash('sha256').update(bytes).digest()).digest();
const hashHeader = header => Buffer.from(sha256d(header)).reverse().toString('hex');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function runFastJobCombination({ rpc, rpcService, endpoint, payout, submissions, signal }) {
  const { BitcoinP2pFastService, parseBitcoinP2pHeader } = require('../dist/services/bitcoin-p2p-fast.service.js');
  const { StratumV1JobsService } = require('../dist/services/stratum-v1-jobs.service.js');
  const { MiningJob } = require('../dist/models/MiningJob.js');
  const templates = new Subject();
  const available = new BehaviorSubject(true);
  const engineSettings = { NETWORK: 'regtest', BITCOIN_P2P_FAST_JOB_TIMEOUT_MS: 60000 };
  const config = new ConfigService(engineSettings);
  const transport = new BitcoinP2pFastService(new ConfigService({ NETWORK: 'regtest' }), rpcService);
  const jobs = new StratumV1JobsService({ blockTemplate$: templates.asObservable(),
    availability$: available.asObservable() }, transport, config);
  const lifetime = new AbortController();
  const abort = () => lifetime.abort();
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  const notices = [], headers = [], events = [], winners = [];
  const subscriptions = [
    jobs.newMiningJob$.subscribe(job => notices.push(job)),
    transport.announcements$.subscribe(header => headers.push(header)),
    transport.events$.subscribe(event => events.push(event)),
    transport.fastBlocks$.subscribe(peer => winners.push(peer)),
  ];
  let peerTask, peerError, publicationError, coalesceSubscription;
  let evidence;
  async function until(label, check, milliseconds = 15000) {
    const deadline = Date.now() + milliseconds;
    while (Date.now() < deadline) {
      if (signal.aborted) throw new Error('Fast combination cancelled');
      if (peerError) throw peerError;
      if (publicationError) throw publicationError;
      const result = await check();
      if (result) return result;
      await sleep(10);
    }
    throw new Error('Timed out: ' + label);
  }
  const latestFast = parent => Object.values(jobs.blocks).find(job =>
    job.blockData.source === 'P2P_FAST' &&
    Buffer.from(job.block.prevHash).reverse().toString('hex') === parent);
  try {
    const initialGbt = await rpc('getblocktemplate', [{ rules: ['segwit'] }]);
    assert(initialGbt.height > 1 && initialGbt.height < 145, 'Fixture must precede the regtest subsidy halving');
    templates.next(initialGbt);
    const initial = await until('initial authoritative GBT notification', () => notices.at(-1));
    assert.equal(initial.blockData.source, 'GBT');
    peerTask = transport.runPeer(endpoint, lifetime.signal).catch(error => { peerError = error; });
    await until('combination peer handshake', () => events.some(event => event.state === 'connected'));
    await sleep(30);

    // Hold real socket delivery so fast and full work can be published in the
    // same turn. The full GBT is fetched from Core, never fabricated.
    const sockets = [...transport.sockets];
    assert.equal(sockets.length, 1);
    sockets[0].pause();
    const mergeParent = (await rpc('generatetoaddress', [1, payout]))[0];
    const fullGbt = await rpc('getblocktemplate', [{ rules: ['segwit'] }]);
    assert.equal(fullGbt.previousblockhash, mergeParent);
    const mergeHeader = parseBitcoinP2pHeader(Buffer.from(await rpc('getblockheader', [mergeParent, false]), 'hex'), endpoint);
    mergeHeader.height = initialGbt.height;
    jobs.onP2pHeader(mergeHeader);
    assert.equal(latestFast(mergeParent), undefined, 'Normal regtest policy must reject speculative jobs');
    engineSettings.NETWORK = 'mainnet';
    const firstNotice = notices.length;
    let coalescedFast, duplicateWinnerPreserved = false;
    coalesceSubscription = transport.fastBlocks$.subscribe(() => {
      if (coalescedFast) return;
      try {
        coalescedFast = latestFast(mergeParent);
        assert(coalescedFast, 'Real wire announcement must create fast work');
        for (let index = 0; index < 16; index++) jobs.onP2pHeader({ ...mergeHeader, peer: 'duplicate-' + index });
        assert.equal(latestFast(mergeParent), coalescedFast);
        assert.equal(winners.length, 1, 'Duplicate peers cannot replace the winning publication');
        duplicateWinnerPreserved = true;
        // Mutate only this test object's settings, never process.env or the
        // transport/RPC configuration. GBT validation keeps regtest consensus.
        engineSettings.NETWORK = 'regtest';
        templates.next(fullGbt);
        engineSettings.NETWORK = 'mainnet';
      } catch (error) { publicationError = error; }
    });
    sockets[0].resume();
    const coalesced = await until('fast/full clean notification coalescing', () =>
      notices.slice(firstNotice).find(job => job.blockData.source === 'GBT' &&
        job.blockData.height === fullGbt.height));
    coalesceSubscription.unsubscribe();
    assert.equal(notices.length - firstNotice, 1, 'Only the final full template may reach subscribers');
    assert.equal(coalesced.blockData.clearJobs, true, 'Fast clean flag must survive a same-tip full GBT');
    assert.equal(jobs.getJobTemplateById(initial.blockData.id), initial);
    assert.equal(jobs.getJobTemplateById(coalescedFast.blockData.id), coalescedFast);
    assert(headers.some(header => header.blockHash === mergeParent), 'The merge parent must arrive over real Core wire');

    // A second real wire parent now supplies the fast job we actually mine.
    const parentHash = (await rpc('generatetoaddress', [1, payout]))[0];
    const fast = await until('real wire creates the coinbase-only mining job', () => latestFast(parentHash));
    await until('fast job broadcast', () => notices.some(job => job.blockData.id === fast.blockData.id));
    const parentAnnouncement = headers.find(header => header.blockHash === parentHash);
    assert(parentAnnouncement && !parentAnnouncement.signal.aborted);
    assert.equal(parentAnnouncement.header.toString('hex'), await rpc('getblockheader', [parentHash, false]));
    assert.equal(fast.blockData.height, fullGbt.height + 1);
    assert.equal(fast.blockData.clearJobs, true);
    assert.equal(fast.block.transactions.length, 1);
    assert.equal(fast.merkle_branch.length, 0);
    assert.equal(fast.block.witnessCommit, undefined);
    assert.equal(fast.blockData.coinbasevalue, 5000000000);
    const miningConfig = new ConfigService({ NETWORK: 'regtest', POOL_IDENTIFIER: 'P2P-combination' });
    const job = new MiningJob(miningConfig, bitcoin.networks.regtest, 'p2p-combination', payout,
      fast, 'p2p-combination', 0.00001, 0, 4, 4);
    const extraNonce1 = '01020304', extraNonce2 = '05060708';
    let header, blockHash, nonce;
    const target = BigInt('0x' + fast.blockData.target);
    for (nonce = 0; nonce < 1000000; nonce++) {
      header = job.buildHeader(fast, 0, nonce, extraNonce1, extraNonce2, fast.block.timestamp);
      blockHash = hashHeader(header);
      if (BigInt('0x' + blockHash) <= target) break;
    }
    assert(nonce < 1000000, 'Could not mine the isolated regtest fast job');
    const candidate = job.buildBlock(fast, header, extraNonce1, extraNonce2);
    const rawBlock = candidate.toHex();
    assert.equal(await rpc('submitblock', [rawBlock]), null);
    const receipt = submissions.find(item => item.blockHash === blockHash && item.completed);
    assert(receipt, 'Actual submitblock HTTP/RPC receipt must be recorded');
    assert.equal(receipt.httpStatus, 200);
    assert.equal(receipt.error, null);
    assert.equal(receipt.result, null);
    assert.equal(await rpc('getbestblockhash'), blockHash);
    assert.equal(await rpc('getblockhash', [fast.blockData.height]), blockHash);
    const decoded = await rpc('getblock', [blockHash, 2]);
    const onChainHex = await rpc('getblock', [blockHash, 0]);
    const parsed = bitcoin.Block.fromHex(onChainHex);
    const payoutScript = bytes(bitcoin.address.toOutputScript(payout, bitcoin.networks.regtest)).toString('hex');
    assert.equal(onChainHex, rawBlock);
    assert.equal(decoded.height, fast.blockData.height);
    assert.equal(decoded.previousblockhash, parentHash);
    assert(decoded.confirmations >= 1);
    assert.equal(parsed.transactions.length, 1);
    assert.equal(parsed.transactions[0].isCoinbase(), true);
    assert.equal(parsed.transactions[0].outs.length, 1);
    assert.equal(bytes(parsed.transactions[0].outs[0].script).toString('hex'), payoutScript);
    assert.equal(parsed.transactions[0].outs[0].value, BigInt(fast.blockData.coinbasevalue));
    assert.equal(bytes(parsed.merkleRoot).toString('hex'), sha256d(parsed.transactions[0].toBuffer()).toString('hex'));
    const heightPrefix = bitcoin.script.compile([bitcoin.script.number.encode(fast.blockData.height)]);
    assert(bytes(parsed.transactions[0].ins[0].script.subarray(0, heightPrefix.length)).equals(bytes(heightPrefix)));
    evidence = {
      policyBoundary: 'controlled-mainnet-policy-on-real-regtest', realCoreWire: true,
      regtestPolicyRejected: true, fastJobPublished: true, duplicateWinnerPreserved,
      duplicateAnnouncements: 16, cleanCoalesced: true, coalescedNotifications: 1,
      oldJobsRetained: true, coinbaseOnly: true, coreAccepted: true, activeChain: true,
      fullSubsidyAndPayout: true, blockHash, parentHash, height: decoded.height,
      transactionCount: parsed.transactions.length, header: header.toString('hex'), rawBlock,
      parentHeader: parentAnnouncement.header.toString('hex'), payoutAddress: payout, payoutScript,
      parentPeer: parentAnnouncement.peer, transportNetwork: 'regtest',
      policyNetwork: 'mainnet', consensusNetwork: 'regtest',
      coinbaseSatoshis: satoshis(parsed.transactions[0].outs[0].value), coreSubmission: receipt,
      finalChainCheck: { activeChainHash: blockHash, confirmations: decoded.confirmations,
        height: decoded.height },
      merge: { parentHash: mergeParent, initialJobId: initial.blockData.id,
        fastJobId: coalescedFast.blockData.id, fullJobId: coalesced.blockData.id,
        fullSource: coalesced.blockData.source, cleanJobs: coalesced.blockData.clearJobs },
    };
  } finally {
    coalesceSubscription?.unsubscribe();
    lifetime.abort();
    transport.onModuleDestroy();
    try {
      if (peerTask) {
        let timer;
        try {
          await Promise.race([peerTask, new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('Fast combination peer did not stop')), 5000);
          })]);
        } finally { clearTimeout(timer); }
      }
    } finally {
      jobs.onModuleDestroy();
      subscriptions.forEach(subscription => subscription.unsubscribe());
      templates.complete(); available.complete();
      signal.removeEventListener('abort', abort);
    }
  }
  assert(!peerError, peerError?.message);
  assert(headers.every(header => header.signal.aborted), 'Combination session announcements must be cancelled');
  return { ...evidence, cleanupCompleted: true, sessionSignalsAborted: true, peerTaskSettled: true };
}

module.exports = { runFastJobCombination };
