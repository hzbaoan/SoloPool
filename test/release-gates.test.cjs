const { bytes, satoshis } = require('../scripts/bitcoin-data.cjs');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createHash } = require('node:crypto');
const bitcoin = require('bitcoinjs-lib');
const { assertCleanProductionAudit } = require('../scripts/audit-policy.cjs');
const { EXTRANONCE_MATRIX_WIDTHS, enumerateExtranonceCases, regtestSubsidySatoshis } = require('../scripts/regtest.cjs');
const { EXPECTED_CASES: P2P_CASES } = require('../scripts/p2p-regtest.cjs');
const { PRODUCTION_CASES, assertMatrixEvidence, assertProductionEvidence, assertP2pEvidence, assertPythonEvidence } = require('../scripts/release-evidence.cjs');
const clean = () => ({ metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 } } });

test('production audit accepts only a successful, complete zero-advisory report', () => {
  assert.equal(assertCleanProductionAudit(0, clean()).total, 0);
});

test('each severity blocks release, even when a wrapper incorrectly reports exit zero', () => {
  for (const level of ['info', 'low', 'moderate', 'high', 'critical']) {
    const report = clean(); report.metadata.vulnerabilities[level] = 1; report.metadata.vulnerabilities.total = 1;
    assert.throws(() => assertCleanProductionAudit(0, report), /audit failed/);
    assert.throws(() => assertCleanProductionAudit(1, report), /audit failed/);
  }
});

test('network errors, missing fields, inconsistent counts and nonzero exits fail closed', () => {
  for (const report of [{}, { error: { code: 'ENOTFOUND' } }, { metadata: {} },
    { metadata: { vulnerabilities: { ...clean().metadata.vulnerabilities, total: 1 } } }]) {
    assert.throws(() => assertCleanProductionAudit(0, report), /valid complete/);
  }
  assert.throws(() => assertCleanProductionAudit(1, clean()), /audit failed/);
  assert.throws(() => assertCleanProductionAudit(null, clean()), /audit failed/);
});

test('the latest TypeORM directory loader discovers compiled entity classes', async () => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'solo-glob-compatibility-'));
  const file = path.join(directory, 'fixture.cjs');
  try {
    fs.writeFileSync(file, 'module.exports = { FixtureEntity: class FixtureEntity {} };');
    const { importClassesFromDirectories } = require(path.join(path.dirname(require.resolve('typeorm')), 'util/DirectoryExportedClassesLoader.js'));
    const found = await importClassesFromDirectories({ log() {} }, [path.join(directory, '*.cjs').replaceAll('\\', '/')]);
    assert.equal(found.length, 1);
    assert.equal(found[0].name, 'FixtureEntity');
  } finally { fs.unlinkSync(file); fs.rmdirSync(directory); }
});

const provenance = { source: { sha256: 'a'.repeat(64) }, build: { sha256: 'b'.repeat(64) } };
const completeEvidence = (schemaVersion = 2) => ({ schemaVersion, status: 'passed', cleanupCompleted: true,
  startedAt: '2026-11-26T12:00:00.000Z', completedAt: '2026-11-26T12:00:10.000Z',
  provenance: structuredClone(provenance), finalProvenance: structuredClone(provenance) });
function matrixEvidence() {
  function row(height, planned) {
    const hash = height.toString(16).padStart(64, '0');
    const feeSatoshis = planned ? 3300 : 0;
    const subsidySatoshis = regtestSubsidySatoshis(height);
    return { caseId: 'bip34-height-' + height, ...planned, height, status: 'passed', blockHash: hash,
      startedAt: '2026-11-26T12:00:01.000Z', completedAt: '2026-11-26T12:00:09.000Z',
      feeSatoshis, subsidySatoshis, coinbaseValueSatoshis: subsidySatoshis + feeSatoshis,
      coinbaseHeightPrefixHex: bytes(bitcoin.script.compile([bitcoin.script.number.encode(height)])).toString('hex'),
      submitParameterCount: planned?.versionRolling ? 6 : 5,
      extranonce2AboveSafeInteger: planned?.extranonce2Bytes === 8,
      witnessTxid: planned ? hash : null,
      coreSubmission: { blockHash: hash, completed: true, httpStatus: 200, error: null, result: null,
        receivedAt: '2026-11-26T12:00:05.000Z' },
      finalChainCheck: { activeChainHash: hash, confirmations: 151 - height,
        height, tipHeight: 150, tipHash: (150).toString(16).padStart(64, '0') },
      checks: { finalActiveChain: true, fullSubsidyAndFees: true, merkleAndWitness: true,
        realWitnessFee3300: !!planned, witnessTransactionIncluded: !!planned,
        bip310Negotiated: !!planned?.versionRolling, opNHeightPrefix: !planned,
        duplicateRejectedAcrossClean: true } };
  }
  return { ...completeEvidence(4), mode: 'extranonce-matrix',
    extranonce1Widths: [...EXTRANONCE_MATRIX_WIDTHS], extranonce2Widths: [...EXTRANONCE_MATRIX_WIDTHS],
    expectedWidthCombinations: 9, expectedCases: 18, passedMatrix: true,
    summary: { expected: 18, completed: 18, passed: 18, failed: 0, remaining: 0,
      coreAccepted: 18, activeChainConfirmed: 18, finalActiveChainConfirmed: 18 },
    finalChain: { network: 'regtest', height: 150, checkedBlocks: 34,
      bestBlockHash: (150).toString(16).padStart(64, '0') },
    coverage: { widthCombinations: 9, standardCases: 9, bip310Cases: 9,
      witnessFeeCases: 18, firstHeight: 102, lastHeight: 150,
      bip34SignExtensionHeight128: true, regtestHalving149To150: true },
    lowHeightRegression: { expected: 16, passed: 16, failed: 0, completed: 16,
      cases: Array.from({ length: 16 }, (_, index) => row(index + 1)) },
    cases: enumerateExtranonceCases().map(planned => row(planned.height, planned)) };
}

