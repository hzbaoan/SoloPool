const { bytes, satoshis } = require('./bitcoin-data.cjs');
// Fail closed on incomplete/stale real-Core evidence, even after exit code zero.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const bitcoin = require('bitcoinjs-lib');
const { EXTRANONCE_MATRIX_WIDTHS, enumerateExtranonceCases, regtestSubsidySatoshis } = require('./regtest.cjs');
const { EXPECTED_CASES: P2P_CASES } = require('./p2p-regtest.cjs');

const PRODUCTION_CASES = [
  'bech32 full reward and dependent witness transactions',
  'bech32m full reward and dependent witness transactions',
  'bech32 coinbase matured, signed, broadcast and spent on active chain',
  'bech32m coinbase matured, signed, broadcast and spent on active chain',
  'Actual container health command detects submission storage failure and recovery',
  'Sidechain, maturity, reorg and chain restoration are tracked through the public API',
  'NETWORK=mainnet rejects real regtest work and reports not ready',
  'Acknowledged candidate survives hard kill and reaches real Core without miner resubmission',
  'Real Core cookie restart recovers readiness, templates and block submission without restarting the pool',
  'Mainnet fast jobs expire, restore Core work and reject expired speculative parents',
  '16 miners, three-block clean-job burst, late sidechain, duplicate and cross-owner rejection',
  'Synthetic GBT 10000 transaction parse, fingerprint, Merkle and header validation',
  'Synthetic GBT 20000 transactions parses and rejects an overweight mining job',
  'Real Core accepts 10001 mempool transactions through production Stratum and durable submit queue',
];

function timestamp(value, label) {
  assert(typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value), 'Missing or invalid ' + label);
  const milliseconds = Date.parse(value);
  assert(Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === value, 'Invalid ' + label);
  return milliseconds;
}

function assertWithin(value, start, end, label) {
  const milliseconds = timestamp(value, label);
  assert(milliseconds >= start && milliseconds <= end, label + ' is outside this validation run');
  return milliseconds;
}

function assertIdentity(report, provenance, schemaVersion, timeWindow) {
  assert.equal(report.schemaVersion, schemaVersion, 'Unsupported real-Core evidence schema');
  assert.equal(report.status, 'passed', 'Real-Core report did not pass');
  assert.equal(report.cleanupCompleted, true, 'Real-Core cleanup is incomplete');
  assert(!report.error && !report.cleanupError, 'Successful report contains an error');
  const started = timestamp(report.startedAt, 'report startedAt');
  const completed = timestamp(report.completedAt, 'report completedAt');
  assert(completed >= started, 'Report completed before it started');
  if (timeWindow !== undefined) {
    const windowStart = timestamp(timeWindow.startedAt, 'step startedAt');
    const windowEnd = timestamp(timeWindow.completedAt, 'step completedAt');
    assert(windowEnd >= windowStart, 'Validation step completed before it started');
    assertWithin(report.startedAt, windowStart, windowEnd, 'report startedAt');
    assertWithin(report.completedAt, windowStart, windowEnd, 'report completedAt');
  }
  for (const snapshot of [report.provenance, report.finalProvenance]) {
    for (const area of ['source', 'build']) {
      assert.match(snapshot?.[area]?.sha256 || '', /^[0-9a-f]{64}$/);
      assert.equal(snapshot[area].sha256, provenance[area].sha256, 'Evidence belongs to different ' + area);
    }
  }
}

