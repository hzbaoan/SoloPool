// Exercise the Dockerfile's runtime dependency selection outside the source tree.
// This checks the native platform only; it does not build or run a Linux image.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { assertCleanProductionAudit } = require('./audit-policy.cjs');
const { findNpmCli } = require('./npm-cli.cjs');

const root = path.resolve(__dirname, '..');
const output = path.resolve(process.argv[2] || path.join(root, 'artifacts/production-runtime'));
const realCore = process.argv.includes('--real-core');
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'solo-pool-runtime-check-'));
const npm = findNpmCli();
const report = { startedAt: new Date().toISOString(), platform: process.platform, node: process.version,
  isolatedOutsideRepository: true, status: 'running', cleanupCompleted: false };
fs.mkdirSync(output, { recursive: true });

function run(label, args) {
  const result = spawnSync(process.execPath, args, { cwd: temporary, windowsHide: true,
    env: { ...process.env, NODE_ENV: 'production' }, encoding: 'utf8', timeout: 180000, maxBuffer: 8 * 1024 * 1024 });
  fs.writeFileSync(path.join(output, label + '.log'), (result.stdout || '') + (result.stderr || ''));
  report[label + 'ExitCode'] = result.status;
  if (result.error) throw result.error;
  return result;
}
try {
  assert(npm, 'npm CLI not found');
  // Install at the final location: npm uses absolute workspace junctions on Windows.
  for (const file of ['package.json', 'package-lock.json', 'ui/package.json',
    'packages/shared/package.json', 'packages/shared/dist', 'dist', 'ui/dist', 'scripts/prepare-dependencies.cjs', 'scripts/bitcoin-data.cjs', 'scripts/smoke.cjs', 'scripts/healthcheck.cjs', 'scripts/load-config.cjs', 'scripts/check-native-runtime.cjs',
    ...(realCore ? ['scripts/regtest.cjs', 'scripts/production-audit.cjs', 'scripts/p2p-regtest.cjs',
      'scripts/p2p-fast-combination.cjs'] : [])]) {
    const destination = path.join(temporary, file);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.cpSync(path.join(root, file), destination, { recursive: true });
  }
  assert.equal(run('install', [npm, 'ci', '--omit=dev', '--workspace', '@solo-pool/shared',
    '--include-workspace-root', '--no-audit', '--no-fund']).status, 0, 'Production dependency installation failed');
  assert.equal(run('native-runtime', ['scripts/check-native-runtime.cjs']).status, 0, 'Production native modules failed to load or execute');
  assert.equal(run('smoke', ['scripts/smoke.cjs']).status, 0, 'Isolated production runtime failed');
  if (realCore) {
    const evidence = path.join(output, 'real-core.json');
    const audit = run('real-core', ['scripts/production-audit.cjs', evidence]);
    const checks = JSON.parse(fs.readFileSync(evidence, 'utf8'));
    assert.equal(audit.status, 0, 'Production-only real-Core regression failed');
    assert.equal(checks.status, 'passed');
    assert.equal(checks.findings.length, 0);
    assert(checks.cleanupCompleted);
    report.realCoreStatus = checks.status;
    report.realCoreFindingCount = checks.findings.length;
    report.buildSha256 = checks.provenance.build.sha256;
  }
  const audit = run('dependency-audit', [npm, 'audit', '--omit=dev', '--workspace', '@solo-pool/shared', '--include-workspace-root', '--json']);
  const advisories = JSON.parse(audit.stdout);
  report.advisories = advisories.metadata?.vulnerabilities;
  fs.writeFileSync(path.join(output, 'dependency-audit.json'), JSON.stringify(advisories, null, 2) + '\n');
  assertCleanProductionAudit(audit.status, advisories);
  report.status = 'passed';
} catch (error) {
  report.status = 'failed'; report.error = error.message; process.exitCode = 1;
} finally {
  assert(path.resolve(temporary).startsWith(path.resolve(os.tmpdir()) + path.sep));
  assert(path.basename(temporary).startsWith('solo-pool-runtime-check-'));
  fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  report.cleanupCompleted = true;
  report.completedAt = new Date().toISOString();
  fs.writeFileSync(path.join(output, 'summary.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
}
