// Audit both shipped browser dependencies and server dependencies from the lockfile.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { assertCleanProductionAudit } = require('./audit-policy.cjs');
const { findNpmCli } = require('./npm-cli.cjs');
const root = path.resolve(__dirname, '..');
try {
  const npm = findNpmCli();
  const result = spawnSync(process.execPath, [npm, 'audit', '--omit=dev', '--json'], {
    cwd: root, windowsHide: true, encoding: 'utf8', timeout: 120000, maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  const report = JSON.parse(result.stdout);
  const requestedOutput = process.argv[2] || process.env.PRODUCTION_AUDIT_OUTPUT;
  if (requestedOutput) {
    const output = path.resolve(requestedOutput);
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, JSON.stringify(report, null, 2) + '\n');
  }
  const counts = assertCleanProductionAudit(result.status, report);
  console.log(JSON.stringify({ status: 'passed', scope: 'all-production-workspaces', vulnerabilities: counts }));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
