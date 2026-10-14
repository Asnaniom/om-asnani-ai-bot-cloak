#!/usr/bin/env node
// Per-user Aqua LaunchAgent for the dashboard only. It never joins a webinar.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const {spawnSync} = require('node:child_process');

const label = 'com.omasnani.cloak-dashboard';
const root = path.resolve(__dirname, '..');
const plist = path.join(os.homedir(), 'Library', 'LaunchAgents', `${label}.plist`);
const domain = `gui/${process.getuid?.()}`;
const service = `${domain}/${label}`;
const xml = value => String(value).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[c]));

function preferredNode() {
  // LaunchAgents must not depend on Codex's private Hermes runtime. Prefer the
  // user's stable Homebrew Node when present, then fall back to this process.
  const homebrew='/opt/homebrew/bin/node';
  return fs.existsSync(homebrew)?fs.realpathSync(homebrew):fs.realpathSync(process.execPath);
}
function render({node = preferredNode(), directory = root} = {}) {
  const logs = path.join(directory, 'bridge', 'data', 'logs');
  const entry = path.join(directory, 'scripts', 'dashboard-agent-entry.cjs');
  const envPath = `${path.dirname(node)}:/usr/bin:/bin:/usr/sbin:/sbin`;
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>
  <key>Label</key><string>${xml(label)}</string>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
  <key>ProgramArguments</key><array><string>${xml(node)}</string><string>${xml(entry)}</string></array>
  <key>WorkingDirectory</key><string>${xml(directory)}</string>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(envPath)}</string></dict>
  <key>Umask</key><integer>63</integer>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>60</integer>
  <key>StandardOutPath</key><string>${xml(path.join(logs, 'dashboard-agent.out.log'))}</string>
  <key>StandardErrorPath</key><string>${xml(path.join(logs, 'dashboard-agent.err.log'))}</string>