function assertMatrixEvidence(report, provenance, timeWindow) {
  assertIdentity(report, provenance, 4, timeWindow);
  assert.equal(report.mode, 'extranonce-matrix');
  assert.deepEqual(report.extranonce1Widths, EXTRANONCE_MATRIX_WIDTHS);
  assert.deepEqual(report.extranonce2Widths, EXTRANONCE_MATRIX_WIDTHS);
  assert.equal(report.expectedWidthCombinations, 9);
  assert.equal(report.expectedCases, 18);
  assert.equal(report.passedMatrix, true);
  for (const unsupportedField of ['maxExtranonce1Bytes', 'passed64', 'passed128']) {
    assert.equal(Object.hasOwn(report, unsupportedField), false, 'Unsupported matrix field: ' + unsupportedField);
  }
  const planned = enumerateExtranonceCases();
  assert.equal(planned.length, 18);
  assert.deepEqual(report.cases.map(item => item.caseId), planned.map(item => item.caseId), 'Matrix cases missing or duplicated');
  for (const field of ['expected', 'completed', 'passed', 'coreAccepted', 'activeChainConfirmed', 'finalActiveChainConfirmed']) {
    assert.equal(report.summary[field], 18, 'Incomplete matrix summary: ' + field);
  }
  assert.equal(report.summary.failed, 0);
  assert.equal(report.summary.remaining, 0);
  assert.equal(report.finalChain.network, 'regtest');
  assert.equal(report.finalChain.height, 150);
  assert.equal(report.finalChain.checkedBlocks, 34);
  assert.equal(report.finalChain.bestBlockHash, report.cases.at(-1).blockHash);
  assert.equal(report.lowHeightRegression.cases.length, 16);
  for (const field of ['expected', 'passed', 'completed']) assert.equal(report.lowHeightRegression[field], 16);
  assert.equal(report.lowHeightRegression.failed, 0);
  for (const [field, value] of Object.entries({ widthCombinations: 9, standardCases: 9, bip310Cases: 9,
    witnessFeeCases: 18, firstHeight: 102, lastHeight: 150,
    bip34SignExtensionHeight128: true, regtestHalving149To150: true })) {
    assert.equal(report.coverage[field], value, 'Missing matrix coverage: ' + field);
  }
  const started = timestamp(report.startedAt, 'matrix startedAt');
  const completed = timestamp(report.completedAt, 'matrix completedAt');
  const rows = [...report.lowHeightRegression.cases, ...report.cases];
  assert.equal(new Set(rows.map(item => item.blockHash)).size, 34, 'Matrix block hashes are duplicated');
  for (const [index, item] of rows.entries()) {
    const expected = index < 16 ? { height: index + 1, caseId: 'bip34-height-' + (index + 1) } : planned[index - 16];
    const height = expected.height;
    assert.equal(item.caseId, expected.caseId);
    assert.equal(item.height, height);
    assert.equal(item.status, 'passed');
    assert.match(item.blockHash, /^[0-9a-f]{64}$/);
    const rowStarted = assertWithin(item.startedAt, started, completed, item.caseId + ' startedAt');
    const rowCompleted = assertWithin(item.completedAt, rowStarted, completed, item.caseId + ' completedAt');
    const receipt = item.coreSubmission;
    assert.equal(receipt.blockHash, item.blockHash);
    assert.equal(receipt.httpStatus, 200);
    assert.equal(receipt.result, null, 'Missing actual Core acceptance receipt');
    assert.equal(receipt.error, null);
    assert.equal(receipt.completed, true);
    assert.equal(receipt.transportError, undefined);
    assertWithin(receipt.receivedAt, rowStarted, rowCompleted, item.caseId + ' Core receipt');
    assert.equal(item.finalChainCheck.activeChainHash, item.blockHash);
    assert.equal(item.finalChainCheck.height, height);
    assert.equal(item.finalChainCheck.tipHeight, 150);
    assert.equal(item.finalChainCheck.tipHash, report.finalChain.bestBlockHash);
    assert.equal(item.finalChainCheck.confirmations, 151 - height);
    assert.equal(item.checks.finalActiveChain, true);
    assert.equal(item.checks.fullSubsidyAndFees, true);
    assert.equal(item.checks.merkleAndWitness, true);
    const subsidy = regtestSubsidySatoshis(height);
    assert.equal(item.subsidySatoshis, subsidy);
    assert.equal(item.coinbaseValueSatoshis, subsidy + item.feeSatoshis);
    assert.equal(item.coinbaseHeightPrefixHex, bytes(bitcoin.script.compile([bitcoin.script.number.encode(height)])).toString('hex'));
    if (index >= 16) {
      assert.equal(item.extranonce1Bytes, expected.extranonce1Bytes);
      assert.equal(item.extranonce2Bytes, expected.extranonce2Bytes);
      assert.equal(item.mode, expected.mode);
      assert.equal(item.versionRolling, expected.versionRolling);
      assert.equal(item.submitParameterCount, expected.versionRolling ? 6 : 5);
      if (expected.versionRolling) assert.equal(item.checks.bip310Negotiated, true);
      assert.equal(item.extranonce2Hex, expected.extranonce2Hex);
      if (expected.extranonce2Bytes === 8) assert.equal(item.extranonce2AboveSafeInteger, true);
      assert.equal(item.feeSatoshis, 3300);
      assert.match(item.witnessTxid, /^[0-9a-f]{64}$/);
      assert.equal(item.checks.witnessTransactionIncluded, true);
      assert.equal(item.checks.realWitnessFee3300, true);
      assert.equal(item.checks.duplicateRejectedAcrossClean, true);
    } else {
      assert.equal(item.feeSatoshis, 0);
      assert.equal(item.checks.opNHeightPrefix, true);
    }
  }
}

