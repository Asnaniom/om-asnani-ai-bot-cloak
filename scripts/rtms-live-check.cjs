// Local-only RTMS acceptance service. Credentials and tokens stay in .local (0600).
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const WebSocket = require('ws');
const root = path.resolve(__dirname, '..');
require('dotenv').config({path:path.join(root,'.env'),quiet:true});
const dir = path.join(root,'.local','rtms');
fs.mkdirSync(dir,{recursive:true,mode:0o700});
const configPath = path.join(dir,'credentials.json');
const tokenPath = path.join(dir,'oauth.json');
const read = p => {try{return JSON.parse(fs.readFileSync(p,'utf8'));}catch{return {};}};
const save = (p,v) => {fs.writeFileSync(p+'.tmp',JSON.stringify(v,null,2),{mode:0o600});fs.renameSync(p+'.tmp',p);};
let cfg = read(configPath), oauth = read(tokenPath);
const base = 'http://127.0.0.1:8012';
const redirect = process.env.RTMS_REDIRECT_URL || 'http://localhost:8012/oauth/callback';
const setupKey = crypto.randomBytes(24).toString('hex');
let authAttempt, socket, heartbeat, reconnect, rotation, stopped=false;
const streams = new Map();
const status = {eventConnected:false,authorized:!!oauth.access_token,events:[],streams:{},transcripts:[],errors:[]};
function noteError(where,error){status.errors.push({at:new Date().toISOString(),where,message:String(error.message||error).slice(0,400)});status.errors=status.errors.slice(-20);save(path.join(dir,'evidence.json'),status);}
async function token(grant,extra={}) {
 const r=await fetch('https://zoom.us/oauth/token',{method:'POST',headers:{Authorization:'Basic '+Buffer.from(cfg.clientId+':'+cfg.clientSecret).toString('base64'),'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:grant,...extra}),signal:AbortSignal.timeout(20000)});
 const d=await r.json(); if(!r.ok)throw new Error('OAuth HTTP '+r.status+': '+(d.reason||d.error||'failed'));
 return {...d,expires_at:Date.now()+Number(d.expires_in||3600)*1000};
}
async function userToken(){if(!oauth.access_token)throw new Error('App has not been authorized');if(Date.now()>oauth.expires_at-60000){oauth=await token('refresh_token',{refresh_token:oauth.refresh_token});save(tokenPath,oauth);}return oauth.access_token;}
async function consume(event) {
 if(!event.event)return;
 const p=event.payload?.object||event.payload||{};
 status.events.push({at:new Date().toISOString(),event:event.event,meeting:p.meeting_id||p.id,stream:p.rtms_stream_id});status.events=status.events.slice(-30);
 if(/\.(rtms_started)$/.test(event.event)){
  const id=p.rtms_stream_id;if(streams.has(id))return;
  const rtms=require('@zoom/rtms').default;
  const client=new rtms.Client(); streams.set(id,client);
  const s=status.streams[id]={meeting:p.meeting_id||p.id,requestedAt:new Date().toISOString(),transcripts:0};
  client.onJoinConfirm(reason=>{s.joinReason=reason;save(path.join(dir,'evidence.json'),status);});
  client.onLeave(reason=>{s.leaveReason=reason;streams.delete(id);});
  client.onTranscriptData((data,size,timestamp,metadata)=>{
   const text=Buffer.from(data).subarray(0,size).toString('utf8').trim();if(!text)return;
   const item={receivedAt:new Date().toISOString(),meeting:s.meeting,speaker:metadata?.userName||'',text,timestamp:Number(timestamp)};
   s.transcripts++;status.transcripts.push(item);status.transcripts=status.transcripts.slice(-50);
   fs.appendFileSync(path.join(dir,'transcript.jsonl'),JSON.stringify(item)+'\n',{mode:0o600});save(path.join(dir,'evidence.json'),status);
   console.log('[rtms] transcript received; meeting='+s.meeting+' characters='+text.length);
  });
  try {s.joinAccepted=client.join({...p,client:cfg.clientId,secret:cfg.clientSecret,timeout:15000});}catch(e){noteError('stream join',e);streams.delete(id);}
 } else if(/\.rtms_stopped$/.test(event.event)){const c=streams.get(p.rtms_stream_id);if(c)c.leave();streams.delete(p.rtms_stream_id);}
 save(path.join(dir,'evidence.json'),status);
}
async function connectEvents(){
 if(stopped||!cfg.clientSecret||!cfg.subscriptionUrl)return;
 clearTimeout(reconnect);clearTimeout(rotation);clearInterval(heartbeat);
 try{
  const t=await token('client_credentials');
  const u=new URL(cfg.subscriptionUrl);u.searchParams.set('access_token',t.access_token);
  socket=new WebSocket(u);
  socket.on('open',()=>{status.eventConnected=true;console.log('[rtms] event socket connected');heartbeat=setInterval(()=>{if(socket.readyState===WebSocket.OPEN)socket.send(JSON.stringify({module:'heartbeat'}));},25000);rotation=setTimeout(()=>socket.close(),50*60*1000);});
  socket.on('message',raw=>{try{const d=JSON.parse(raw.toString());let ev=d.event?d:d.payload||d.content||d.data;if(typeof ev==='string'){if(!ev.trim().startsWith('{'))return;ev=JSON.parse(ev);}if(ev?.event)consume(ev).catch(e=>noteError('event',e));else if(d.error||d.code)noteError('socket message',JSON.stringify(d));}catch(e){noteError('parse event',e);}});
  socket.on('error',e=>noteError('event socket',e));
  socket.on('close',()=>{status.eventConnected=false;clearInterval(heartbeat);if(!stopped)reconnect=setTimeout(connectEvents,5000);});
 }catch(e){noteError('event token',e);if(!stopped)reconnect=setTimeout(connectEvents,15000);}
}
const app=express();app.use(express.urlencoded({extended:false,limit:'8kb'}));app.use(express.json({limit:'8kb'}));
app.use((req,res,next)=>{if(!['127.0.0.1:8012','localhost:8012'].includes(req.headers.host))return res.sendStatus(403);res.set('Cache-Control','no-store');res.set('Referrer-Policy','no-referrer');if(req.method==='POST'&&req.body.key!==setupKey)return res.sendStatus(403);next();});
const escape=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
app.get('/setup',(req,res)=>{if(req.query.key!==setupKey)return res.sendStatus(403);res.send(`<h1>Local RTMS setup</h1><form method="post" action="/configure"><input type="hidden" name="key" value="${setupKey}"><label>Client ID<input name="clientId" required></label><label>Client secret<input type="password" name="clientSecret" required></label><label>Subscription URL<input name="subscriptionUrl" required></label><button>Save locally</button></form>`);});
app.post('/configure',(req,res)=>{const u=new URL(req.body.subscriptionUrl);if(u.protocol!=='wss:'||u.hostname!=='ws.zoom.us')return res.status(400).send('Invalid Zoom subscription URL');cfg={clientId:req.body.clientId,clientSecret:req.body.clientSecret,subscriptionUrl:u.toString()};save(configPath,cfg);connectEvents();res.send('<h1>Credentials stored locally</h1><a href="/authorize">Authorize Zoom transcript access</a>');});
app.get('/authorize',(req,res)=>{if(!cfg.clientSecret)return res.status(400).send('Configure app first');authAttempt={state:crypto.randomBytes(32).toString('hex'),verifier:crypto.randomBytes(48).toString('base64url'),expires:Date.now()+600000};const q=new URLSearchParams({response_type:'code',client_id:cfg.clientId,redirect_uri:redirect,state:authAttempt.state,code_challenge:crypto.createHash('sha256').update(authAttempt.verifier).digest('base64url'),code_challenge_method:'S256'});res.redirect('https://zoom.us/oauth/authorize?'+q);});
app.get('/oauth/callback',async(req,res)=>{const a=authAttempt;authAttempt=null;if(!a||Date.now()>a.expires||req.query.state!==a.state||!req.query.code)return res.status(400).send('Invalid or expired authorization');try{oauth=await token('authorization_code',{code:req.query.code,redirect_uri:redirect,code_verifier:a.verifier});save(tokenPath,oauth);status.authorized=true;res.send('<h1>Zoom authorization received</h1><p>Live transcript reception is not yet verified.</p><a href="/status">Connection status</a>');}catch(e){noteError('authorization',e);res.status(502).send(escape(e.message));}});
app.get('/status',(_req,res)=>res.json(status));
app.post('/start',async(req,res)=>{try{const id=String(req.body.meetingId);if(!/^\d{9,12}$/.test(id))return res.sendStatus(400);const kind='live_meetings';const r=await fetch(`https://api.zoom.us/v2/${kind}/${id}/rtms_app/status`,{method:'PATCH',headers:{Authorization:'Bearer '+await userToken(),'Content-Type':'application/json'},body:JSON.stringify({action:'start',settings:{client_id:cfg.clientId}}),signal:AbortSignal.timeout(20000)});const body=await r.text();status.lastStart={id,http:r.status,body};save(path.join(dir,'evidence.json'),status);res.status(r.status).send(body);}catch(e){noteError('start',e);res.status(502).json({error:e.message});}});
app.listen(8012,'127.0.0.1',()=>{console.log('Setup: '+base+'/setup?key='+setupKey);console.log('Redirect: '+redirect);connectEvents();});
function stop(){stopped=true;clearInterval(heartbeat);clearTimeout(rotation);clearTimeout(reconnect);socket?.close();for(const c of streams.values())c.leave();save(path.join(dir,'evidence.json'),status);setTimeout(()=>process.exit(),200);}
process.on('SIGINT',stop);process.on('SIGTERM',stop);