test('matrix gate requires exactly the 1/4/8-byte cross product in both submission modes', () => {
  assert.doesNotThrow(() => assertMatrixEvidence(matrixEvidence(), provenance));
  const mutations = [
    report => { report.schemaVersion = 3; report.mode = 'extranonce-full'; report.expectedCases = 128; },
    report => { report.mode = 'extranonce-full'; },
    report => { report.extranonce1Widths = [1, 4]; },
    report => { report.extranonce2Widths = [1, 4, 8, 2]; },
    report => { report.expectedWidthCombinations = 8; },
    report => { report.expectedCases = 128; },
    report => { report.maxExtranonce1Bytes = 8; },
    report => { report.passed64 = false; },
    report => { report.passed128 = true; },
    report => { report.passedMatrix = false; },
    report => report.cases.pop(),
    report => { report.cases.splice(6, 2); },
    report => { report.cases = report.cases.filter(item => item.mode === 'standard'); },
    report => { report.cases[17] = report.cases[16]; },
    report => { report.cases[0].extranonce1Bytes = 4; },
    report => { report.cases[0].extranonce2Bytes = 4; },
    report => { report.cases[0].mode = 'bip310'; },
    report => { report.cases[0].versionRolling = true; },
    report => { report.cases[0].submitParameterCount = 6; },
    report => { report.cases[1].checks.bip310Negotiated = false; },
    report => { report.cases[0].extranonce2Hex = '00'; },
    report => { report.cases.find(item => item.extranonce2Bytes === 8).extranonce2AboveSafeInteger = false; },
    report => { report.summary.completed = 17; },
    report => { report.summary.coreAccepted = 17; },
  ];
  for (const [index, mutate] of mutations.entries()) {
    const report = matrixEvidence(); mutate(report);
    assert.throws(() => assertMatrixEvidence(report, provenance), 'Matrix plan mutation ' + index + ' was accepted');
  }
});

test('matrix gate requires 34 final active-chain checks, actual receipts and complete cleanup', () => {
  const mutations = [
    report => { report.cases[0].coreSubmission.result = 'duplicate'; },
    report => { delete report.cases[0].coreSubmission.result; },
    report => { report.cases[0].coreSubmission.blockHash = 'f'.repeat(64); },
    report => { report.cases[0].coreSubmission.httpStatus = 503; },
    report => { report.cases[0].coreSubmission.error = { code: -1 }; },
    report => { report.cases[0].coreSubmission.completed = false; },
    report => { report.cases[0].coreSubmission.transportError = 'connection reset'; },
    report => { delete report.cases[0].coreSubmission.receivedAt; },
    report => { report.cases[0].coreSubmission.receivedAt = '2026-11-26T12:00:10.000Z'; },
    report => { report.cases[0].finalChainCheck.activeChainHash = 'f'.repeat(64); },
    report => { report.cases[0].finalChainCheck.confirmations = -1; },
    report => { report.cases[0].finalChainCheck.confirmations++; },
    report => { report.cases[0].finalChainCheck.height++; },
    report => { report.cases[0].finalChainCheck.tipHeight = 149; },
    report => { report.cases[0].finalChainCheck.tipHash = 'f'.repeat(64); },
    report => { report.finalChain.height = 149; },
    report => { report.finalChain.checkedBlocks = 33; },
    report => { report.finalChain.bestBlockHash = 'f'.repeat(64); },
    report => { report.lowHeightRegression.cases.pop(); },
    report => { report.lowHeightRegression.passed = 15; },
    report => { report.lowHeightRegression.cases[0].caseId = 'bip34-height-2'; },
    report => { report.lowHeightRegression.cases[0].checks.opNHeightPrefix = false; },
    report => { report.cases[0].checks.fullSubsidyAndFees = false; },
    report => { report.cases[0].checks.merkleAndWitness = false; },
    report => { report.cases[0].checks.witnessTransactionIncluded = false; },
    report => { report.cases[0].checks.realWitnessFee3300 = false; },
    report => { report.cases[0].checks.duplicateRejectedAcrossClean = false; },
    report => { delete report.cases[0].witnessTxid; },
    report => { report.cases[0].feeSatoshis = 0; },
    report => { report.cleanupCompleted = false; },
    report => { report.finalProvenance.build.sha256 = 'c'.repeat(64); },
  ];
  for (const [index, mutate] of mutations.entries()) {
    const report = matrixEvidence(); mutate(report);
    assert.throws(() => assertMatrixEvidence(report, provenance), 'Matrix receipt/chain mutation ' + index + ' was accepted');
  }
});

