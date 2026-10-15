const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const crypto = require('node:crypto');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const root = path.resolve(__dirname, '..');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function freePort() {
  const listener = net.createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  return port;
}

async function waitFor(url, headers = {}) {
  for (let i = 0; i < 80; i++) {
    try { const response = await fetch(url, {headers}); if (response.status < 500) return response; } catch {}
    await delay(50);
  }
  throw new Error('server did not start');
}

test('Render gateway requires auth, exact origin, and proxies only its active bot', {timeout: 20000}, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cloak-render-test-'));
  const managerPort = await freePort();
  const bridgePort = await freePort();
  const fakeBridge = path.join(dir, 'fake-bridge.cjs');
  await fs.writeFile(fakeBridge, `
    const http=require('http');
    http.createServer((req,res)=>{
      if(req.url==='/dashboard'){res.setHeader('content-type','text/html');return res.end('<html><head></head><body><script>fetch("/info")</script></body></html>')}
      if(req.url==='/info')return res.end(JSON.stringify({ok:true}));
      if(req.url==='/force-answer'&&req.method==='POST')return res.end(JSON.stringify({proxied:true}));
      res.statusCode=404;res.end('missing');
    }).listen(Number(process.env.BRIDGE_PORT),'127.0.0.1');
    setInterval(()=>{},1000);
  `);
  const preload = path.join(dir, 'spawn.cjs');
  await fs.writeFile(preload, `
    const cp=require('node:child_process');const real=cp.spawn;
    cp.spawn=(command,args,options)=>args[0].endsWith('node-bridge/index.js')
      ? real(process.execPath,[${JSON.stringify(fakeBridge)}],{env:options.env,stdio:'ignore'})
      : real(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
  `);
  const auth = 'Basic ' + Buffer.from('operator:a-strong-render-password').toString('base64');
  const child = spawn(process.execPath, ['--require', preload, 'start-dashboard.cjs'], {
    cwd: root, stdio: 'ignore', env: {...process.env,
      RENDER:'true', PUBLIC_ORIGIN:'https://bot.example', REQUIRE_DASHBOARD_AUTH:'true',
      DASHBOARD_AUTH_USER:'operator', DASHBOARD_AUTH_PASSWORD:'a-strong-render-password',
      ZOOM_WEBHOOK_SECRET_TOKEN:'render-webhook-test-secret',
      MANAGER_HOST:'127.0.0.1', MANAGER_PORT:String(managerPort), BRIDGE_DATA_DIR:path.join(dir,'data'),
      BRIDGE_PORT_RANGE_START:String(bridgePort), BRIDGE_PORT_RANGE_END:String(bridgePort),
      BOT_BROWSER_ENGINE:'stock', DASHBOARD_SKIP_BROWSER_PREFLIGHT_FOR_TEST:'1',
    },
  });
  t.after(async () => {
    if (child.exitCode === null) { child.kill('SIGTERM'); await once(child, 'exit'); }
    await fs.rm(dir, {recursive:true, force:true});
  });
  const base = `http://127.0.0.1:${managerPort}`;
  assert.equal((await waitFor(base + '/healthz')).status, 200);
  assert.equal((await fetch(base + '/api/runtime')).status, 401);
  assert.equal((await fetch(base + '/api/runtime', {headers:{authorization:auth}})).status, 200);
  const validationBody = JSON.stringify({event:'endpoint.url_validation', payload:{plainToken:'plain-test-token'}});
  assert.equal((await fetch(base + '/zoom-webhook', {method:'POST', headers:{'content-type':'application/json'}, body:validationBody})).status, 401);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = 'v0=' + crypto.createHmac('sha256', 'render-webhook-test-secret').update(`v0:${timestamp}:${validationBody}`).digest('hex');
  const validation = await fetch(base + '/zoom-webhook', {method:'POST', headers:{'content-type':'application/json','x-zm-request-timestamp':timestamp,'x-zm-signature':signature}, body:validationBody});
  assert.equal(validation.status, 200);
  assert.equal((await validation.json()).plainToken, 'plain-test-token');
  const staleTimestamp = String(Math.floor(Date.now() / 1000) - 301);
  const staleSignature = 'v0=' + crypto.createHmac('sha256', 'render-webhook-test-secret').update(`v0:${staleTimestamp}:${validationBody}`).digest('hex');
  assert.equal((await fetch(base + '/zoom-webhook', {method:'POST', headers:{'content-type':'application/json','x-zm-request-timestamp':staleTimestamp,'x-zm-signature':staleSignature}, body:validationBody})).status, 401);
  const create = body => fetch(base + '/api/webinar-profiles', {method:'POST', headers:{authorization:auth, origin:'https://bot.example', 'content-type':'application/json'}, body:JSON.stringify(body)});
  assert.equal((await fetch(base + '/api/webinar-profiles', {method:'POST', headers:{authorization:auth, origin:'https://evil.example', 'content-type':'application/json'}, body:'{}'})).status, 403);
  const profileResponse = await create({name:'Render test', knowledge:'Test', faqs:[], actions:[]});
  assert.equal(profileResponse.status, 200);
  const profile = await profileResponse.json();
  const meeting = '83988191401';
  const spawned = await fetch(base + '/api/spawn', {method:'POST', headers:{authorization:auth, origin:'https://bot.example', 'content-type':'application/json'}, body:JSON.stringify({url:`https://zoom.us/w/${meeting}`, profile_id:profile.id})});
  assert.equal(spawned.status, 200);
  const spawnResult = await spawned.json();
  assert.equal(spawnResult.bridge_path, `/bot/${meeting}`);
  assert.equal(spawnResult.port, undefined);
  assert.equal(spawnResult.bridge_url, undefined);
  await delay(150);
  const dashboard = await fetch(`${base}/bot/${meeting}/dashboard`, {headers:{authorization:auth}});
  assert.equal(dashboard.status, 200);
  assert.match(await dashboard.text(), new RegExp(`/bot/${meeting}`));
  const info = await fetch(`${base}/bot/${meeting}/info`, {headers:{authorization:auth}});
  assert.deepEqual(await info.json(), {ok:true});
  const action = await fetch(`${base}/bot/${meeting}/force-answer`, {method:'POST', headers:{authorization:auth, origin:'https://bot.example', 'content-type':'application/json'}, body:'{}'});
  assert.deepEqual(await action.json(), {proxied:true});
  assert.equal((await fetch(`${base}/bot/${meeting}/eval`, {method:'POST', headers:{authorization:auth, origin:'https://bot.example', 'content-type':'application/json'}, body:'{}'})).status, 404);
  assert.equal((await fetch(`${base}/bot/${meeting}/join`, {method:'POST', headers:{authorization:auth, origin:'https://bot.example', 'content-type':'application/json'}, body:'{}'})).status, 404);
  assert.equal((await fetch(`${base}/bot/not-running/info`, {headers:{authorization:auth}})).status, 404);
});

