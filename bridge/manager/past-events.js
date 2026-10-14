const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');

const iso=value=>{const n=Date.parse(value);return Number.isFinite(n)?new Date(n).toISOString():null;};
const keyFor=e=>e.uuid?`${e.type}:${e.id}:uuid:${e.uuid}`:`${e.type}:${e.id}:time:${e.start_time||'unknown'}`;
const DAY=86400000;
const ALLOWED_DAYS=new Set([7,14,30,45,60,90]);
function dateWindows(days,at){
 if(!ALLOWED_DAYS.has(days))throw Error('Unsupported Past history range');
 // Include the extra calendar date containing the rolling cutoff. The UI
 // filters by the exact timestamp; otherwise early hours of that date vanish.
 const end=Math.floor(at/DAY)*DAY,oldest=end-days*DAY,out=[];
 for(let last=end;last>=oldest;){const first=Math.max(oldest,last-29*DAY);out.push({from:new Date(first).toISOString().slice(0,10),to:new Date(last).toISOString().slice(0,10)});last=first-DAY;}
 return out;
}
const rank=e=>e.source==='zoom_metrics'?3:e.source==='zoom_report'?2:e.source==='bot_evidence'?1:0;
function mergeEvents(existing,incoming){
 const map=new Map((existing||[]).map(e=>[e.occurrence_key||keyFor(e),e]));
 for(const item of incoming){
  if(!item?.id||!item.start_time)continue;
  const e={...item,occurrence_key:keyFor(item)};
  const direct=map.get(e.occurrence_key);
  let matchKey=direct?e.occurrence_key:null;
  if(!matchKey){
   const candidates=[...map].filter(([,old])=>old.type===e.type&&old.id===e.id&&(!old.uuid||!e.uuid)&&Math.abs(Date.parse(old.start_time)-Date.parse(e.start_time))<=15*60*1000);
   if(candidates.length===1)matchKey=candidates[0][0];
  }
  const old=matchKey?map.get(matchKey):null;
  const preferred=old&&rank(old)>rank(e)?old:e;
  const merged={...old,...e,...preferred,uuid:e.uuid||old?.uuid||null};
  merged.occurrence_key=keyFor(merged);
  if(matchKey&&matchKey!==merged.occurrence_key)map.delete(matchKey);
  map.set(merged.occurrence_key,merged);
 }
 return [...map.values()].sort((a,b)=>String(b.start_time).localeCompare(String(a.start_time)));
}
function botStatus(event,meetings,allEvents=[]){
 const candidates=(meetings||[]).filter(m=>String(m.meeting_id)===String(event.id));
 const start=Date.parse(event.start_time);
 let ambiguous=false;
 const matched=candidates.filter(m=>{
  const when=Number(m.admitted_at||m.joined_at||m.last_seen_at);
  if(!Number.isFinite(start)||!Number.isFinite(when)||Math.abs(when-start)>6*3600000)return false;
  const nearby=allEvents.filter(e=>e.type===event.type&&String(e.id)===String(event.id)&&Math.abs(Date.parse(e.start_time)-when)<=6*3600000).sort((a,b)=>Math.abs(Date.parse(a.start_time)-when)-Math.abs(Date.parse(b.start_time)-when));
  if(nearby.length>1&&Math.abs(Math.abs(Date.parse(nearby[0].start_time)-when)-Math.abs(Date.parse(nearby[1].start_time)-when))<15*60*1000){ambiguous=true;return false;}
  return !nearby.length||nearby[0].occurrence_key===event.occurrence_key;
 });
 if(!matched.length)return {bot_status:ambiguous?'unknown':'not_joined',bot_meeting_id:null,stats:null};
 const m=matched.sort((a,b)=>Number(b.admitted_at||b.joined_at||0)-Number(a.admitted_at||a.joined_at||0))[0];
  const evidence=!!m.admitted_at||m.join_state==='joined'||Number(m.stats?.chat_messages)>0;
 const status=evidence?'joined':m.join_state==='failed'||m.join_error?'failed':m.joined_at?'attempted':'unknown';
 return {bot_status:status,bot_meeting_id:String(m.meeting_id),stats:evidence?(m.stats||null):null};
}
function createPastEvents({dataDir,getToken,fetchImpl=fetch,now=Date.now,localMeetings=()=>[],upcoming=()=>({}),readReportMeta=()=>null}){
 const file=path.join(dataDir,'past-events.json');
 let state={fetched_at:null,fetching:false,events:[],coverage:{source:'none',complete:false,window_days:0,limits:['Zoom backfill not yet run']},errors:[]};
 try{const saved=JSON.parse(fs.readFileSync(file,'utf8'));if(Array.isArray(saved.events))state={...state,...saved,fetching:false};}catch{}
 const save=()=>{fs.mkdirSync(path.dirname(file),{recursive:true});const tmp=file+'.'+crypto.randomUUID()+'.tmp';fs.writeFileSync(tmp,JSON.stringify(state,null,2),{mode:0o600});fs.renameSync(tmp,file);};
 const normalize=(raw,type,source)=>{const count=raw.participants_count??raw.participants;return {id:String(raw.id||raw.meeting_id||''),type,uuid:raw.uuid||null,topic:raw.topic||'',start_time:iso(raw.start_time),end_time:iso(raw.end_time),host_email:raw.user_email||raw.host_email||raw.email||null,host_name:raw.user_name||raw.host_name||raw.host||null,participants_count:count!=null&&Number.isFinite(Number(count))?Number(count):null,source};};
 async function pages(token,url,key){
  let cursor='',rows=[],seen=new Set();
  do{
   const u=new URL('https://api.zoom.us/v2'+url);u.searchParams.set('page_size','100');if(cursor)u.searchParams.set('next_page_token',cursor);
   const response=await fetchImpl(u,{headers:{Authorization:'Bearer '+token},signal:AbortSignal.timeout(15000)});
   if(!response.ok)throw Error(`Zoom HTTP ${response.status}`);
   const body=await response.json();rows.push(...(Array.isArray(body[key])?body[key]:[]));cursor=body.next_page_token||'';
   if(cursor&&seen.has(cursor))throw Error('Zoom repeated a past-event page token');seen.add(cursor);
  }while(cursor);
  return rows;
 }
 function observeUpcoming(events){
  // A scheduled item is catalogued for later reconciliation, never declared Past.
  const seen=new Map((state.observed_upcoming||[]).map(e=>[`${e.type}:${e.id}:${e.start_time}`,e]));
  for(const e of events||[])if(e.id&&e.start_time)seen.set(`${e.type}:${e.id}:${e.start_time}`,{id:String(e.id),type:e.type,topic:e.topic||'',start_time:e.start_time,host_email:e.host_email||null,host_name:e.host_name||null});
  state.observed_upcoming=[...seen.values()];save();
 }
 function snapshot(){
  const meetings=localMeetings(),catalogue=upcoming().events||[];const joinedLocal=meetings.filter(m=>{const when=Number(m.admitted_at||m.joined_at);return m.status==='ended'&&(m.admitted_at||m.join_state==='joined'||Number(m.stats?.chat_messages)>0)&&Number.isFinite(when)&&!(state.events||[]).some(e=>String(e.id)===String(m.meeting_id)&&Math.abs(Date.parse(e.start_time)-when)<=6*3600000);}).map(m=>{const seen=catalogue.find(e=>String(e.id)===String(m.meeting_id));return normalize({id:m.meeting_id,topic:m.meeting_title,start_time:new Date(m.admitted_at||m.joined_at).toISOString()},seen?.type||'webinar','bot_evidence');});
  const mergedEvents=mergeEvents(state.events,joinedLocal);
  const events=mergedEvents.map(e=>{
   const bot=botStatus(e,meetings,mergedEvents);const reportId=e.uuid||e.id;
   const meta=readReportMeta(reportId)||null,key=encodeURIComponent(e.occurrence_key);
   const reportLinks={report:`/api/past-events/report?key=${key}`,attendees_csv:`/api/past-events/report/attendees.csv?key=${key}`,registrants_csv:e.type==='webinar'&&!e.uuid?`/api/past-events/report/registrants.csv?key=${key}`:null,zoom:null,report_meta:null};
   return {...e,...bot,report_meta:meta,report_links:reportLinks};
  });
  return {...state,events};
 }
 function needsRefresh(days=7,force=false){if(!ALLOWED_DAYS.has(days))throw Error('Unsupported Past history range');if(force||!state.last_attempt_at||now()-state.last_attempt_at>=10*60*1000)return true;if(state.coverage?.complete&&Number(state.coverage.window_days)>=days)return false;return Number(state.last_requested_days)<days;}
 async function refresh({days=7,force=false}={}){
  if(!ALLOWED_DAYS.has(days))throw Error('Unsupported Past history range');
  if(state.fetching)return snapshot();state.fetching=true;
  if(!needsRefresh(days,force)){state.fetching=false;return snapshot();}
  state.last_attempt_at=now();state.last_requested_days=days;
  const errors=[],incoming=[];let metricsOk=0,reportOk=0;
  try{
   const token=await getToken();if(!token)throw Error('Zoom S2S authentication unavailable');
   const windows=dateWindows(days,now()),from=windows[windows.length-1].from,to=windows[0].to;
   for(const type of ['webinar','meeting']){
    const key=type==='webinar'?'webinars':'meetings';
    let allSucceeded=true;
    for(const window of windows){
     try{const rows=await pages(token,`/metrics/${key}?type=past&from=${window.from}&to=${window.to}`,key);incoming.push(...rows.map(r=>normalize(r,type,'zoom_metrics')));}
     catch(error){errors.push(`metrics/${key} ${window.from}–${window.to}: ${error.message}`);allSucceeded=false;break;}
    }
    if(allSucceeded)metricsOk++;
   }
   let instancesChecked=0;
   if(metricsOk<2){
    let accountHosts=[];
    try{accountHosts=(await pages(token,'/users?status=active','users')).map(u=>u.email).filter(Boolean);}
    catch(error){errors.push(`users: ${error.message}`);}
    const hosts=[...new Set([...accountHosts,...(upcoming().hosts||[]).map(h=>h.email),...(upcoming().events||[]).map(e=>e.host_email)].filter(Boolean))];
    if(!hosts.length)errors.push('Report fallback unavailable: no cached account host list');
    for(const email of hosts){
     let allSucceeded=true;
     for(const window of windows){
      try{const rows=await pages(token,`/report/users/${encodeURIComponent(email)}/meetings?from=${window.from}&to=${window.to}`,'meetings');incoming.push(...rows.map(r=>normalize(r,[5,6,9].includes(Number(r.type))?'webinar':'meeting','zoom_report')));}
      catch(error){errors.push(`report/${email} ${window.from}–${window.to}: ${error.message}`);allSucceeded=false;break;}
     }
     if(allSucceeded)reportOk++;
    }
    // A scheduled catalogue item enters Past only when Zoom confirms an
    // actual instance. This also covers small sessions omitted by reports.
    const candidates=new Map((state.observed_upcoming||[]).filter(e=>Date.parse(e.start_time)<now()).map(e=>[`${e.type}:${e.id}`,e]));
    const unavailable=new Set();
    for(const observed of candidates.values()){
     if(unavailable.has(observed.type))continue;
     const resource=observed.type==='meeting'?'past_meetings':'past_webinars',key=observed.type==='meeting'?'meetings':'webinars';
     try{
      const rows=await pages(token,`/${resource}/${encodeURIComponent(observed.id)}/instances`,key);
      incoming.push(...rows.map(r=>normalize({...r,id:observed.id,topic:observed.topic,host_email:observed.host_email,host_name:observed.host_name},observed.type,'zoom_instance')));
      instancesChecked++;
     }catch(error){
      if(/HTTP 401|HTTP 403/.test(error.message)){errors.push(`${resource}: ${error.message}`);unavailable.add(observed.type);}
      else if(!/HTTP 404/.test(error.message))errors.push(`${resource}/${observed.id}: ${error.message}`);
     }
    }
   }
   state.events=mergeEvents(state.events,incoming);
   state.fetched_at=now();
   const complete=metricsOk===2;
   state.coverage={source:complete?'zoom_metrics':reportOk||instancesChecked?'zoom_metrics_reports_and_instances':'local_only',complete,window_days:complete?Math.max(Number(state.coverage?.window_days)||0,days):Number(state.coverage?.window_days)||0,requested_days:days,limits:complete?['Coverage follows Zoom dashboard availability and may exclude very small or unprocessed sessions.']:['Zoom reports omit sessions with fewer than two unique participants. Confirmed past instances fill only webinars and meetings observed by this dashboard; account coverage may be partial.']};
  }catch(error){errors.push(error.message);state.coverage={...state.coverage,complete:false};}
  finally{state.errors=errors;state.fetching=false;save();}
  return snapshot();
 }
 return {snapshot,refresh,needsRefresh,observeUpcoming,mergeEvents,botStatus};
}
module.exports={createPastEvents,mergeEvents,botStatus,dateWindows};