test('matrix gate verifies the planned heights, height-128 sign extension and 149/150 subsidy boundary', () => {
  const at = (report, height) => report.cases.find(item => item.height === height);
  const mutations = [
    report => { report.cases[0].height = 103; },
    report => { at(report, 128).height = 129; },
    report => { at(report, 128).coinbaseHeightPrefixHex = '0180'; },
    report => { at(report, 149).subsidySatoshis = 2500000000; },
    report => { at(report, 150).subsidySatoshis = 5000000000; },
    report => { at(report, 149).coinbaseValueSatoshis--; },
    report => { at(report, 150).coinbaseValueSatoshis = 5000003300; },
    report => { report.coverage.widthCombinations = 8; },
    report => { report.coverage.standardCases = 8; },
    report => { report.coverage.bip310Cases = 8; },
    report => { report.coverage.witnessFeeCases = 17; },
    report => { report.coverage.firstHeight = 103; },
    report => { report.coverage.lastHeight = 119; },
    report => { report.coverage.bip34SignExtensionHeight128 = false; },
    report => { report.coverage.regtestHalving149To150 = false; },
  ];
  for (const [index, mutate] of mutations.entries()) {
    const report = matrixEvidence(); mutate(report);
    assert.throws(() => assertMatrixEvidence(report, provenance), 'Matrix boundary mutation ' + index + ' was accepted');
  }
});

function productionEvidence(checkRatio = 0) {
  const hash = value => value.toString(16).padStart(64, '0');
  const header = new bitcoin.Block();
  Object.assign(header, { version: 0x20000000, prevHash: Buffer.alloc(32, 1), merkleRoot: Buffer.alloc(32, 2),
    timestamp: 1700000000, bits: 0x207fffff, nonce: 0 });
  while (!header.checkProofOfWork()) header.nonce++;
  const blockHash = header.getId();
  const reward = (index, count) => ({ blockHash: hash(index + 1), height: 601 + index, transactionCount: count,
    subsidySatoshis: 312500000, expectedReward: 312500000 + (count - 1) * 3300,
    invalidTimeRejected: true, invalidExtranonceRejected: true, immatureRejected: true, independentlyRelayed: true });
  const spent = (index, count) => ({ blockHash: hash(index + 1), rewardSatoshis: 312500000 + (count - 1) * 3300,
    rewardConfirmations: 103, coinbaseTxid: hash(3 + index), spendTxid: hash(5 + index), spendBlockHash: hash(7 + index) });
  const utxo = { height: 108, bestblock: blockHash, muhash: hash(40), txouts: 108, total_amount: 5400 };
  const data = [reward(0, 4), reward(1, 10), spent(0, 4), spent(1, 10),
    { healthyExitCode: 0, unavailableExitCode: 1, restoredExitCode: 0, liveDuringStorageFailure: 200 },
    { sidechainHash: hash(9), confirmations: -1, recordedAsFound: true, sidechainStatus: 'orphaned', matureRewards: 2, reorgThenRestoreVerified: true },
    { configuredNetwork: 'mainnet', actualCoreChain: 'regtest', readyHttpStatus: 503, miningJobPublished: false, minerDisconnected: true },
    { blockHash: hash(10), stratumResult: true, pendingFilesBeforeKill: 1, pendingFilesAfterRestart: 0,
      recoveredDatabaseRecord: true, manuallyResubmittedToRealCore: false, activeAfterAutomaticRecovery: true },
    { cookieRotated: true, newCredentialHttpStatus: 200, oldCredentialHttpStatus: 401, samePoolProcess: true,
      livenessDuringOutage: 200, readinessDuringOutage: 503, readinessRecovered: 200, recoveredBlockHash: hash(11) },
    { speculativeHeight: 3, authoritativeHeight: 2, expiredParentRejected: true, authoritativeTemplatesTemporarilyDeferred: 10, latestSource: 'GBT' },
    { miners: 16, uniqueExtranonces: 16, lateConfirmations: -1, duplicateCode: 22, wrongOwnerCode: 21, expiredJobCode: 21,
      cleanBurstBlocks: [hash(12), hash(13), hash(14)], originalTip: hash(15), lateBlock: hash(16), currentBlock: hash(17) },
    { transactions: 10000, byteSerializationRoundtrip: true, consensusAcceptanceClaimed: false, blockWeight: 2640984 },
    { transactions: 20000, oversizedTemplateRejected: true, consensusAcceptanceClaimed: false },
    { transactionCount: 10002, payloadTransactions: 10001, coreMempoolCheckRatio: checkRatio, height: 108, blockHash,
      expectedTxidsSha256: hash(18), minedTxidsSha256: hash(18), coinbaseValueSatoshis: 6000100000,
      transactionWeight: 3735445, blockWeight: 3736469, pendingCandidates: 0, failedCandidates: 0, remainingMempool: 0,
      rejectedTransactions: [['invalid-signature', 'mandatory-script-verify-flag-failed (Non-canonical DER signature)', -26],
        ['overspend', 'bad-txns-in-belowout', -26], ['spent-input', 'bad-txns-inputs-missingorspent', -25]]
        .map(([name, reason, code], index) => ({ name, txid: hash(20 + index), allowed: false,
          rejectReason: name === 'spent-input' ? 'missing-inputs' : reason,
          submission: { httpStatus: 500, error: { code, message: reason } }, mempoolBefore: 0, mempoolAfter: 0 })),
      rejectedBlocks: [{ name: 'merkle-root', result: 'bad-txnmrklroot' }, { name: 'coinbase-reward', result: 'bad-cb-amount' },
        { name: 'witness-commitment', result: 'bad-witness-merkle-match' }],
      strictValidation: { primaryPid: 100, verifierPid: 101, checkMempool: 1, checkBlockIndex: 1, seededBlocks: 107,
        blockHash, activeChainHash: blockHash, height: 108, confirmations: 1, transactionCount: 10002,
        acceptance: { httpStatus: 200, result: null, error: null }, headerHex: Buffer.from(header.toBuffer(true)).toString('hex'),
        primaryBlockSha256: hash(30), independentBlockSha256: hash(30), verifyChainResult: true, checkLevel: 4, checkBlocks: 0,
        primaryUtxo: { ...utxo }, independentUtxo: { ...utxo } } },
  ];
  return { ...completeEvidence(3), mode: 'stress', largeMempoolCheckRatio: checkRatio, expectedCases: 14, findings: [],
    cases: PRODUCTION_CASES.map((name, index) => ({ name, status: 'passed', completedAt: '2026-11-26T12:00:09.000Z', evidence: data[index] })) };
}