function assertProductionEvidence(report, provenance, timeWindow, expectedMempoolCheckRatio = 0) {
  assertIdentity(report, provenance, 3, timeWindow);
  assert.equal(report.mode, 'stress', 'Stress scenarios were not selected');
  assert([0, 1].includes(expectedMempoolCheckRatio));
  assert.equal(report.largeMempoolCheckRatio, expectedMempoolCheckRatio, 'Wrong large-mempool validation mode');
  assert.equal(report.expectedCases, 14);
  assert.deepEqual(report.findings, []);
  assert.deepEqual(report.cases.map(item => item.name), PRODUCTION_CASES, 'Production cases missing, reordered or duplicated');
  assert(report.cases.every(item => item.status === 'passed'));
  const hash = value => assert.match(value || '', /^[0-9a-f]{64}$/);
  const data = report.cases.map(item => item.evidence);
  let previous = timestamp(report.startedAt, 'production startedAt');
  const completed = timestamp(report.completedAt, 'production completedAt');
  for (const item of report.cases) previous = assertWithin(item.completedAt, previous, completed, item.name + ' completedAt');
  for (const [index, transactions] of [[0, 4], [1, 10]]) {
    const reward = data[index], spent = data[index + 2];
    hash(reward.blockHash); assert(Number.isSafeInteger(reward.height) && reward.height > 0);
    assert.equal(reward.transactionCount, transactions);
    assert.equal(reward.subsidySatoshis, regtestSubsidySatoshis(reward.height));
    assert.equal(reward.expectedReward, reward.subsidySatoshis + (transactions - 1) * 3300);
    for (const field of ['invalidTimeRejected', 'invalidExtranonceRejected', 'immatureRejected', 'independentlyRelayed']) assert.equal(reward[field], true);
    assert.equal(spent.blockHash, reward.blockHash); assert.equal(spent.rewardSatoshis, reward.expectedReward);
    assert(spent.rewardConfirmations >= 100);
    for (const field of ['coinbaseTxid', 'spendTxid', 'spendBlockHash']) hash(spent[field]);
  }
  for (const [index, fields] of [
    [4, { healthyExitCode: 0, unavailableExitCode: 1, restoredExitCode: 0, liveDuringStorageFailure: 200 }],
    [5, { confirmations: -1, recordedAsFound: true, sidechainStatus: 'orphaned', matureRewards: 2, reorgThenRestoreVerified: true }],
    [6, { configuredNetwork: 'mainnet', actualCoreChain: 'regtest', readyHttpStatus: 503, miningJobPublished: false, minerDisconnected: true }],
    [7, { stratumResult: true, pendingFilesBeforeKill: 1, pendingFilesAfterRestart: 0, recoveredDatabaseRecord: true,
      manuallyResubmittedToRealCore: false, activeAfterAutomaticRecovery: true }],
    [8, { cookieRotated: true, newCredentialHttpStatus: 200, oldCredentialHttpStatus: 401, samePoolProcess: true,
      livenessDuringOutage: 200, readinessDuringOutage: 503, readinessRecovered: 200 }],
    [9, { speculativeHeight: 3, authoritativeHeight: 2, expiredParentRejected: true, authoritativeTemplatesTemporarilyDeferred: 10, latestSource: 'GBT' }],
    [10, { miners: 16, uniqueExtranonces: 16, lateConfirmations: -1, duplicateCode: 22, wrongOwnerCode: 21, expiredJobCode: 21 }],
    [11, { transactions: 10000, byteSerializationRoundtrip: true, consensusAcceptanceClaimed: false }],
    [12, { transactions: 20000, oversizedTemplateRejected: true, consensusAcceptanceClaimed: false }],
  ]) for (const [key, value] of Object.entries(fields)) assert.equal(data[index]?.[key], value, 'Missing production evidence: ' + index + '.' + key);
  hash(data[5].sidechainHash); hash(data[7].blockHash); hash(data[8].recoveredBlockHash);
  assert.equal(data[10].cleanBurstBlocks.length, 3); assert.equal(new Set(data[10].cleanBurstBlocks).size, 3);
  data[10].cleanBurstBlocks.forEach(hash);
  for (const field of ['originalTip', 'lateBlock', 'currentBlock']) hash(data[10][field]);
  assert(data[11].blockWeight > 0 && data[11].blockWeight <= 4000000);
  const large = report.cases.at(-1).evidence;
  assert.equal(large.transactionCount, 10002);
  assert.equal(large.payloadTransactions, 10001);
  assert.equal(large.coreMempoolCheckRatio, expectedMempoolCheckRatio);
  hash(large.blockHash); hash(large.expectedTxidsSha256);
  assert.equal(large.minedTxidsSha256, large.expectedTxidsSha256, 'Large-block transaction membership changed');
  assert(Number.isSafeInteger(large.height) && large.height > 101);
  assert.equal(large.coinbaseValueSatoshis, regtestSubsidySatoshis(large.height) + 10001 * 100000);
  assert(large.transactionWeight > 0 && large.blockWeight > large.transactionWeight && large.blockWeight <= 4000000);
  assert.equal(large.pendingCandidates, 0);
  assert.equal(large.failedCandidates, 0);
  assert.equal(large.remainingMempool, 0);
  const rejections = [['invalid-signature', /signature|script-verify/i, -26], ['overspend', /in-belowout/i, -26],
    ['spent-input', /missingorspent|missing.*spent/i, -25]];
  assert.deepEqual(large.rejectedTransactions.map(item => item.name), rejections.map(([name]) => name));
  for (const [index, [, pattern, code]] of rejections.entries()) {
    const item = large.rejectedTransactions[index]; hash(item.txid);
    assert.equal(item.allowed, false);
    assert.match(item.rejectReason, item.name === 'spent-input' ? /^missing-inputs$|missingorspent|missing.*spent/i : pattern);
    assert.equal(item.submission.httpStatus, 500); assert.equal(item.submission.error.code, code);
    assert.match(item.submission.error.message, pattern);
    assert.equal(item.mempoolBefore, 0); assert.equal(item.mempoolAfter, 0);
  }
  assert.deepEqual(large.rejectedBlocks, [
    { name: 'merkle-root', result: 'bad-txnmrklroot' },
    { name: 'coinbase-reward', result: 'bad-cb-amount' },
    { name: 'witness-commitment', result: 'bad-witness-merkle-match' },
  ]);
  const strict = large.strictValidation;
  assert(Number.isSafeInteger(strict.primaryPid) && strict.primaryPid > 0);
  assert(Number.isSafeInteger(strict.verifierPid) && strict.verifierPid > 0 && strict.verifierPid !== strict.primaryPid);
  for (const [key, value] of Object.entries({ checkMempool: 1, checkBlockIndex: 1, seededBlocks: large.height - 1,
    blockHash: large.blockHash, activeChainHash: large.blockHash, height: large.height, transactionCount: 10002,
    verifyChainResult: true, checkLevel: 4, checkBlocks: 0 })) assert.equal(strict[key], value, 'Missing strict validation: ' + key);
  assert(strict.confirmations >= 1);
  assert.equal(strict.acceptance.httpStatus, 200); assert.equal(strict.acceptance.error, null); assert.equal(strict.acceptance.result, null);
  assert.match(strict.headerHex, /^[0-9a-f]{160}$/);
  const header = bitcoin.Block.fromBuffer(Buffer.from(strict.headerHex, 'hex'));
  assert.equal(header.bits, 0x207fffff); assert.equal(header.getId(), large.blockHash); assert(header.checkProofOfWork());
  hash(strict.primaryBlockSha256); assert.equal(strict.independentBlockSha256, strict.primaryBlockSha256);
  hash(strict.primaryUtxo.muhash);
  for (const snapshot of [strict.primaryUtxo, strict.independentUtxo]) {
    assert.equal(snapshot.height, large.height); assert.equal(snapshot.bestblock, large.blockHash);
    assert.equal(snapshot.muhash, strict.primaryUtxo.muhash);
    assert(Number.isSafeInteger(snapshot.txouts) && snapshot.txouts > 0);
    assert(Number.isFinite(snapshot.total_amount) && snapshot.total_amount > 0);
    assert.equal(snapshot.txouts, strict.primaryUtxo.txouts);
    assert.equal(snapshot.total_amount, strict.primaryUtxo.total_amount);
  }
}

