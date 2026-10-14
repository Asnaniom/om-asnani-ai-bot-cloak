const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');

// Exercise the bridge's actual page callback without starting Zoom or a bot.
const source=fs.readFileSync(path.join(__dirname,'../bridge/node-bridge/index.js'),'utf8');
const start=source.indexOf('async function clickPollRowButton(');
const end=source.indexOf("app.get('/polls'",start);
assert.ok(start>=0&&end>start);
const context={openPollsPanel:async()=>true};
vm.createContext(context);
vm.runInContext(source.slice(start,end),context);

function page(titles,runId){
 const clicked=[];
 const rows=titles.map((title,i)=>({
  innerText:title+'\nLaunch',
  querySelector:()=>({innerText:title}),
  querySelectorAll:()=>[{innerText:'Launch',click:()=>clicked.push(`${runId}-poll-${i}`)}]
 }));
 return {clicked,evaluate:async(callback,args)=>{
  context.document={querySelectorAll:()=>rows};
  return vm.runInContext('('+callback.toString()+')',context)(args);
 }};
}

test('a poll title resolves only to one exact row in its own webinar bridge',async()=>{
 const first=page(['Knowledge check','Knowledge check advanced'],'webinar-a');
 const second=page(['Other poll','Knowledge check'],'webinar-b');
 const third=page(['Knowledge check','Knowledge check'],'webinar-c');
 const results=await Promise.all([first,second,third].map(p=>context.clickPollRowButton(p,'Knowledge check','launch')));
 assert.deepEqual(results,[true,true,false]);
 assert.deepEqual(first.clicked,['webinar-a-poll-0']);
 assert.deepEqual(second.clicked,['webinar-b-poll-1']);
 assert.deepEqual(third.clicked,[]);
 assert.equal(await context.clickPollRowButton(first,'Knowledge','launch'),false);
 assert.deepEqual(first.clicked,['webinar-a-poll-0']);
});