test('stress gate rejects a standard-only, truncated, finding or undrained report', () => {
  const fixture = productionEvidence;
  assert.doesNotThrow(() => assertProductionEvidence(fixture(), provenance));
  for (const mutate of [report => { report.mode = 'standard'; }, report => report.cases.pop(),
    report => { report.cases[0].status = 'finding'; }, report => report.findings.push('fault'),
    report => { report.cases.at(-1).evidence.pendingCandidates = 1; }]) {
    const report = fixture(); mutate(report);
    assert.throws(() => assertProductionEvidence(report, provenance));
  }
});

test('production gate requires every mainnet-critical result, not just passed case labels', () => {
  for (let index = 0; index < PRODUCTION_CASES.length; index++) {
    const report = productionEvidence(); report.cases[index].evidence = {};
    assert.throws(() => assertProductionEvidence(report, provenance), 'Empty evidence passed for ' + PRODUCTION_CASES[index]);
  }
  for (const mutate of [
    report => { report.schemaVersion = 2; }, report => { delete report.cases[0].completedAt; },
    report => { report.cases[0].evidence.expectedReward--; }, report => { report.cases[1].evidence.immatureRejected = false; },
    report => { report.cases[2].evidence.rewardConfirmations = 99; }, report => { report.cases[3].evidence.blockHash = '0'.repeat(64); },
    report => { report.cases[4].evidence.unavailableExitCode = 0; }, report => { report.cases[5].evidence.reorgThenRestoreVerified = false; },
    report => { report.cases[6].evidence.miningJobPublished = true; }, report => { report.cases[7].evidence.manuallyResubmittedToRealCore = true; },
    report => { report.cases[8].evidence.samePoolProcess = false; }, report => { report.cases[9].evidence.expiredParentRejected = false; },
    report => { report.cases[10].evidence.wrongOwnerCode = 0; }, report => { report.cases[11].evidence.byteSerializationRoundtrip = false; },
    report => { report.cases[12].evidence.oversizedTemplateRejected = false; },
  ]) { const report = productionEvidence(); mutate(report); assert.throws(() => assertProductionEvidence(report, provenance)); }
});

