const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {createPastEvents,dateWindows}=require('../bridge/manager/past-events');
const {createZoomReports}=require('../bridge/manager/zoom-reports');
const json=(value,status=200)=>({ok:status<400,status,json:async()=>value,text:async()=>JSON.stringify(value)});
function fixture(t,options={}){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'past-events-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return {dir,store:createPastEvents({dataDir:dir,getToken:async()=> 'token',now:()=>Date.parse('2026-09-19T12:00:00Z'),...options})};}

test('past history paginates, keeps recurring UUIDs, and merges a joined bot with no-bot events',async t=>{
 const calls=[];
 const fetchImpl=async url=>{const u=new URL(url);calls.push(u);const token=u.searchParams.get('next_page_token');if(u.pathname.endsWith('/metrics/webinars'))return token?json({webinars:[{id:'101',uuid:'run-b',topic:'Series B',start_time:'2026-09-18T10:00:00Z',participants:4}]}):json({webinars:[{id:'101',uuid:'run-a',topic:'Series A',start_time:'2026-09-17T10:00:00Z',participants:5,email:'host@example.com',host:'Host'},{id:'202',uuid:'no-bot',topic:'Unstaffed',start_time:'2026-09-16T10:00:00Z',participants:7}],next_page_token:'p2'});return json({meetings:[]});};
 const localMeetings=()=>[{meeting_id:'101',status:'ended',join_state:'idle',joined_at:Date.parse('2026-09-17T10:02:00Z'),admitted_at:Date.parse('2026-09-17T10:04:00Z'),stats:{chat_messages:3}}];
 const {dir,store}=fixture(t,{fetchImpl,localMeetings});
 store.observeUpcoming([{id:'999',type:'webinar',topic:'Scheduled only',start_time:'2026-09-15T10:00:00Z'}]);
 const first=await store.refresh();assert.equal(first.events.length,3);assert.equal(first.events.filter(e=>e.id==='101').length,2);assert.equal(first.events.find(e=>e.uuid==='run-a').bot_status,'joined');assert.equal(first.events.find(e=>e.uuid==='run-a').host_email,'host@example.com');assert.equal(first.events.find(e=>e.uuid==='run-b').bot_status,'not_joined');assert.equal(first.events.find(e=>e.id==='202').stats,null);assert.equal(first.events.find(e=>e.id==='202').participants_count,7);assert.equal(first.events.some(e=>e.id==='999'),false);assert.equal(first.coverage.complete,true);
 assert.equal(calls.filter(u=>u.pathname.endsWith('/metrics/webinars')).length,2);
 const reopened=createPastEvents({dataDir:dir,getToken:async()=>null,localMeetings});assert.equal(reopened.snapshot().events.length,3);
});

test('attempt and failure are not classified as admission; late scheduled items stay out',async t=>{
 const meetings=[{meeting_id:'301',status:'ended',joined_at:Date.parse('2026-09-18T12:01:00Z'),join_state:'failed',join_error:'admission timeout'},{meeting_id:'302',status:'ended',joined_at:Date.parse('2026-09-18T13:01:00Z'),join_state:'idle'}];
 const {store}=fixture(t,{localMeetings:()=>meetings,fetchImpl:async url=>new URL(url).pathname.endsWith('/metrics/webinars')?json({webinars:[{id:'301',uuid:'failed',start_time:'2026-09-18T12:00:00Z'},{id:'302',uuid:'attempted',start_time:'2026-09-18T13:00:00Z'}]}):json({meetings:[]})});
 store.observeUpcoming([{id:'303',type:'webinar',start_time:'2026-09-01T10:00:00Z'}]);
 const out=await store.refresh();assert.equal(out.events.find(e=>e.id==='301').bot_status,'failed');assert.equal(out.events.find(e=>e.id==='302').bot_status,'attempted');assert.equal(out.events.some(e=>e.id==='303'),false);
});
test('one legacy bot admission is not attributed to two close recurring occurrences',async t=>{
 const localMeetings=()=>[{meeting_id:'701',status:'ended',admitted_at:Date.parse('2026-09-18T10:30:00Z'),joined_at:Date.parse('2026-09-18T10:28:00Z'),stats:{chat_messages:1}}];
 const {store}=fixture(t,{localMeetings,fetchImpl:async url=>new URL(url).pathname.endsWith('/metrics/webinars')?json({webinars:[{id:'701',uuid:'first',start_time:'2026-09-18T10:00:00Z'},{id:'701',uuid:'second',start_time:'2026-09-18T11:00:00Z'}]}):json({meetings:[]})});
 const result=await store.refresh();assert.equal(result.events.length,2);assert.deepEqual(result.events.map(e=>e.bot_status),['unknown','unknown']);
});

test('Zoom denial and report fallback expose partial coverage, preserve existing rows and no fake counts',async t=>{
 const fetchImpl=async url=>{const u=new URL(url);if(u.pathname.includes('/metrics/'))return json({message:'No permission'},403);if(u.pathname==='/v2/users')return json({users:[{email:'host@example.com'}]});if(u.pathname.includes('/report/users/'))return json({meetings:[{id:'401',uuid:'report-run',type:5,topic:'Reported',start_time:'2026-09-18T10:00:00Z'}]});throw Error('unexpected');};
 const {store}=fixture(t,{fetchImpl,upcoming:()=>({hosts:[{email:'host@example.com'}]})});
 const out=await store.refresh();assert.equal(out.events.length,1);assert.equal(out.events[0].participants_count,null);assert.equal(out.events[0].stats,null);assert.equal(out.coverage.complete,false);assert.match(out.coverage.limits.join(' '),/fewer than two/);assert.equal(out.errors.length,2);
 const next=await store.refresh();assert.equal(next.events.length,1);
});
test('a catalogued webinar enters Past only after Zoom confirms its actual instance',async t=>{
 const fetchImpl=async url=>{const u=new URL(url);if(u.pathname.includes('/metrics/'))return json({message:'No dashboard scope'},403);if(u.pathname==='/v2/users')return json({users:[{email:'host@example.com'}]});if(u.pathname.includes('/report/users/'))return json({meetings:[]});if(u.pathname.endsWith('/past_webinars/601/instances'))return json({webinars:[{uuid:'actual-run',start_time:'2026-09-18T17:00:00Z'}]});return json({message:'not started'},404);};
 const {store}=fixture(t,{fetchImpl,upcoming:()=>({hosts:[{email:'host@example.com'}]})});
 store.observeUpcoming([{id:'601',type:'webinar',topic:'Late workshop',start_time:'2026-09-18T10:00:00Z'},{id:'602',type:'webinar',topic:'Cancelled workshop',start_time:'2026-09-18T11:00:00Z'}]);
 assert.equal(store.snapshot().events.length,0);
 const out=await store.refresh();assert.equal(out.events.length,1);assert.equal(out.events[0].id,'601');assert.equal(out.events[0].uuid,'actual-run');assert.equal(out.events[0].start_time,'2026-09-18T17:00:00.000Z');assert.equal(out.events[0].bot_status,'not_joined');assert.equal(out.events.some(e=>e.id==='602'),false);
});

test('report links are available before metadata and UUID report cache remains separate from bot folders',async t=>{
 const {dir}=fixture(t);const meetingsDir=path.join(dir,'meetings'),reportCalls=[];const reports=createZoomReports({meetingsDir,getToken:async()=> 'token',fetchImpl:async url=>{reportCalls.push(String(url));return String(url).includes('/participants')?json({total_records:4}):String(url).includes('/registrants')?json({total_records:5}):json({topic:'Session',start_time:'2026-09-18T10:00:00Z'});}});
 const store=createPastEvents({dataDir:dir,getToken:async()=> 'token',now:()=>Date.parse('2026-09-19T12:00:00Z'),readReportMeta:reports.readMeta,fetchImpl:async url=>new URL(url).pathname.endsWith('/metrics/webinars')?json({webinars:[{id:'501',uuid:'/run//one',start_time:'2026-09-18T10:00:00Z'}]}):json({meetings:[]})});
 await store.refresh();let row=store.snapshot().events[0];assert.match(row.report_links.attendees_csv,/attendees\.csv/);assert.match(row.report_links.report,/api\/past-events\/report/);assert.equal(row.report_meta,null);
 await reports.fetchMeta('/run//one');row=store.snapshot().events[0];assert.equal(row.report_meta.ok,true);assert.match(row.report_links.attendees_csv,/attendees\.csv/);assert.equal(row.report_links.registrants_csv,null);assert.equal(fs.existsSync(path.join(meetingsDir,'run','one')),false);assert.match(reportCalls[0],/%252Frun%252F%252Fone/);
});
test('90-day backfill includes the cutoff date in month-safe chunks, deduplicates, and caches',async t=>{
 const at=Date.parse('2026-09-19T12:00:00Z'),windows=dateWindows(90,at);
 assert.deepEqual(windows,[{from:'2026-08-21',to:'2026-09-19'},{from:'2026-07-22',to:'2026-08-20'},{from:'2026-06-22',to:'2026-07-21'},{from:'2026-06-21',to:'2026-06-21'}]);
 assert.deepEqual(dateWindows(7,at),[{from:'2026-09-12',to:'2026-09-19'}]);
 const calls=[];const {store}=fixture(t,{fetchImpl:async url=>{const u=new URL(url);calls.push(u);return u.pathname.endsWith('/metrics/webinars')?json({webinars:[{id:'801',uuid:'same-run',start_time:'2026-07-22T10:00:00Z'}]}):json({meetings:[]});}});
 const first=await store.refresh({days:90});assert.equal(first.events.length,1);assert.equal(first.coverage.window_days,90);assert.equal(first.coverage.requested_days,90);assert.equal(calls.length,8);
 assert.deepEqual(calls.map(u=>u.searchParams.get('from')),[...windows.map(w=>w.from),...windows.map(w=>w.from)]);
 assert.equal(store.needsRefresh(7),false);await store.refresh({days:7});assert.equal(calls.length,8);assert.equal(store.snapshot().events.length,1);
 assert.throws(()=>dateWindows(91,at),/Unsupported/);
});
test('failed deeper refresh retains earlier coverage and never claims 90 days loaded',async t=>{
 let denyOlder=false;
 const {store}=fixture(t,{fetchImpl:async url=>{const u=new URL(url);if(u.pathname==='/v2/users')return json({users:[]});if(u.pathname.includes('/report/users/'))return json({meetings:[]});if(u.pathname.includes('/metrics/')&&denyOlder&&u.searchParams.get('from')<'2026-08-01')return json({message:'rate limited'},429);return u.pathname.endsWith('/metrics/webinars')?json({webinars:[{id:'901',uuid:'retained',start_time:'2026-09-18T10:00:00Z'}]}):json({meetings:[]});}});
 await store.refresh({days:30});denyOlder=true;const deeper=await store.refresh({days:90});assert.equal(deeper.coverage.window_days,30);assert.equal(deeper.coverage.requested_days,90);assert.equal(deeper.coverage.complete,false);assert.equal(deeper.events.length,1);assert.ok(deeper.errors.some(e=>e.includes('429')));
});
