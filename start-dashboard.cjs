const path = require('node:path');
const net = require('node:net');
const root = __dirname;
require('dotenv').config({path: path.join(root, '.env'), quiet: true});
require('./runtime-config.cjs').configure(root);
process.chdir(root);
const port = Number(process.env.MANAGER_PORT);
const host = process.env.MANAGER_HOST;
// Fail before starting a second manager that could own the same data/profiles.
const probe = net.createServer();
probe.once('error', error => {
  console.error(`Cannot start dashboard on ${host}:${port}: ${error.message}`);
  process.exitCode = 1;
});
probe.listen(port, host, () => probe.close(async () => {
  console.log('CloakBrowser dashboard: http://' + host + ':' + port);
  console.log('Use Add bot in the dashboard. No webinar is joined automatically.');
  if (process.env.DASHBOARD_SKIP_BROWSER_PREFLIGHT_FOR_TEST !== '1') {
    try {
      const result = await require('./scripts/browser-preflight.cjs').run();
      console.log(`[dashboard] blank Cloak browser preflight ${result.ok?'passed':'failed'}; no Zoom page opened`);
    } catch (error) { console.error('[dashboard] blank browser preflight unavailable:', String(error.message||error).split('\n')[0]); }
  }
  require('./bridge/manager/index.js');
}));