test('large mempool gate requires actual negative controls and an independent strict consensus/UTXO check', () => {
  for (const mutate of [
    item => { delete item.coreMempoolCheckRatio; }, item => { item.coreMempoolCheckRatio = 1; },
    item => { item.payloadTransactions = 10000; }, item => { item.coinbaseValueSatoshis++; },
    item => { item.blockWeight = 4000001; }, item => { item.minedTxidsSha256 = 'f'.repeat(64); },
    item => { item.rejectedTransactions.pop(); }, item => { item.rejectedTransactions[0].allowed = true; },
    item => { item.rejectedTransactions[1].submission.error = null; }, item => { item.rejectedTransactions[2].mempoolAfter = 1; },
    item => { item.rejectedBlocks[0].result = null; }, item => { item.rejectedBlocks[1].result = 'duplicate'; },
    item => { item.rejectedBlocks.pop(); }, item => { delete item.strictValidation; },
    item => { item.strictValidation.verifierPid = item.strictValidation.primaryPid; },
    item => { item.strictValidation.checkMempool = 0; }, item => { item.strictValidation.checkBlockIndex = 0; },
    item => { item.strictValidation.acceptance.result = 'rejected'; }, item => { item.strictValidation.verifyChainResult = false; },
    item => { item.strictValidation.checkLevel = 3; }, item => { item.strictValidation.checkBlocks = 1; },
    item => { item.strictValidation.independentBlockSha256 = 'e'.repeat(64); },
    item => { item.strictValidation.headerHex = '00'.repeat(80); }, item => { item.strictValidation.confirmations = 0; },
    item => { item.strictValidation.independentUtxo.muhash = 'd'.repeat(64); },
    item => { item.strictValidation.independentUtxo.bestblock = '0'.repeat(64); },
    item => { item.strictValidation.independentUtxo.txouts++; },
    item => { item.strictValidation.independentUtxo.total_amount++; },
  ]) { const report = productionEvidence(); mutate(report.cases.at(-1).evidence); assert.throws(() => assertProductionEvidence(report, provenance)); }
  const strict = productionEvidence(1);
  assert.doesNotThrow(() => assertProductionEvidence(strict, provenance, undefined, 1));
  assert.throws(() => assertProductionEvidence(strict, provenance));
  strict.cases.at(-1).evidence.coreMempoolCheckRatio = 0;
  assert.throws(() => assertProductionEvidence(strict, provenance, undefined, 1));
});

