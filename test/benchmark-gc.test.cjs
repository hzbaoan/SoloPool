'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runJsonWorker } = require('../scripts/worker-json.cjs');
const { options, treeIdentity, identity, runtimeInputs, verifyCompiledSource, inspectPendingWrites, assertChildProvenance,
  compareCorrectness, summarize } = require('../scripts/benchmark-gc.cjs');

const workerWriter = `const {writeWorkerResult}=require(${JSON.stringify(require.resolve('../scripts/worker-json.cjs'))});`;

test('worker JSON receipts are independent of synchronous and asynchronous stdout/stderr logs', () => {
  const receipt = runJsonWorker(process.execPath, ['-e', workerWriter + `
    console.log('INFO application log');
    console.error('WARN diagnostic');
    require('node:fs').writeSync(1, '{"plausible_but_not_the_result":true}\\n');
    setImmediate(() => { console.log('INFO late log'); writeWorkerResult({status:'passed',count:7}); });
  `]);
  assert.deepEqual(receipt, { status: 'passed', count: 7 });
});

test('worker result pipe transfers a large UTF-8 receipt without truncation', () => {
  const receipt = runJsonWorker(process.execPath, ['-e', workerWriter + `writeWorkerResult({data:'矿机'.repeat(50000)});`]);
  assert.equal(receipt.data, '矿机'.repeat(50000));
});

test('missing or malformed worker receipts fail even when stdout contains valid JSON', () => {
  for (const script of [
    `process.stdout.write('{"status":"passed"}');`,
    `process.stdout.write('{"status":"passed"}');require('node:fs').writeSync(3, '{"status":');`,
  ]) assert.throws(() => runJsonWorker(process.execPath, ['-e', script]), /result pipe contained invalid JSON/);
});

test('a valid worker receipt cannot hide a failed worker exit', () => {
  assert.throws(() => runJsonWorker(process.execPath, ['-e', workerWriter + `
    writeWorkerResult({status:'passed'});console.error('original failure');process.exitCode=7;
  `]), /status 7: original failure/);
});

test('worker process failures and deadlines remain failures', () => {
  assert.throws(() => runJsonWorker(path.join(os.tmpdir(), 'missing-solo-pool-worker-executable'), []), /Worker process failed/);
  assert.throws(() => runJsonWorker(process.execPath, ['-e', 'setTimeout(()=>{},10000);'], { timeout: 100 }), /ETIMEDOUT/);
});

test('GC benchmark rejects incomplete arguments and workloads above dedupe capacity', () => {
  for (const args of [['--rounds'], ['--rounds', '0'], ['--shares', '65536'], ['--scenario', 'tcp'],
    ['--owners', '-1'], ['--publications', '1'], ['--payload-bytes', '65537'],
    ['--blocked-yield-every', '0'], ['--blocked-yield-every', '5001'], ['--typo', '1']]) {
    assert.throws(() => options(args));
  }
  const parsed = options(['--reference-root', 'saved tree', '--scenario', 'shares', '--rounds', '5', '--verify-only']);
  assert.equal(parsed.referenceRoot, 'saved tree'); assert.equal(parsed.rounds, 5); assert.equal(parsed.verifyOnly, true);
  assert.equal(options([]).blockedYieldEvery, 100);
  assert.equal(options([]).referenceRoot, null);
  assert.equal(options([]).projectRoot, path.resolve(__dirname, '..'));
  assert.equal(options(['--blocked-yield-every', '1']).blockedYieldEvery, 1);
});

test('source/build identity detects byte changes and includes relative filenames', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'solo-gc-identity-'));
  try {
    fs.writeFileSync(path.join(directory, 'one.js'), 'one');
    const first = treeIdentity(directory, '.js');
    fs.writeFileSync(path.join(directory, 'one.js'), 'two');
    assert.notEqual(treeIdentity(directory, '.js').sha256, first.sha256);
    fs.writeFileSync(path.join(directory, 'one.js'), 'one');
    fs.renameSync(path.join(directory, 'one.js'), path.join(directory, 'two.js'));
    assert.notEqual(treeIdentity(directory, '.js').sha256, first.sha256);
  } finally {
    for (const entry of fs.readdirSync(directory)) fs.unlinkSync(path.join(directory, entry));
    fs.rmdirSync(directory);
  }
});

