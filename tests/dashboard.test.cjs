const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const root = path.resolve(__dirname,'..');
const delay = ms => new Promise(r => setTimeout(r,ms));

test('dashboard Add bot routes six isolated worker pairs and rejects duplicates (stub workers; no Zoom)', {timeout:20000}, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'cloak-dashboard-test-'));
  const capture = path.join(dir,'workers.jsonl');
  const preload = path.join(dir,'capture.cjs');
  await fs.writeFile(preload, `
    const cp = require('node:child_process');
    const fs = require('node:fs');
    const realSpawn = cp.spawn;
    cp.spawn = (command,args,options) => {
      const e = options.env;
      const bridge = args[0].endsWith('node-bridge/index.js');
      fs.appendFileSync(${JSON.stringify(capture)}, JSON.stringify({bridge,engine:e.BOT_BROWSER_ENGINE,backend:e.ZOOM_BACKEND,port:e.BRIDGE_PORT,meeting:e.MEETING_ID,url:e.BRIDGE_URL,answers:e.ANSWER_QUESTIONS,schedule:e.WEBINAR_STATE_PATH,profile:e.WEBINAR_PROFILE_PATH,actions:e.WEBINAR_MESSAGES_PATH})+'\\n');
      return realSpawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
    };
  `);
  const listener = net.createServer();
  listener.listen(0,'127.0.0.1'); await once(listener,'listening');
  const port = listener.address().port; await new Promise(r=>listener.close(r));
  const child = spawn(process.execPath,['--require',preload,'start-dashboard.cjs'],{
    cwd:root, stdio:'ignore',env:{...process.env, MANAGER_PORT:String(port),MANAGER_HOST:'127.0.0.1',BRIDGE_DATA_DIR:path.join(dir,'data'),BRIDGE_PORT_RANGE_START:'19800',BRIDGE_PORT_RANGE_END:'19805',BOT_BROWSER_ENGINE:'cloak',ZOOM_BACKEND:'bridge',ANSWER_QUESTIONS:'true',DASHBOARD_SKIP_BROWSER_PREFLIGHT_FOR_TEST:'1'}
  });
  t.after(async()=>{
    if (child.exitCode===null) {child.kill('SIGTERM');await once(child,'exit');}
    await fs.rm(dir,{recursive:true,force:true});
  });
  const base='http://127.0.0.1:'+port;
  let ready=false;
  for(let i=0;i<60;i++) {
    try {ready=(await fetch(base+'/api/runtime')).ok;}catch{}
    if(ready)break; await delay(50);
  }
  assert.ok(ready,'dashboard starts');
  const html=await (await fetch(base)).text();
  assert.match(html,/id="runtimeStatus"/);
  const created = await fetch(base+'/api/webinar-profiles',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:'Test workshop',knowledge:'RAG is retrieval augmented generation.',faqs:[],actions:[]})});
  assert.equal(created.status,200);
  const profile=await created.json();
  assert.equal((await fetch(base+'/api/spawn',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({url:'12345678901'})})).status,503,'Cloak refuses spawn without same-process browser preflight');
  assert.match(html,/id="tabProfiles"/);
  const request = id => fetch(base+'/api/spawn',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({url:'https://zoom.us/w/'+id,profile_id:profile.id})});
  const select = engine => fetch(base+'/api/browser',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({engine})});
  assert.equal((await select('unknown')).status,400);
  assert.equal((await select('stock')).status,200);
  assert.equal((await (await fetch(base+'/api/runtime')).json()).engine,'stock');
  assert.equal((await fetch(base+'/api/spawn',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({url:'12345678901'})})).status,400);
  const {readEngine} = require('../bridge-settings.cjs');
  assert.equal(readEngine(path.join(dir,'data'),'cloak'),'stock','selection persists on disk');
  const ports=[];
  for(let i=0;i<6;i++) {
    const response=await request(String(83988191401+i));
    assert.equal(response.status,200);
    ports.push((await response.json()).port);
  }
  assert.equal(new Set(ports).size,6);
  assert.equal((await request('83988191401')).status,409);
  const records=(await fs.readFile(capture,'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(records.length,12);
  assert.ok(records.every(r=>r.engine==='stock' && r.backend==='bridge' && r.answers==='true'));
  const python=records.filter(r=>!r.bridge);
  assert.equal(new Set(python.map(r=>r.url)).size,6);
  assert.equal(new Set(python.map(r=>r.schedule)).size,6);
  assert.equal(new Set(python.map(r=>r.profile)).size,6);
  assert.ok(python.every(r=>r.actions.endsWith('actions.json')));
  assert.equal((await select('cloak')).status,200);
  assert.equal((await fetch(base+'/api/stop/83988191401',{method:'POST'})).status,200);
  await delay(2700);
  assert.equal((await request('83988191401')).status,503,'Cloak worker needs a successful preflight before re-add');
  const updated=(await fs.readFile(capture,'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(updated.length,12,'failed preflight launches no workers');
  assert.ok(updated.every(r=>r.engine==='stock'),'previous workers retain their launch engine');
});
