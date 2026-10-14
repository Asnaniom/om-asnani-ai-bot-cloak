const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {render,matchesService,registerBeforeHandoff} = require('../scripts/dashboard-launch-agent.cjs');
const {readEvidence} = require('../scripts/browser-preflight.cjs');

test('dashboard agent is a throttled per-user GUI service and starts only the dashboard', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-agent-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const file = path.join(dir, 'agent.plist');
  fs.writeFileSync(file, render({node:'/safe/node',directory:'/safe/work & files'}));
  const check = spawnSync('/usr/bin/plutil', ['-lint', file], {encoding:'utf8'});
  assert.equal(check.status, 0, check.stderr || check.stdout);
  const plist = fs.readFileSync(file, 'utf8');
  assert.match(plist, /<key>LimitLoadToSessionType<\/key><string>Aqua<\/string>/);
  assert.match(plist, /<key>ThrottleInterval<\/key><integer>60<\/integer>/);
  assert.match(plist, /<string>\/safe\/node<\/string><string>\/safe\/work &amp; files\/scripts\/dashboard-agent-entry\.cjs<\/string>/);
  assert.match(plist, /<key>Umask<\/key><integer>63<\/integer>/);
  assert.doesNotMatch(plist, /zoom\.us|OPENROUTER_API_KEY|webinar_id|meeting_id/i);
});

test('installer readiness belongs to the loaded LaunchAgent process, not an old port owner', () => {
  const native={loaded:true,pid:700};
  assert.equal(matchesService({managerPid:699,joinReadiness:{ok:true}},native),false);
  assert.equal(matchesService({managerPid:700,joinReadiness:{ok:false}},native),false);
  assert.equal(matchesService({managerPid:700,joinReadiness:{ok:true}},native),true);
  assert.equal(matchesService({managerPid:700,joinReadiness:{ok:true}},{loaded:false,pid:700}),false);
});

test('failed bootstrap leaves the existing dashboard untouched', async () => {
  const calls=[];
  const failed=await registerBeforeHandoff(()=>{calls.push('bootstrap');return {status:5};},async()=>calls.push('retire old manager'));
  assert.equal(failed.status,5);
  assert.deepEqual(calls,['bootstrap']);
  const passed=await registerBeforeHandoff(()=>{calls.push('bootstrap');return {status:0};},async()=>calls.push('retire old manager'));
  assert.equal(passed.status,0);
  assert.deepEqual(calls.slice(-2),['bootstrap','retire old manager']);
});

test('browser preflight evidence belongs to the current manager process', t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'browser-preflight-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'preflight.json');
  fs.writeFileSync(file,JSON.stringify({pid:123,instance_id:'this-run',engine:'cloak',blank_browser_only:true,ok:true}));
  assert.equal(readEvidence(file,123,'this-run')?.ok,true);
  assert.equal(readEvidence(file,456,'this-run'),null);
  assert.equal(readEvidence(file,123,'another-run'),null);
  fs.writeFileSync(file,JSON.stringify({pid:123,instance_id:'this-run',engine:'cloak',ok:true}));
  assert.equal(readEvidence(file,123,'this-run'),null);
});
