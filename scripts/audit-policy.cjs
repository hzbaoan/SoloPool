// A clean production audit is a release condition, never informational only.
function assertCleanProductionAudit(exitCode, report) {
  const counts = report?.metadata?.vulnerabilities;
  const levels = ['info', 'low', 'moderate', 'high', 'critical'];
  if (report?.error || !counts || ![...levels, 'total'].every(level => Number.isSafeInteger(counts[level]) && counts[level] >= 0)
    || levels.reduce((sum, level) => sum + counts[level], 0) !== counts.total) {
    throw new Error('Production dependency audit did not return a valid complete vulnerability report');
  }
  if (exitCode !== 0 || counts.total !== 0) {
    throw new Error(`Production dependency audit failed: exit=${exitCode}, total=${counts.total}, high=${counts.high}, critical=${counts.critical}`);
  }
  return counts;
}

module.exports = { assertCleanProductionAudit };