</dict></plist>\n`;
}
function launchctl(...args) { return spawnSync('/bin/launchctl', args, {encoding:'utf8'}); }
function installed() { return fs.existsSync(plist); }
function serviceState() { const result=launchctl('print',service);return result.status===0?{loaded:true,pid:Number((result.stdout||'').match(/\bpid\s*=\s*(\d+)/)?.[1])||null}:{loaded:false,pid:null}; }
function loaded() { return serviceState().loaded; }
function matchesService(runtime,state) { return state.loaded&&Number.isInteger(state.pid)&&runtime?.managerPid===state.pid&&runtime.joinReadiness?.ok===true; }
async function registerBeforeHandoff(bootstrap,retire) { const result=bootstrap();if(result.status)return result;if(retire)await retire();return result; }
function portState() { return new Promise(resolve => { const server = net.createServer(); server.once('error', error => resolve(error.code === 'EADDRINUSE' ? 'occupied' : `check failed: ${error.code}`)); server.listen(8011, '127.0.0.1', () => server.close(() => resolve('free'))); }); }
async function identifyOwnDashboard() {
  // Only the user's interactive one-time installer may retire a prior manager.
  if (!process.stdin.isTTY) return null;
  const found=spawnSync('/usr/sbin/lsof',['-nP','-t','-iTCP:8011','-sTCP:LISTEN'],{encoding:'utf8'});
  const pids=(found.stdout||'').trim().split(/\s+/).filter(Boolean);
  if (found.status||pids.length!==1||!/^[0-9]+$/.test(pids[0])) return null;
  const pid=Number(pids[0]);
  const cwd=spawnSync('/usr/sbin/lsof',['-nP','-a','-p',String(pid),'-d','cwd','-Fn'],{encoding:'utf8'});
  const command=spawnSync('/bin/ps',['-p',String(pid),'-o','command='],{encoding:'utf8'});
  if (cwd.status||command.status||!cwd.stdout.split('\n').includes('n'+root)||!/(?:^|[\s/])(?:start-dashboard\.cjs|dashboard-agent-entry\.cjs)(?:\s|$)/.test(command.stdout)) return null;
  try {
    const [runtimeResponse,meetingsResponse]=await Promise.all([
      fetch('http://127.0.0.1:8011/api/runtime',{signal:AbortSignal.timeout(3000)}),
      fetch('http://127.0.0.1:8011/api/meetings',{signal:AbortSignal.timeout(3000)}),
    ]);
    if (!runtimeResponse.ok||!meetingsResponse.ok) return null;
    const runtime=await runtimeResponse.json(),meetings=await meetingsResponse.json();
    if (!runtime.browser||!Array.isArray(meetings.meetings)||meetings.meetings.some(m=>m.spawned_by_manager||m.status==='live'||['joining','joined','waiting'].includes(m.join_state))) return null;
    return pid;
  } catch {}
  return null;
}
async function waitReady() {
  for(let n=0;n<40;n++){
    await new Promise(resolve=>setTimeout(resolve,500));
    const state=serviceState();
    if(!state.loaded)break;
    try{
      const response=await fetch('http://127.0.0.1:8011/api/runtime',{signal:AbortSignal.timeout(1500)});
      if(!response.ok)continue;
      const runtime=await response.json();
      if(matchesService(runtime,state)){console.log('Dashboard LaunchAgent loaded; blank Cloak preflight passed and dashboard HTTP is ready. No webinar joined.');return true;}
      if(runtime.managerPid!==state.pid)continue;
      fail(`Dashboard service loaded, but Cloak browser is not ready: ${runtime.joinReadiness?.reason||'preflight result unavailable'}. No webinar joined.`);return false;
    }catch{}
  }
  fail('Dashboard service did not become ready within 20 seconds. Inspect private agent logs and status; no webinar joined.');return false;
}
function fail(message) { console.error(message); process.exitCode = 1; }

async function main(command) {
  if (process.platform !== 'darwin') return fail('This service is for macOS only.');
  if (!['install','uninstall','status','print-plist'].includes(command)) return fail('Usage: node scripts/dashboard-launch-agent.cjs install|uninstall|status|print-plist');
  if (command === 'print-plist') { process.stdout.write(render()); return; }
  if (command === 'status') { console.log(`plist: ${installed()?'installed':'absent'}; service: ${loaded()?'loaded':'not loaded'}; port 8011: ${await portState()}`); return; }
  if (command === 'uninstall') {
    if (loaded()) { const result = launchctl('bootout', service); if (result.status) return fail(`Could not stop service: ${(result.stderr||'').trim()}`); }
    if (installed()) fs.unlinkSync(plist);
    console.log('Dashboard LaunchAgent removed.'); return;
  }
  if (installed() && loaded()) { await waitReady(); return; }
  const port = await portState();
  const handoffPid = port==='occupied' ? await identifyOwnDashboard() : null;
  if (port !== 'free' && !handoffPid) return fail(port === 'occupied' ? 'Port 8011 belongs to an unverified or active dashboard. No process was killed.' : `Cannot verify port 8011 (${port}). No service was installed.`);
  if (launchctl('print', domain).status) return fail('No logged-in macOS GUI session is available. Run this from the user desktop.');
  const logs = path.join(root, 'bridge', 'data', 'logs');
  fs.mkdirSync(logs, {recursive:true, mode:0o700});
  fs.chmodSync(logs, 0o700);
  for (const name of ['dashboard-agent.out.log', 'dashboard-agent.err.log']) {
    const file = path.join(logs, name);
    if (fs.existsSync(file) && fs.statSync(file).size > 5_000_000) { fs.renameSync(file, `${file}.previous`); fs.chmodSync(`${file}.previous`, 0o600); }
    fs.closeSync(fs.openSync(file, 'a', 0o600));
    fs.chmodSync(file, 0o600);
  }
  fs.mkdirSync(path.dirname(plist), {recursive:true, mode:0o700});
  const contents = render();
  const temp = `${plist}.${process.pid}.tmp`;
  fs.writeFileSync(temp, contents, {mode:0o600});
  const check = spawnSync('/usr/bin/plutil', ['-lint', temp], {encoding:'utf8'});
  if (check.status) { fs.unlinkSync(temp); return fail(`Invalid LaunchAgent plist: ${(check.stderr||check.stdout||'').trim()}`); }
  fs.renameSync(temp, plist);
  let handoffError=null;
  const result = await registerBeforeHandoff(()=>launchctl('bootstrap', domain, plist),handoffPid?async()=>{
    try { process.kill(handoffPid,'SIGTERM'); }
    catch(error) { handoffError=`Service registered but could not stop verified previous dashboard: ${error.code||error.message}`; }
  }:null);
  if (result.status) return fail(`LaunchAgent was written but could not start: ${(result.stderr||'').trim()}. Run uninstall before retrying.`);
  if(handoffError)return fail(handoffError);
  if (handoffPid) {
    for(let n=0;n<40;n++){if(await portState()==='free')break;await new Promise(resolve=>setTimeout(resolve,200));}
    if(await portState()!=='free')return fail('Service registered, but the verified previous dashboard did not release port 8011. No additional process was stopped.');
    const restart=launchctl('kickstart','-k',service);
    if(restart.status)return fail(`Service registered but could not start after handoff: ${(restart.stderr||'').trim()}`);
  }
  await waitReady();
}
if (require.main === module) main(process.argv[2]).catch(error => fail(error.message));
module.exports = {render,matchesService,registerBeforeHandoff};
