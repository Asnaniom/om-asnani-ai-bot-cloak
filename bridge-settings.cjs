const fs = require('node:fs');
const path = require('node:path');
const ENGINES = {cloak: 'CloakBrowser', stock: 'Chrome / Playwright'};
function readEngine(dataDir, fallback = 'cloak') {
  try {
    const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'browser-settings.json'), 'utf8'));
    if (Object.hasOwn(ENGINES, saved.engine)) return saved.engine;
  } catch {}
  return Object.hasOwn(ENGINES, fallback) ? fallback : 'cloak';
}
function saveEngine(dataDir, engine) {
  if (typeof engine !== 'string' || !Object.hasOwn(ENGINES, engine)) throw new Error('Choose CloakBrowser or Chrome / Playwright.');
  fs.mkdirSync(dataDir, {recursive:true});
  const file = path.join(dataDir, 'browser-settings.json');
  fs.writeFileSync(file + '.tmp', JSON.stringify({engine}) + '\n', {mode:0o600});
  fs.renameSync(file + '.tmp', file);
}
module.exports = {ENGINES, readEngine, saveEngine};
