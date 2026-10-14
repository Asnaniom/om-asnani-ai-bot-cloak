const test = require('node:test');
const assert = require('node:assert/strict');
const {execFileSync, spawnSync} = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');

test('Linux bundle records its commit and includes current dashboard modules without private data', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloak-linux-package-'));
  const archive = path.join(dir, 'source.tar.gz');
  execFileSync('python3', ['scripts/linux/package-source.py', archive], {cwd: root});
  const names = execFileSync('tar', ['-tzf', archive], {encoding:'utf8'}).trim().split('\n');
  for (const required of [
    'DEPLOYMENT_SOURCE.json', 'bridge/manager/account-availability.js',
    'bridge/manager/past-events.js', 'bridge/manager/public/free-slots.js',
    'bridge/manager/public/profiles.js', 'start-dashboard.cjs',
  ]) assert(names.includes(required), `missing ${required}`);
  assert(!names.some(name => name === '.env' || name.includes('/data/') || name.includes('/.local/')));
  const manifest = JSON.parse(execFileSync('tar', ['-xOzf', archive, 'DEPLOYMENT_SOURCE.json'], {encoding:'utf8'}));
  assert.equal(manifest.source_commit, execFileSync('git', ['rev-parse', 'HEAD'], {cwd:root, encoding:'utf8'}).trim());
  assert.equal(manifest.tracked_edits, false);
});

test('systemd renderer keeps the dashboard on localhost and rejects relative executable paths', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloak-linux-service-'));
  const output = path.join(dir, 'cloak.service');
  execFileSync('python3', ['scripts/linux/render-service.py', '--user', 'cloakbot', '--app-root', '/opt/cloak', '--node-bin', '/usr/bin/node', '--output', output], {cwd:root});
  const unit = fs.readFileSync(output, 'utf8');
  assert.match(unit, /User=cloakbot/);
  assert.match(unit, /Environment=MANAGER_HOST=127\.0\.0\.1/);
  assert.match(unit, /ExecStart=.*\/usr\/bin\/node \/opt\/cloak\/start-dashboard\.cjs/);
  const bad = spawnSync('python3', ['scripts/linux/render-service.py', '--user', 'cloakbot', '--app-root', 'relative', '--node-bin', '/usr/bin/node', '--output', output], {cwd:root});
  assert.notEqual(bad.status, 0);
});