function assertP2pEvidence(report, provenance, timeWindow) {
  assertIdentity(report, provenance, 2, timeWindow);
  const started = timestamp(report.startedAt, 'P2P startedAt');
  const completed = timestamp(report.completedAt, 'P2P completedAt');
  assert.deepEqual(report.expectedCases, P2P_CASES, 'Real P2P/ZMQ plan is incomplete');
  assert.deepEqual(report.cases.map(item => item.id), P2P_CASES, 'Real P2P/ZMQ scenarios are incomplete');
  assert(report.cases.every(item => item.status === 'passed'));
  let previousCompleted = started;
  const cases = Object.fromEntries(report.cases.map(item => {
    assert(item.evidence && typeof item.evidence === 'object', 'Missing P2P case evidence: ' + item.id);
    const caseCompleted = assertWithin(item.completedAt, previousCompleted, completed, item.id + ' completedAt');
    previousCompleted = caseCompleted;
    return [item.id, item.evidence];
  }));
  assert.match(report.executableSha256 || '', /^[0-9a-f]{64}$/);
  assert.match(report.endpoint || '', /^127\.0\.0\.1:\d+$/);
  const port = Number(report.endpoint.slice(report.endpoint.lastIndexOf(':') + 1));
  assert(Number.isInteger(port) && port > 0 && port <= 65535, 'Invalid loopback P2P port');
  const handshake = cases.handshake;
  assert.equal(handshake.endpoint, report.endpoint);
  assert.equal(handshake.network, 'regtest');
  assert.equal(handshake.compiledService, true);
  assert.equal(handshake.corePeer.subver, '/solo-pool:1.0/');
  assert(Number.isSafeInteger(handshake.corePeer.version) && handshake.corePeer.version >= 70016);
  assert(Number.isSafeInteger(handshake.corePeer.id) && handshake.corePeer.id >= 0);
  assert.equal(handshake.corePeer.inbound, true);
  assert.equal(handshake.corePeer.transport, 'v1');

  function headerEvidence(evidence, height) {
    assert.match(evidence.header || '', /^[0-9a-f]{160}$/);
    const header = Buffer.from(evidence.header, 'hex');
    const first = createHash('sha256').update(header).digest();
    const hash = createHash('sha256').update(first).digest().reverse().toString('hex');
    assert.equal(evidence.hash, hash, 'P2P header hash does not match its bytes');
    assert.equal(evidence.parent, Buffer.from(header.subarray(4, 36)).reverse().toString('hex'));
    assert.equal(evidence.height, height);
    assert.equal(evidence.inferredHeight, height);
    assert(Number.isSafeInteger(evidence.confirmations) && evidence.confirmations >= 1, 'P2P header is not on Core active chain');
    assert.equal(evidence.exactCoreHeader, true);
    assert.equal(evidence.proofOfWork, true);
    assert.equal(evidence.activeChain, true);
    const bits = header.readUInt32LE(72);
    assert.equal(evidence.bits, bits.toString(16));
    assert.equal(bits, 0x207fffff, 'Unexpected isolated regtest target');
    const exponent = bits >>> 24;
    const coefficient = BigInt(bits & 0x007fffff);
    const target = exponent <= 3 ? coefficient >> BigInt(8 * (3 - exponent)) : coefficient << BigInt(8 * (exponent - 3));
    assert(!(bits & 0x00800000) && target > 0n && target < (1n << 256n));
    assert(BigInt('0x' + hash) <= target, 'P2P header proof of work is invalid');
  }
  headerEvidence(cases.header, 2);
  headerEvidence(cases['reconnected-header'], 3);
  assert.equal(cases['reconnected-header'].parent, cases.header.hash, 'Reconnected header is not the child of the pre-restart tip');

  assert(Array.isArray(report.peerEvents), 'Missing P2P lifecycle events');
  for (const event of report.peerEvents) {
    assert.equal(event.peer, report.endpoint);
    assertWithin(event.at, started, completed, 'P2P event time');
  }
  const connections = report.peerEvents.filter(item => item.state === 'connected');
  assert(connections.length >= 2, 'P2P reconnection was not observed');
  const disconnected = report.peerEvents.find(item => item.state === 'failed' &&
    timestamp(item.at, 'P2P disconnect') > timestamp(connections[0].at, 'initial P2P connect') &&
    timestamp(item.at, 'P2P disconnect') < timestamp(connections[1].at, 'reconnected P2P connect'));
  assert(disconnected, 'P2P disconnect between sessions was not observed');
  assert(timestamp(connections[0].at, 'initial P2P connect') <= timestamp(report.cases[0].completedAt, 'handshake completedAt'));
  const restart = cases['core-restart'];
  assert.equal(restart.connectedSessions, connections.length);
  for (const key of ['cookieRotated', 'sameDataDirectory', 'sameServiceInstance', 'oldSessionAborted']) {
    assert.equal(restart[key], true, 'Missing restart evidence: ' + key);
  }
  assert.equal(report.ownedProcesses.length, 2, 'Core restart must record both owned process generations');
  const [oldProcess, newProcess] = report.ownedProcesses;
  assert(Number.isSafeInteger(restart.oldPid) && restart.oldPid > 0);
  assert(Number.isSafeInteger(restart.newPid) && restart.newPid > 0);
  assert.notEqual(restart.oldPid, restart.newPid);
  assert.equal(oldProcess.pid, restart.oldPid);
  assert.equal(newProcess.pid, restart.newPid);
  assert(typeof oldProcess.dataDirectory === 'string' && oldProcess.dataDirectory.length > 0);
  assert.equal(newProcess.dataDirectory, oldProcess.dataDirectory);
  for (const [index, owned] of report.ownedProcesses.entries()) {
    assert.equal(owned.generation, index + 1);
    assert.equal(owned.exited, true, 'Owned Core process is still running');
    assert.equal(owned.exitCode, 0, 'Owned Core did not stop cleanly');
    assert.equal(owned.signal, null);
    assertWithin(owned.startedAt, started, completed, 'owned Core startedAt');
  }
  assert(timestamp(newProcess.startedAt, 'restarted Core startedAt') > timestamp(disconnected.at, 'P2P disconnect'));

  assert(Array.isArray(report.wireEvents) && report.wireEvents.length >= 2, 'Missing independent ZMQ wire observations');
  assert(Array.isArray(report.zmqRefreshes) && report.zmqRefreshes.length >= 2, 'Missing actual ZMQ-triggered GBT refreshes');
  for (const event of report.wireEvents) {
    assert.equal(event.topic, 'hashblock', 'Only hashblock wire evidence is supported');
    assert.equal(event.bytes, 32);
    assert.equal(event.sequenceFrameBytes, 4);
    assert.match(event.hash || '', /^[0-9a-f]{64}$/);
    assertWithin(event.at, started, completed, 'hashblock wire time');
  }
  for (const [caseId, expectedHeader] of [['zmq-before-restart', cases.header], ['zmq-after-restart', cases['reconnected-header']]]) {
    const evidence = cases[caseId];
    assert.equal(evidence.actualCoreRpc, true);
    assert.equal(evidence.longpollCannotSatisfyZmqAssertion, true);
    const { wire, refresh } = evidence;
    assert(wire && refresh, 'Missing wire/refresh evidence for ' + caseId);
    assert.equal(wire.hash, expectedHeader.hash);
    assert.equal(wire.topic, 'hashblock');
    assert.equal(wire.bytes, 32);
    assert.equal(wire.sequenceFrameBytes, 4);
    assert.equal(refresh.reason, 'ZMQ hashblock', 'Longpoll cannot satisfy the ZMQ recovery gate');
    assert.equal(refresh.previousBlockHash, expectedHeader.hash);
    const caseCompleted = timestamp(report.cases.find(item => item.id === caseId).completedAt, caseId + ' completedAt');
    assertWithin(wire.at, started, caseCompleted, caseId + ' wire time');
    assertWithin(refresh.at, started, caseCompleted, caseId + ' refresh time');
    assert(report.wireEvents.some(event => event.at === wire.at && event.hash === wire.hash &&
      event.topic === wire.topic && event.bytes === wire.bytes && event.sequenceFrameBytes === wire.sequenceFrameBytes), 'Case wire event is missing from raw observations');
    assert(report.zmqRefreshes.some(item => item.at === refresh.at && item.reason === refresh.reason &&
      item.previousBlockHash === refresh.previousBlockHash), 'Case refresh is missing from observed refreshes');
    if (caseId === 'zmq-after-restart') {
      assert(timestamp(wire.at, 'post-restart ZMQ time') >= timestamp(connections[1].at, 'reconnected P2P connect'));
      assert(timestamp(refresh.at, 'post-restart refresh time') >= timestamp(newProcess.startedAt, 'restarted Core startedAt'));
    }
  }
  assert.equal(cases.abort.allSessionSignalsAborted, true);
  assert.equal(cases.abort.remainingCoreSoloPoolPeers, 0);
  assert.equal(cases.abort.runPeerSettled, true);
  assert(Number.isSafeInteger(cases.abort.elapsedMs) && cases.abort.elapsedMs >= 0 && cases.abort.elapsedMs <= 10000,
    'P2P cancellation did not complete within its bounded deadline');
  const combination = cases['fast-job-combination'];
  assert.equal(combination.policyBoundary, 'controlled-mainnet-policy-on-real-regtest');
  assert.equal(combination.transportNetwork, 'regtest');
  assert.equal(combination.consensusNetwork, 'regtest');
  assert.equal(combination.policyNetwork, 'mainnet');
  assert.equal(combination.parentPeer, report.endpoint);
  for (const key of ['realCoreWire', 'regtestPolicyRejected', 'fastJobPublished',
    'duplicateWinnerPreserved', 'cleanCoalesced', 'oldJobsRetained', 'coinbaseOnly',
    'coreAccepted', 'activeChain', 'fullSubsidyAndPayout', 'cleanupCompleted',
    'sessionSignalsAborted', 'peerTaskSettled']) assert.equal(combination[key], true, 'Missing fast combination check: ' + key);
  assert.equal(combination.duplicateAnnouncements, 16);
  assert.equal(combination.coalescedNotifications, 1);
  assert.equal(combination.height, 6, 'Fast combination must mine the expected child height');
  assert.equal(combination.transactionCount, 1);
  assert.equal(combination.coinbaseSatoshis, 5000000000);
  assert.match(combination.rawBlock || '', /^(?:[0-9a-f]{2})+$/);
  assert.match(combination.parentHeader || '', /^[0-9a-f]{160}$/);
  const block = bitcoin.Block.fromHex(combination.rawBlock);
  const encodedHeader = Buffer.from(block.toBuffer(true));
  const hashBytes = bytes => createHash('sha256').update(createHash('sha256').update(bytes).digest()).digest();
  assert.equal(encodedHeader.toString('hex'), combination.header);
  assert.equal(Buffer.from(hashBytes(encodedHeader)).reverse().toString('hex'), combination.blockHash);
  assert.equal(Buffer.from(block.prevHash).reverse().toString('hex'), combination.parentHash);
  const parentHeader = Buffer.from(combination.parentHeader, 'hex');
  assert.equal(Buffer.from(hashBytes(parentHeader)).reverse().toString('hex'), combination.parentHash);
  assert.equal(Buffer.from(parentHeader.subarray(4, 36)).reverse().toString('hex'), combination.merge.parentHash);
  assert.equal(block.bits, 0x207fffff);
  assert(BigInt('0x' + combination.blockHash) <= (0x7fffffn << 232n), 'Fast candidate PoW is invalid');
  assert.equal(block.transactions.length, 1);
  const coinbase = block.transactions[0];
  assert(coinbase.isCoinbase());
  assert.equal(coinbase.outs.length, 1);
  assert.equal(coinbase.outs[0].value, BigInt(combination.coinbaseSatoshis));
  assert.equal(bytes(coinbase.outs[0].script).toString('hex'), combination.payoutScript);
  assert.equal(Buffer.from(bitcoin.address.toOutputScript(combination.payoutAddress, bitcoin.networks.regtest)).toString('hex'), combination.payoutScript);
  assert.equal(bytes(block.merkleRoot).toString('hex'), hashBytes(coinbase.toBuffer()).toString('hex'));
  const heightPrefix = bitcoin.script.compile([bitcoin.script.number.encode(combination.height)]);
  assert(bytes(coinbase.ins[0].script.subarray(0, heightPrefix.length)).equals(bytes(heightPrefix)));
  const receipt = combination.coreSubmission;
  assert.equal(receipt.blockHash, combination.blockHash);
  assert.equal(receipt.httpStatus, 200);
  assert.equal(receipt.error, null);
  assert.equal(receipt.result, null);
  assert.equal(receipt.completed, true);
  const caseCompleted = report.cases.find(item => item.id === 'fast-job-combination').completedAt;
  assertWithin(receipt.completedAt, started, timestamp(caseCompleted, 'combination completedAt'), 'fast submitblock completedAt');
  assert.equal(combination.finalChainCheck.activeChainHash, combination.blockHash);
  assert.equal(combination.finalChainCheck.height, combination.height);
  assert(Number.isSafeInteger(combination.finalChainCheck.confirmations) && combination.finalChainCheck.confirmations >= 1);
  assert.equal(combination.merge.fullSource, 'GBT');
  assert.equal(combination.merge.cleanJobs, true);
  const jobIds = [combination.merge.initialJobId, combination.merge.fastJobId, combination.merge.fullJobId];
  assert(jobIds.every(id => typeof id === 'string' && id.length > 0));
  assert.equal(new Set(jobIds).size, 3, 'Fast/full merge must retain distinct job identities');
}