function p2pEvidence() {
  function makeHeader(parent, height) {
    const bytes = Buffer.alloc(80);
    bytes.writeUInt32LE(0x20000000, 0);
    Buffer.from(parent, 'hex').reverse().copy(bytes, 4);
    bytes.fill(height, 36, 68);
    bytes.writeUInt32LE(1795694400 + height, 68);
    bytes.writeUInt32LE(0x207fffff, 72);
    let hash;
    for (let nonce = 0; ; nonce++) {
      bytes.writeUInt32LE(nonce, 76);
      const first = createHash('sha256').update(bytes).digest();
      hash = createHash('sha256').update(first).digest().reverse().toString('hex');
      if (BigInt('0x' + hash) <= (0x7fffffn << 232n)) break;
    }
    return { hash, parent, height, confirmations: 1, header: bytes.toString('hex'),
      inferredHeight: height, bits: '207fffff', exactCoreHeader: true, proofOfWork: true, activeChain: true };
  }
  const firstHeader = makeHeader('1'.repeat(64), 2);
  const secondHeader = makeHeader(firstHeader.hash, 3);
  const wire = (hash, at) => ({ at, topic: 'hashblock', bytes: 32, hash, sequenceFrameBytes: 4 });
  const refresh = (hash, at) => ({ at, reason: 'ZMQ hashblock', previousBlockHash: hash });
  const before = { wire: wire(firstHeader.hash, '2026-11-26T12:00:02.100Z'),
    refresh: refresh(firstHeader.hash, '2026-11-26T12:00:02.200Z'),
    actualCoreRpc: true, longpollCannotSatisfyZmqAssertion: true };
  const after = { wire: wire(secondHeader.hash, '2026-11-26T12:00:07.100Z'),
    refresh: refresh(secondHeader.hash, '2026-11-26T12:00:07.200Z'),
    actualCoreRpc: true, longpollCannotSatisfyZmqAssertion: true };
  const endpoint = '127.0.0.1:18444';
  const mergeParent = makeHeader(secondHeader.hash, 4);
  const miningParent = makeHeader(mergeParent.hash, 5);
  const payoutScript = Buffer.from('0014' + '44'.repeat(20), 'hex');
  const coinbase = new bitcoin.Transaction();
  coinbase.version = 2;
  coinbase.addInput(Buffer.alloc(32), 0xffffffff, 0xffffffff,
    bitcoin.script.compile([bitcoin.script.number.encode(6)]));
  coinbase.addOutput(payoutScript, BigInt(5000000000));
  const candidate = new bitcoin.Block();
  candidate.version = 0x20000000;
  candidate.prevHash = Buffer.from(miningParent.hash, 'hex').reverse();
  candidate.merkleRoot = coinbase.getHash();
  candidate.timestamp = 1795694410;
  candidate.bits = 0x207fffff;
  candidate.transactions = [coinbase];
  let candidateHash;
  for (candidate.nonce = 0; ; candidate.nonce++) {
    candidateHash = Buffer.from(candidate.getHash()).reverse().toString('hex');
    if (BigInt('0x' + candidateHash) <= (0x7fffffn << 232n)) break;
  }
  const combination = {
    policyBoundary: 'controlled-mainnet-policy-on-real-regtest', realCoreWire: true,
    regtestPolicyRejected: true, fastJobPublished: true, duplicateWinnerPreserved: true,
    duplicateAnnouncements: 16, cleanCoalesced: true, coalescedNotifications: 1,
    oldJobsRetained: true, coinbaseOnly: true, coreAccepted: true, activeChain: true,
    fullSubsidyAndPayout: true, blockHash: candidateHash, parentHash: miningParent.hash,
    height: 6, transactionCount: 1, header: Buffer.from(candidate.toBuffer(true)).toString('hex'),
    rawBlock: candidate.toHex(), parentHeader: miningParent.header,
    payoutAddress: bitcoin.address.fromOutputScript(payoutScript, bitcoin.networks.regtest),
    payoutScript: Buffer.from(payoutScript).toString('hex'), coinbaseSatoshis: 5000000000,
    parentPeer: endpoint, transportNetwork: 'regtest', policyNetwork: 'mainnet', consensusNetwork: 'regtest',
    coreSubmission: { blockHash: candidateHash, httpStatus: 200, error: null, result: null,
      completed: true, completedAt: '2026-11-26T12:00:08.500Z' },
    finalChainCheck: { activeChainHash: candidateHash, height: 6, confirmations: 1 },
    merge: { parentHash: mergeParent.hash, initialJobId: 'initial', fastJobId: 'fast',
      fullJobId: 'full', fullSource: 'GBT', cleanJobs: true },
    cleanupCompleted: true, sessionSignalsAborted: true, peerTaskSettled: true,
  };
  const evidence = {
    handshake: { endpoint, network: 'regtest', compiledService: true,
      corePeer: { id: 0, subver: '/solo-pool:1.0/', version: 70016, inbound: true, transport: 'v1' } },
    header: firstHeader, 'zmq-before-restart': before,
    'core-restart': { oldPid: 1001, newPid: 1002, cookieRotated: true, sameDataDirectory: true,
      sameServiceInstance: true, oldSessionAborted: true, connectedSessions: 2, corePeerId: 0 },
    'reconnected-header': secondHeader, 'zmq-after-restart': after,
    'fast-job-combination': combination,
    abort: { elapsedMs: 2, allSessionSignalsAborted: true, remainingCoreSoloPoolPeers: 0, runPeerSettled: true },
  };
  const completedSeconds = ['01', '02', '03', '06', '07', '08', '09', '09.500'];
  return { ...completeEvidence(2), executableSha256: 'c'.repeat(64), endpoint,
    expectedCases: [...P2P_CASES],
    cases: P2P_CASES.map((id, index) => ({ id, status: 'passed', evidence: evidence[id],
      completedAt: '2026-11-26T12:00:' + completedSeconds[index] + (index === 7 ? 'Z' : '.000Z') })),
    ownedProcesses: [1001, 1002].map((pid, index) => ({ pid, generation: index + 1, exited: true,
      exitCode: 0, signal: null, dataDirectory: 'isolated-core-data',
      startedAt: index === 0 ? '2026-11-26T12:00:00.100Z' : '2026-11-26T12:00:04.000Z' })),
    peerEvents: [
      { peer: endpoint, state: 'connected', at: '2026-11-26T12:00:00.900Z' },
      { peer: endpoint, state: 'failed', at: '2026-11-26T12:00:03.100Z' },
      { peer: endpoint, state: 'connecting', at: '2026-11-26T12:00:04.900Z' },
      { peer: endpoint, state: 'connected', at: '2026-11-26T12:00:05.000Z' },
    ],
    wireEvents: [structuredClone(before.wire), structuredClone(after.wire)],
    zmqRefreshes: [structuredClone(before.refresh), structuredClone(after.refresh)] };
}

test('P2P gate requires both ZMQ assertions, restart, closed owned processes and matching build', () => {
  const fixture = p2pEvidence;
  assert.doesNotThrow(() => assertP2pEvidence(fixture(), provenance));
  for (const mutate of [report => { report.cases = report.cases.filter(item => item.id !== 'zmq-after-restart'); },
    report => report.ownedProcesses.pop(), report => { report.ownedProcesses[0].exited = false; },
    report => { report.provenance.source.sha256 = 'd'.repeat(64); }]) {
    const report = fixture(); mutate(report);
    assert.throws(() => assertP2pEvidence(report, provenance));
  }
});

