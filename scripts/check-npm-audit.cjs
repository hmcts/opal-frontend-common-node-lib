const { spawnSync } = require('node:child_process');
const { readFileSync } = require('node:fs');

const knownIssues = readFileSync('yarn-known-issues', 'utf8');
const ignoredAdvisories = new Set();

for (const line of knownIssues.split(/\r?\n/)) {
  if (!line.trim()) continue;

  const { children } = JSON.parse(line);
  const id = String(children?.ID);
  if (id.endsWith(' (deprecation)') && (children.URL === null || children.URL === undefined)) continue;
  if (!/^\d+$/.test(id)) throw new Error('Invalid advisory ID in yarn-known-issues');

  ignoredAdvisories.add(id);
}

const auditArgs = ['npm', 'audit', '--recursive', '--environment', 'production', '--no-deprecations'];
for (const id of ignoredAdvisories) {
  auditArgs.push('--ignore', id);
}

const audit = spawnSync('yarn', auditArgs, { stdio: 'inherit' });
if (audit.error) throw audit.error;
process.exitCode = audit.status ?? 1;
