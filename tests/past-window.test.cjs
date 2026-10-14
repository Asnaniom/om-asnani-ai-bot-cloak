const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const {windowBounds}=require('../bridge/manager/public/past.js');

test('Yesterday uses previous Asia/Kolkata calendar day while 24h and 7d roll from now',()=>{
 const original=process.env.TZ;process.env.TZ='Asia/Kolkata';
 try{
  const now=Date.parse('2026-09-19T04:30:00Z'); // 10:00 IST
  const yesterday=windowBounds('yesterday',now),rolling24=windowBounds('24h',now),rolling7=windowBounds('7d',now);
  assert.deepEqual(yesterday,{start:Date.parse('2026-09-17T18:30:00Z'),end:Date.parse('2026-09-18T18:30:00Z'),endExclusive:true});
  assert.equal(rolling24.start,Date.parse('2026-09-18T04:30:00Z'));
  assert.equal(rolling7.start,Date.parse('2026-09-12T04:30:00Z'));
  const includes=(bounds,time)=>time>=bounds.start&&(bounds.endExclusive?time<bounds.end:time<=bounds.end);
  assert.equal(includes(yesterday,Date.parse('2026-09-17T19:00:00Z')),true);
  assert.equal(includes(rolling24,Date.parse('2026-09-17T19:00:00Z')),false);
  assert.equal(includes(yesterday,yesterday.end),false);
  assert.equal(includes(rolling7,rolling7.start),true);
  assert.equal(includes(rolling7,rolling7.start-1),false);
 }finally{if(original===undefined)delete process.env.TZ;else process.env.TZ=original;}
});

test('choosing 90 days during a running fetch queues exactly one deeper request',async()=>{
 const elements=new Map();
 function element(id){if(!elements.has(id))elements.set(id,{value:id==='pastWindow'?'7d':'all',textContent:'',innerHTML:'',hidden:false,disabled:false,replaceChildren(){},append(){},addEventListener(){}});return elements.get(id);}
 let fetching=true;const posts=[],timers=[];
 const context={document:{getElementById:element},fetch:async(url,options)=>{
  if(options?.method==='POST'){posts.push(JSON.parse(options.body));return {ok:true,json:async()=>({ok:true,started:false,cached:true})};}
  return {ok:true,json:async()=>({events:[],fetching,coverage:{window_days:30,complete:true,limits:[]},errors:[]})};
 },setInterval:fn=>{timers.push(fn);return timers.length;},clearInterval:()=>{},module:undefined,console};
 const source=fs.readFileSync(path.join(__dirname,'../bridge/manager/public/past.js'),'utf8');
 vm.runInNewContext(source,context);
 const tick=()=>new Promise(resolve=>setImmediate(resolve));
 await tick();await tick();
 element('pastWindow').value='90d';element('pastWindow').onchange();assert.equal(posts.length,0);
 fetching=false;await timers[0]();await tick();await tick();
 assert.deepEqual(posts,[{days:90,force:false}]);
 await timers[0]();await tick();assert.equal(posts.length,1);
});