test('Render blueprint is one paid instance with a private persistent state root', async () => {
  const blueprint = await fs.readFile(path.join(root, 'render.yaml'), 'utf8');
  const dockerfile = await fs.readFile(path.join(root, 'Dockerfile.render'), 'utf8');
  const entrypoint = await fs.readFile(path.join(root, 'scripts', 'render-entrypoint.sh'), 'utf8');
  const dockerignore = await fs.readFile(path.join(root, '.dockerignore'), 'utf8');
  assert.match(blueprint, /plan: standard/);
  assert.match(blueprint, /numInstances: 1/);
  assert.match(blueprint, /mountPath: \/var\/data/);
  assert.match(blueprint, /autoDeployTrigger: off/);
  assert.match(blueprint, /REQUIRE_DASHBOARD_AUTH/);
  assert.match(dockerfile, /FROM python:3\.13-slim-trixie/);
  assert.match(dockerfile, /FROM node:22-trixie-slim/);
  assert.match(dockerfile, /npm ci --no-audit --no-fund/);
  assert.match(entrypoint, /gosu cloak Xvfb/);
  assert.match(entrypoint, /DISPLAY="\$display" node start-dashboard\.cjs &/);
  assert.match(entrypoint, /trap shutdown INT TERM/);
  assert.match(entrypoint, /BRIDGE_DATA_DIR=.*state_root\/bridge/);
  assert.match(dockerfile, /xvfb/);
  assert.match(dockerignore, /^\.env\*$/m);
  assert.match(dockerignore, /^!\.env\.example$/m);
  assert.match(dockerignore, /^webinar_messages\.yaml$/m);
  assert.match(dockerignore, /^webinar_messages_state\.json$/m);
  assert.match(dockerignore, /^\*\.tar\.gz$/m);
});