test('project identity supports migrated builds without the removed Nest CLI config', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'solo-gc-project-identity-'));
  try {
    fs.mkdirSync(path.join(directory, 'src'));
    fs.mkdirSync(path.join(directory, 'dist'));
    for (const [file, content] of [['src/index.ts', 'export const answer = 42;'],
      ['dist/index.js', 'exports.answer = 42;'], ['package.json', '{}'], ['tsconfig.json', '{}']]) {
      fs.writeFileSync(path.join(directory, file), content);
    }
    const result = identity(directory);
    assert.deepEqual(Object.keys(result.configuration), ['package.json', 'tsconfig.json']);
    assert.equal(result.source.files, 1);
    assert.equal(result.build.files, 1);
  } finally {
    fs.rmSync(directory, { recursive: true });
  }
});

test('correctness gate rejects changed header, notify, full candidate, duplicate and owner results', () => {
  const before = { headers: ['a'], notifies: ['b'], candidates: ['c'], lifetimeChecks: 1,
    behavior: { duplicateAndOwnerErrors: [22, 22, 21], accepted: 1 } };
  assert.equal(compareCorrectness(before, structuredClone(before)).status, 'passed');
  for (const field of ['headers', 'notifies', 'candidates', 'lifetimeChecks', 'behavior']) {
    const changed = structuredClone(before);
    changed[field] = field === 'lifetimeChecks' ? 0 : field === 'behavior' ? { duplicateAndOwnerErrors: [22, 22, 22] } : ['different'];
    assert.throws(() => compareCorrectness(before, changed), /correctness differs/);
  }
});

test('full compiler comparison rejects stale dist even when source/build identities remain stable', () => {
  const { spawnSync } = require('node:child_process');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'solo-gc-compiler-'));
  const sourceDirectory = path.join(directory, 'src'); const buildDirectory = path.join(directory, 'dist');
  fs.mkdirSync(sourceDirectory); fs.mkdirSync(buildDirectory);
  try {
    const source = 'export const answer = 42;\n';
    fs.writeFileSync(path.join(sourceDirectory, 'sample.ts'), source);
    fs.writeFileSync(path.join(directory, 'tsconfig.build.json'), JSON.stringify({
      compilerOptions: { target: 'ES2023', module: 'NodeNext', moduleResolution: 'NodeNext', types: [], skipLibCheck: true, rootDir: './src', outDir: './dist' },
      include: ['src/**/*.ts'],
    }));
    const compiled = spawnSync(process.execPath, [path.resolve('node_modules/typescript/bin/tsc'), '-p', path.join(directory, 'tsconfig.build.json')], { encoding: 'utf8', windowsHide: true });
    assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);
    assert.equal(verifyCompiledSource(directory).comparedJavaScriptFiles, 1);
    fs.writeFileSync(path.join(sourceDirectory, 'sample.ts'), 'export const answer = 43;\n');
    assert.throws(() => verifyCompiledSource(directory), /does not match source/);
  } finally {
    fs.unlinkSync(path.join(sourceDirectory, 'sample.ts')); fs.unlinkSync(path.join(buildDirectory, 'sample.js'));
    fs.unlinkSync(path.join(directory, 'tsconfig.build.json'));
    fs.rmdirSync(sourceDirectory); fs.rmdirSync(buildDirectory); fs.rmdirSync(directory);
  }
});

test('summary keeps callback inference distinct from measured bounded queue occupancy', () => {
  const rounds = ['reference', 'project'].map(side => ({ side, scenario: 'blocked', measurement: {
    whileBlocked: { liveTemplateWeakRefs: side === 'reference' ? 1000 : 257,
      maxPendingQueueLengthObserved: side === 'reference' ? null : 64,
      implicitPendingCallbacksEstimate: side === 'reference' ? 999 : null,
      socketDestroyed: side === 'project' }, afterDisconnect: { ownerJobs: 0 } } }));
  const summary = summarize(rounds)[0];
  assert.deepEqual(summary.projects[0].maxPendingQueueLengthObserved, [null]);
  assert.deepEqual(summary.projects[1].maxPendingQueueLengthObserved, [64]);
  assert.deepEqual(summary.projects[0].inferredPendingCallbacks, [999]);
  assert.deepEqual(summary.projects[1].inferredPendingCallbacks, [null]);
});