function assertPythonEvidence(report, provenance, timeWindow) {
  assert.equal(report.status, 'stopped', 'Independent miner did not stop successfully');
  assert.equal(report.testStatus, 'passed');
  assertIdentity({ ...report, status: 'passed' }, provenance, 2, timeWindow);
  assert.equal(report.once, true);
  assert.equal(report.network, 'regtest');
  assert.equal(report.requestedBlocks, 6);
  assert.equal(report.blocks.length, 6);
  assert.equal(report.finalChain.checkedBlocks, 6);
  assert.equal(report.finalChain.height, 107);
  assert.match(report.bitcoindSha256, /^[0-9a-f]{64}$/);
  assert.equal(report.ownedProcesses.length, 2);
  assert(report.ownedProcesses.every(child => Number.isInteger(child.pid) && child.pid > 0 && Number.isInteger(child.exitCode)),
    'Independent miner left an owned process running');
  for (const [index, block] of report.blocks.entries()) {
    assert.equal(block.height, 102 + index);
    assert.equal(block.versionRolling, index % 2 === 1);
    assert.equal(block.activeChainVerified, true);
    assert.equal(block.independentRawTransactionsVerified, true);
    assert.equal(block.bip34AndScriptSigVerified, true);
    assert.equal(block.witnessCommitmentVerified, true);
    assert.equal(block.stratumSubmit.result, true);
    assert.equal(block.duplicateAfterClean.error[0], 22);
    assert.equal(block.finalChainCheck.activeChainHash, block.hash);
    assert.equal(block.finalChainCheck.height, block.height);
    assert.equal(block.finalChainCheck.confirmations, 6 - index);
    assert.equal(block.transactionCount, index === 0 ? 4 : 1);
    assert.equal(block.feeTxids.length, index === 0 ? 3 : 0);
    assert.equal(block.coinbaseSatoshis, 5000000000 + (index === 0 ? 9900 : 0));
    assert.match(block.header, /^[0-9a-f]{160}$/);
    const first = createHash('sha256').update(Buffer.from(block.header, 'hex')).digest();
    assert.equal(createHash('sha256').update(first).digest().reverse().toString('hex'), block.hash);
  }
  assert.equal(report.finalChain.hash, report.blocks.at(-1).hash);
}

module.exports = { PRODUCTION_CASES, assertMatrixEvidence, assertProductionEvidence, assertP2pEvidence, assertPythonEvidence };