test('P2P gate rejects stripped, inconsistent or merely claimed transport and recovery evidence', () => {
  const item = (report, id) => report.cases.find(testCase => testCase.id === id).evidence;
  const mutations = [
    report => { for (const testCase of report.cases) delete testCase.evidence; },
    report => { delete report.wireEvents; },
    report => { report.wireEvents = []; },
    report => { delete report.zmqRefreshes; },
    report => { report.zmqRefreshes = []; },
    report => { item(report, 'header').header = '00'.repeat(80); },
    report => { item(report, 'header').hash = 'f'.repeat(64); },
    report => { item(report, 'header').proofOfWork = false; },
    report => { item(report, 'header').activeChain = false; },
    report => { item(report, 'header').confirmations = -1; },
    report => { item(report, 'reconnected-header').parent = 'e'.repeat(64); },
    report => { item(report, 'reconnected-header').inferredHeight = 2; },
    report => { item(report, 'zmq-after-restart').wire.hash = item(report, 'header').hash; },
    report => { report.schemaVersion = 1; },
    report => { item(report, 'zmq-after-restart').wire.topic = 'sequence'; },
    report => { item(report, 'zmq-after-restart').wire.topic = 'hashtx'; },
    report => { item(report, 'zmq-after-restart').wire.bytes = 33; },
    report => { item(report, 'zmq-after-restart').wire.bytes = 41; },
    report => { item(report, 'zmq-after-restart').wire.sequenceFrameBytes = 8; },
    report => { item(report, 'zmq-after-restart').refresh.reason = 'longpoll deadline'; },
    report => { item(report, 'zmq-after-restart').refresh.reason = 'ZMQ sequence'; },
    report => { item(report, 'zmq-after-restart').refresh.previousBlockHash = item(report, 'header').hash; },
    report => { item(report, 'zmq-after-restart').actualCoreRpc = false; },
    report => { report.wireEvents.pop(); },
    report => { report.zmqRefreshes.pop(); },
    report => { item(report, 'core-restart').sameServiceInstance = false; },
    report => { item(report, 'core-restart').cookieRotated = false; },
    report => { item(report, 'core-restart').oldSessionAborted = false; },
    report => { item(report, 'core-restart').newPid = item(report, 'core-restart').oldPid; },
    report => { report.ownedProcesses[1].pid = 9999; },
    report => { report.ownedProcesses[1].dataDirectory = 'different-core'; },
    report => { report.ownedProcesses[0].exitCode = null; },
    report => { report.ownedProcesses[0].exited = 'true'; },
    report => { report.peerEvents = report.peerEvents.filter(event => event.state !== 'failed'); },
    report => { report.peerEvents.pop(); },
    report => { item(report, 'abort').remainingCoreSoloPoolPeers = 1; },
    report => { item(report, 'abort').allSessionSignalsAborted = false; },
    report => { item(report, 'abort').runPeerSettled = false; },
    report => { item(report, 'abort').elapsedMs = 10001; },
  ];
  for (const [index, mutate] of mutations.entries()) {
    const report = p2pEvidence(); mutate(report);
    assert.throws(() => assertP2pEvidence(report, provenance), 'P2P evidence mutation ' + index + ' was accepted');
  }
});

test('fast combination gate requires real bytes, payout, clean merge, receipt and policy boundaries', () => {
  const item = report => report.cases.find(testCase => testCase.id === 'fast-job-combination').evidence;
  const mutations = [
    report => { report.cases = report.cases.filter(testCase => testCase.id !== 'fast-job-combination'); },
    report => { item(report).realCoreWire = false; },
    report => { item(report).regtestPolicyRejected = false; },
    report => { item(report).policyBoundary = 'mainnet-end-to-end'; },
    report => { item(report).transportNetwork = 'mainnet'; },
    report => { item(report).consensusNetwork = 'mainnet'; },
    report => { item(report).parentPeer = 'different-peer:8333'; },
    report => { item(report).rawBlock = '00'.repeat(100); },
    report => { item(report).header = '00'.repeat(80); },
    report => { item(report).parentHeader = '00'.repeat(80); },
    report => { item(report).payoutScript = '0014' + '55'.repeat(20); },
    report => { item(report).coinbaseSatoshis--; },
    report => { item(report).transactionCount = 2; },
    report => { item(report).coreSubmission.result = 'duplicate'; },
    report => { delete item(report).coreSubmission.completedAt; },
    report => { item(report).finalChainCheck.activeChainHash = 'f'.repeat(64); },
    report => { item(report).finalChainCheck.confirmations = 0; },
    report => { item(report).merge.cleanJobs = false; },
    report => { item(report).merge.fullJobId = item(report).merge.fastJobId; },
    report => { item(report).oldJobsRetained = false; },
    report => { item(report).duplicateWinnerPreserved = false; },
    report => { item(report).cleanupCompleted = false; },
  ];
  assert.doesNotThrow(() => assertP2pEvidence(p2pEvidence(), provenance));
  for (const [index, mutate] of mutations.entries()) {
    const report = p2pEvidence(); mutate(report);
    assert.throws(() => assertP2pEvidence(report, provenance), 'Fast evidence mutation ' + index + ' was accepted');
  }
});

