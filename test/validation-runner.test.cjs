const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { STAGES, parseOptions, createPlan, assertReleaseEvidence } = require('../scripts/validate-production.cjs');

const options = { output: path.resolve('artifacts/example'), offline: false };
const commands = plan => plan.flatMap(stage => stage.commands.map(command => command.args));

test('the release runs twelve distinct stages and keeps every real-Core scenario', () => {
  const plan = createPlan(options, '/npm-cli.js');
  assert.deepEqual(plan.map(stage => stage.name), STAGES);
  assert.equal(new Set(STAGES).size, 12);
  const args = commands(plan);
  for (const script of ['scripts/regtest.cjs', 'scripts/p2p-regtest.cjs', 'scripts/production-audit.cjs',
    'scripts/live-regtest.py', 'test/independent-miner.test.py']) assert(args.some(command => command.includes(script)));
  assert.equal(args.filter(command => command.includes('scripts/regtest.cjs')).length, 2);
  assert(args.find(command => command.includes('scripts/production-audit.cjs')).includes('--stress'));
  assert(args.find(command => command.includes('scripts/live-regtest.py')).includes('--once'));
});

test('local checks are the same six-stage prefix without Core or Python requirements', () => {
  const local = createPlan({ ...options, offline: true }, '/npm-cli.js');
  assert.deepEqual(local, createPlan(options, '/npm-cli.js').slice(0, 6));
  assert(commands(local).every(command => !command.some(arg => /regtest\.cjs|\.py$/.test(arg))));
});

test('one shared build, one production build and one native regression pass replace repeated orchestration', () => {
  const plan = createPlan(options, '/npm-cli.js');
  const args = commands(plan);
  assert(plan[0].commands.some(command => command.args.includes('lint')), 'Lint must run in the release safety stage');
  assert.equal(args.filter(command => command.includes('scripts/run-tests.cjs')).length, 1);
  assert.equal(args.filter(command => command.includes('scripts/build.cjs') && command.includes('server')).length, 1);
  assert.equal(args.filter(command => command.includes('build:ui')).length, 1);
  assert.equal(args.filter(command => command.includes('typecheck')).length, 1);
  assert(!args.some(command => command.some(arg => /repeat-server|production-runtime-check|test:e2e/.test(arg))));
  const pkg = require('../package.json');
  assert.equal(pkg.scripts.typecheck.match(/build:shared/g).length, 1);
  assert.match(pkg.scripts['typecheck:server'], /-p tsconfig\.json --noEmit/);
  const runner = fs.readFileSync(path.resolve(__dirname, '../scripts/run-tests.cjs'), 'utf8');
  assert(runner.includes('--test-concurrency=1'));
  assert(runner.includes('.spec|e2e-spec') || runner.includes('(spec|e2e-spec)'));
});

test('CLI rejects misspelled flags and duplicate output paths instead of silently skipping checks', () => {
  assert.equal(parseOptions([]).offline, false);
  assert.equal(parseOptions(['--offline']).offline, true);
  assert.equal(parseOptions(['--list']).list, true);
  assert.equal(parseOptions(['artifacts/run']).output, path.resolve('artifacts/run'));
  for (const args of [['--skip-build'], ['--skip-core'], ['--ofline'], ['artifacts/a', 'artifacts/b']]) {
    assert.throws(() => parseOptions(args));
  }
});

test('strict mode keeps all twelve stages and forwards an explicit mempool check to the production fixture', () => {
  const strictOptions = parseOptions(['--strict-mempool', 'artifacts/strict']);
  assert.equal(strictOptions.strictMempool, true);
  const plan = createPlan(strictOptions, '/npm-cli.js');
  assert.deepEqual(plan.map(step => step.name), STAGES);
  assert.deepEqual(plan.slice(0, -1), createPlan({ ...strictOptions, strictMempool: false }, '/npm-cli.js').slice(0, -1));
  assert(plan.at(-1).commands[0].args.includes('--strict-mempool'));
  assert(plan.at(-1).commands[0].args.includes('--stress'));
  assert.throws(() => parseOptions(['--offline', '--strict-mempool']), /full production profile/);
});

test('the production CLI fails before starting Core for a misspelled strict flag or conflicting arguments', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'solo-pool-cli-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const output = path.join(directory, 'report.json');
  for (const args of [[output, '--stict-mempool'], [output, '--strict-mempool'], [output, 'another.json', '--stress']]) {
    const result = spawnSync(process.execPath, ['scripts/production-audit.cjs', ...args],
      { cwd: path.resolve(__dirname, '..'), encoding: 'utf8', timeout: 10000, windowsHide: true });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Unknown argument|requires --stress|one output file/);
    assert.equal(fs.existsSync(output), false);
  }
});

test('missing, failed and truncated real-Core receipts cannot pass the unified release gate', t => {
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'solo-pool-gate-'));
  t.after(() => fs.rmSync(output, { recursive: true, force: true }));
  assert.throws(() => assertReleaseEvidence(output, {}, []), /Missing successful stage/);
  assert.throws(() => assertReleaseEvidence(output, {}, [{ name: 'extranonce', status: 'failed' }]), /Missing successful stage/);
  assert.throws(() => assertReleaseEvidence(output, {}, [{ name: 'extranonce', status: 'passed' }]), /ENOENT/);
  fs.writeFileSync(path.join(output, 'extranonce.json'), JSON.stringify({ status: 'passed' }));
  assert.throws(() => assertReleaseEvidence(output, {}, [{ name: 'extranonce', status: 'passed' }]), /schema/);
});
