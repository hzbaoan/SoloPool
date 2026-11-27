// Six local checks, then six real-Core/independent checks on ONE build.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { captureProvenance } = require('./regtest.cjs');
const { findNpmCli } = require('./npm-cli.cjs');
const { assertMatrixEvidence, assertProductionEvidence, assertP2pEvidence, assertPythonEvidence } = require('./release-evidence.cjs');
const root = path.resolve(__dirname, '..');
const STAGES = Object.freeze([
  'safety', 'build', 'regression', 'ui', 'smoke', 'backpressure',
  'all', 'extranonce', 'p2p-fast', 'encoding', 'independent-miner', 'production',
]);

function parseOptions(args) {
  const options = { offline: false, strictMempool: false, list: false, help: false, output: null };
  for (const arg of args) {
    if (arg === '--offline') options.offline = true;
    else if (arg === '--strict-mempool') options.strictMempool = true;
    else if (arg === '--list') options.list = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else {
      assert(!arg.startsWith('-'), 'Unknown argument: ' + arg);
      assert(!options.output, 'Specify only one output directory');
      options.output = path.resolve(root, arg);
    }
  }
  assert(!options.offline || !options.strictMempool, '--strict-mempool requires the full production profile');
  return options;
}

function createPlan(options, npm) {
  const python = process.env.PYTHON_PATH || 'python';
  const node = args => ({ executable: process.execPath, args });
  const npmRun = name => node([npm, 'run', name]);
  const pythonRun = args => ({ executable: python, args: ['-B', ...args] });
  const output = options.output;
  const plan = [
    { name: 'safety', commands: [npmRun('lint'), npmRun('check:versions'), npmRun('audit:production'), npmRun('check:deployment'),
      node(['--test', 'test/release-gates.test.cjs', 'test/regtest-plan.test.cjs',
        'test/benchmark-gc.test.cjs', 'test/load-config.test.cjs', 'test/validation-runner.test.cjs', 'test/native-test-kit.test.cjs'])] },
    { name: 'build', commands: [npmRun('typecheck'),
      node(['scripts/build.cjs', 'server']), node(['scripts/build.cjs', 'tests']), npmRun('build:ui')] },
    { name: 'regression', commands: [node(['--test', 'packages/shared/test/validation.test.cjs']),
      node(['scripts/run-tests.cjs'])] },
    { name: 'ui', commands: [npmRun('test:ui')] },
    { name: 'smoke', commands: [node(['scripts/smoke.cjs'])] },
    { name: 'backpressure', commands: [node(['scripts/test-stratum-backpressure.cjs'])] },
    { name: 'all', commands: [node(['scripts/regtest.cjs'])] },
    { name: 'extranonce', commands: [node(['scripts/regtest.cjs', '--extranonce-matrix', '--output', path.join(output, 'extranonce.json')])] },
    { name: 'p2p-fast', commands: [node(['scripts/p2p-regtest.cjs', '--output', path.join(output, 'p2p.json')])] },
    { name: 'encoding', commands: [pythonRun(['test/independent-miner.test.py'])] },
    { name: 'independent-miner', commands: [pythonRun(['scripts/live-regtest.py', '--once', '--api-port', '0',
      '--stratum-port', '0', '--run-dir', path.join(output, 'independent')])] },
    { name: 'production', commands: [node(['scripts/production-audit.cjs', path.join(output, 'production.json'), '--stress',
      ...(options.strictMempool ? ['--strict-mempool'] : [])])] },
  ];
  assert.deepEqual(plan.map(step => step.name), STAGES);
  return options.offline ? plan.slice(0, 6) : plan;
}

function assertReleaseEvidence(output, provenance, steps, expectedMempoolCheckRatio = 0) {
  for (const [name, file, verify] of [
    ['extranonce', 'extranonce.json', assertMatrixEvidence],
    ['p2p-fast', 'p2p.json', assertP2pEvidence],
    ['independent-miner', 'independent/python-live-summary.json', assertPythonEvidence],
    ['production', 'production.json', (report, version, window) => assertProductionEvidence(report, version, window, expectedMempoolCheckRatio)],
  ]) {
    const step = steps.find(step => step.name === name);
    assert(step?.status === 'passed', 'Missing successful stage: ' + name);
    verify(JSON.parse(fs.readFileSync(path.join(output, file), 'utf8')), provenance, step);
  }
}