test('each real-Core gate validates schema, timestamps and membership in its current release step', () => {
  const timeWindow = { startedAt: '2026-11-26T11:59:59.000Z', completedAt: '2026-11-26T12:00:11.000Z' };
  const validators = [[matrixEvidence, assertMatrixEvidence], [productionEvidence, assertProductionEvidence],
    [p2pEvidence, assertP2pEvidence]];
  for (const [fixture, validate] of validators) {
    assert.doesNotThrow(() => validate(fixture(), provenance, timeWindow));
    for (const mutate of [
      report => { delete report.schemaVersion; },
      report => { report.schemaVersion = 99; },
      report => { delete report.startedAt; },
      report => { delete report.completedAt; },
      report => { report.startedAt = 'not-a-date'; },
      report => { report.startedAt = '2026-02-30T12:00:00.000Z'; },
      report => { report.completedAt = '2026-11-26T11:59:58.000Z'; },
      report => { report.error = { message: 'Earlier failure' }; },
    ]) {
      const report = fixture(); mutate(report);
      assert.throws(() => validate(report, provenance, timeWindow));
    }
    assert.throws(() => validate(fixture(), provenance, {
      ...timeWindow, startedAt: '2026-11-26T12:00:00.001Z',
    }), /outside this validation run/);
    assert.throws(() => validate(fixture(), provenance, {
      ...timeWindow, completedAt: '2026-11-26T12:00:09.999Z',
    }), /outside this validation run/);
    assert.throws(() => validate(fixture(), provenance, { ...timeWindow, completedAt: undefined }));
  }
  const stale = matrixEvidence();
  stale.startedAt = '2026-11-25T12:00:00.000Z';
  stale.completedAt = '2026-11-25T12:00:10.000Z';
  for (const row of [...stale.lowHeightRegression.cases, ...stale.cases]) {
    for (const field of ['startedAt', 'completedAt']) row[field] = row[field].replace('2026-11-26', '2026-11-25');
    row.coreSubmission.receivedAt = row.coreSubmission.receivedAt.replace('2026-11-26', '2026-11-25');
  }
  assert.doesNotThrow(() => assertMatrixEvidence(stale, provenance));
  assert.throws(() => assertMatrixEvidence(stale, provenance, timeWindow), /outside this validation run/,
    'A complete report with matching source/build still must belong to this release invocation');
});

test('independent miner gate requires raw-byte cross-checks, six final blocks and stopped children', () => {
  function fixture() {
    const blocks = Array.from({ length: 6 }, (_, index) => {
      const bytes = Buffer.alloc(80, index);
      const first = createHash('sha256').update(bytes).digest();
      const hash = createHash('sha256').update(first).digest().reverse().toString('hex');
      return { height: 102 + index, hash, header: bytes.toString('hex'), versionRolling: index % 2 === 1,
        activeChainVerified: true, independentRawTransactionsVerified: true, bip34AndScriptSigVerified: true,
        witnessCommitmentVerified: true, stratumSubmit: { result: true }, duplicateAfterClean: { error: [22] },
        finalChainCheck: { activeChainHash: hash, height: 102 + index, confirmations: 6 - index },
        transactionCount: index === 0 ? 4 : 1, feeTxids: index === 0 ? ['1', '2', '3'] : [],
        coinbaseSatoshis: 5000000000 + (index === 0 ? 9900 : 0) };
    });
    return { ...completeEvidence(), status: 'stopped', testStatus: 'passed', once: true, network: 'regtest',
      requestedBlocks: 6, blocks, finalChain: { checkedBlocks: 6, height: 107, hash: blocks.at(-1).hash },
      bitcoindSha256: 'c'.repeat(64), ownedProcesses: [{ pid: 100, exitCode: 0 }, { pid: 101, exitCode: 1 }] };
  }
  assert.doesNotThrow(() => assertPythonEvidence(fixture(), provenance));
  for (const mutate of [report => { report.testStatus = 'failed'; }, report => { report.once = false; },
    report => report.blocks.pop(), report => { report.blocks[0].independentRawTransactionsVerified = false; },
    report => { report.blocks[0].witnessCommitmentVerified = false; },
    report => { report.blocks[0].coinbaseSatoshis--; }, report => { report.blocks[0].header = 'ff'.repeat(80); },
    report => { report.blocks[0].finalChainCheck.confirmations = -1; },
    report => { report.ownedProcesses[1].exitCode = null; },
    report => { report.provenance.build.sha256 = 'f'.repeat(64); }]) {
    const report = fixture(); mutate(report);
    assert.throws(() => assertPythonEvidence(report, provenance));
  }
});