test('latest-wins observation reports one live slot rather than counting superseded deliveries', () => {
  const client = { pendingJobWrite: { templateId: 'last' },
    get pendingJobWriteCount() { return this.pendingJobWrite ? 1 : 0; } };
  const pending = inspectPendingWrites(client, 1000, 1);
  assert.equal(pending.deliveryMode, 'latest-wins-single-pending');
  assert.equal(pending.pendingQueueLength, 1);
  assert.equal(pending.implicitPendingCallbacksEstimate, null);
  assert.equal(pending.entriesContainOnlyPrimitiveIdsOrKinds, true);
  assert.equal(pending.inspectedEntries, 1);
  client.pendingJobWrite = undefined;
  const cleared = inspectPendingWrites(client, 1000, 2);
  assert.equal(cleared.pendingQueueLength, 0);
  assert.equal(cleared.implicitPendingCallbacksEstimate, null);
});

test('explicit FIFO observation reads actual entries and detects accidental template retention', () => {
  const client = { jobWriteQueue: [{ templateId: 'a', clearJobs: true }], pendingJobWriteCount: 1 };
  const pending = inspectPendingWrites(client, 1000, 1);
  assert.equal(pending.deliveryMode, 'explicit-fifo');
  assert.equal(pending.pendingQueueLength, 1);
  assert.equal(pending.implicitPendingCallbacksEstimate, null);
  assert.equal(pending.entriesContainOnlyPrimitiveIdsOrKinds, true);
  client.jobWriteQueue.push({ template: { block: {} } });
  assert.equal(inspectPendingWrites(client, 1000, 1).entriesContainOnlyPrimitiveIdsOrKinds, false);
  client.jobWriteQueue.length = 0;
  assert.equal(inspectPendingWrites(client, 1000, 1).pendingQueueLength, 0);
});

test('only implicit Promise-chain observation infers pending callbacks from delivery counters', () => {
  const pending = inspectPendingWrites({}, 1000, 1);
  assert.equal(pending.deliveryMode, 'promise-chain-implicit-queue');
  assert.equal(pending.pendingQueueLength, null);
  assert.equal(pending.implicitPendingCallbacksEstimate, 999);
  assert.equal(pending.inspectedEntries, 0);
  assert.equal(pending.entriesContainOnlyPrimitiveIdsOrKinds, null);
  assert.throws(() => inspectPendingWrites({ pendingJobWriteCount: 2 }, 1000, 1), /zero or one/);
});

test('worker provenance rejects changed source, shared inputs, dependency locks and harness', () => {
  const version = { source: { sha256: 'source' }, build: { sha256: 'build' } };
  const inputs = { dependencyLockSha256: 'lock', shared: { build: { sha256: 'shared' } } };
  const child = { provenance: version, runtimeInputs: inputs, harnessSha256: 'harness' };
  assertChildProvenance(child, version, inputs, 'harness');
  for (const changed of [
    { ...child, provenance: { ...version, build: { sha256: 'stale' } } },
    { ...child, runtimeInputs: { ...inputs, dependencyLockSha256: 'changed-lock' } },
    { ...child, runtimeInputs: { ...inputs, shared: { build: { sha256: 'changed-shared' } } } },
    { ...child, harnessSha256: 'changed-harness' },
  ]) assert.throws(() => assertChildProvenance(changed, version, inputs, 'harness'), /unexpected/);
});

test('runtime provenance detects both dependency locks and shared source/build/configuration changes', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'solo-gc-runtime-'));
  const files = ['package-lock.json', 'node_modules/.package-lock.json', 'packages/shared/src/index.ts',
    'packages/shared/dist/index.js', 'packages/shared/package.json', 'packages/shared/tsconfig.json'];
  try {
    for (const file of files) {
      const target = path.join(directory, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, 'original');
    }
    const original = runtimeInputs(directory);
    for (const file of files) {
      fs.writeFileSync(path.join(directory, file), 'changed');
      assert.notDeepEqual(runtimeInputs(directory), original, file + ' change must be observable');
      fs.writeFileSync(path.join(directory, file), 'original');
      assert.deepEqual(runtimeInputs(directory), original);
    }
  } finally {
    assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
    fs.rmSync(directory, { recursive: true });
  }
});