async function main(options) {
  assert.equal(process.versions.node.split('.')[0], '26', 'Validation requires the project Node.js 26 runtime');
  options.output ||= path.join(root, 'artifacts', (options.offline ? 'check-' : 'release-') + new Date().toISOString().replace(/[:.]/g, '-'));
  const plan = createPlan(options, findNpmCli());
  if (options.list) { console.log(plan.map((step, index) => `${index + 1}. ${step.name}`).join('\n')); return; }
  const target = path.join(options.output, 'release-summary.json');
  assert(!fs.existsSync(target), 'Use a new output directory; refusing to overwrite prior evidence: ' + target);
  fs.mkdirSync(options.output, { recursive: true });
  const report = { schemaVersion: 3, profile: options.offline ? 'check' : 'production', status: 'running',
    node: process.version, platform: process.platform, startedAt: new Date().toISOString(),
    expectedStages: plan.length, strictMempool: options.strictMempool, initialProvenance: captureProvenance(), steps: [] };
  const save = () => {
    fs.writeFileSync(target + '.tmp', JSON.stringify(report, null, 2) + '\n');
    fs.renameSync(target + '.tmp', target);
  };
  async function run(step) {
    console.log(`RUN ${report.steps.length + 1}/${plan.length}: ${step.name}`);
    const record = { name: step.name, startedAt: new Date().toISOString(), status: 'running' };
    report.steps.push(record); save();
    const logPath = path.join(options.output, step.name + '.log');
    const log = fs.openSync(logPath, 'w');
    try {
      for (const command of step.commands) {
        const code = await new Promise((resolve, reject) => {
          const child = spawn(command.executable, command.args, { cwd: root, windowsHide: true,
            env: { ...process.env, NODE_BINARY: process.execPath,
              PRODUCTION_AUDIT_OUTPUT: path.join(options.output, 'production-dependency-audit.json') },
            stdio: ['ignore', log, log] });
          child.once('error', reject);
          child.once('exit', (code, signal) => signal ? reject(new Error(step.name + ' terminated: ' + signal)) : resolve(code));
        });
        assert.equal(code, 0, step.name + ' failed; see ' + logPath);
      }
      record.status = 'passed';
    } catch (error) { record.status = 'failed'; throw error; }
    finally {
      fs.closeSync(log);
      record.completedAt = new Date().toISOString();
      record.durationMs = Date.parse(record.completedAt) - Date.parse(record.startedAt);
      save();
    }
    console.log(`PASS: ${step.name} (${(record.durationMs / 1000).toFixed(1)}s)`);
  }
  try {
    for (const step of plan) {
      await run(step);
      if (step.name === 'build') {
        report.provenance = captureProvenance();
        assert.equal(report.initialProvenance.source.sha256, report.provenance.source.sha256, 'Sources changed during checks/build');
        save();
      }
    }
    assert.deepEqual(report.steps.map(step => step.name), plan.map(step => step.name));
    assert(report.steps.every(step => step.status === 'passed'));
    report.finalProvenance = captureProvenance();
    for (const area of ['source', 'build']) assert.equal(report.provenance[area].sha256,
      report.finalProvenance[area].sha256, area + ' changed during validation');
    if (!options.offline) assertReleaseEvidence(options.output, report.provenance, report.steps, options.strictMempool ? 1 : 0);
    report.status = 'passed';
  } catch (error) {
    report.status = 'failed'; report.error = error.message; process.exitCode = 1;
    console.error(error.message);
  } finally {
    report.completedAt = new Date().toISOString();
    report.durationMs = Date.parse(report.completedAt) - Date.parse(report.startedAt);
    save();
    console.log(`REPORT: ${target}`);
  }
}

module.exports = { STAGES, parseOptions, createPlan, assertReleaseEvidence };
if (require.main === module) {
  Promise.resolve().then(() => {
    const options = parseOptions(process.argv.slice(2));
    if (options.help) console.log('Usage: npm run validate:production -- [new-output-directory] [--list] [--strict-mempool]\n       npm run check -- [new-output-directory]');
    else return main(options);
  }).catch(error => { console.error(error.message); process.exitCode = 1; });
}
