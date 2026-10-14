'use strict';

const DEFAULT_TZ = 'Asia/Kolkata';
const DAY_MS = 86400000;

function partsAt(ms, timeZone) {
  const out = {};
  for (const p of new Intl.DateTimeFormat('en-CA', { timeZone, year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit', hourCycle:'h23' }).formatToParts(new Date(ms))) {
    if (p.type !== 'literal') out[p.type] = Number(p.value);
  }
  return out;
}
function zonedMs(parts, timeZone) {
  let guess = Date.UTC(parts.year, parts.month-1, parts.day, parts.hour||0, parts.minute||0, parts.second||0);
  for (let i=0;i<3;i++) {
    const got=partsAt(guess,timeZone);
    const shown=Date.UTC(got.year,got.month-1,got.day,got.hour,got.minute,got.second);
    guess += Date.UTC(parts.year,parts.month-1,parts.day,parts.hour||0,parts.minute||0,parts.second||0)-shown;
  }
  return guess;
}
function parseClock(value, fallback) {
  const s=String(value||fallback); const m=/^(\d{2}):(\d{2})$/.exec(s);
  if(!m) throw Error('day_start and day_end must use HH:MM');
  const h=Number(m[1]), min=Number(m[2]);
  if(min>59||h>24||(h===24&&min!==0)) throw Error('Invalid working-hours clock');
  return h*60+min;
}
function typeInfo(code) {
  const n=Number(code); const labels={1:'Basic',2:'Licensed',3:'On-prem',99:'None'};
  return {code:Number.isFinite(n)?n:null,label:labels[n]||'Unknown'};
}
function localDate(ms,tz){const p=partsAt(ms,tz);return {year:p.year,month:p.month,day:p.day};}
function addDate(d, days){const x=new Date(Date.UTC(d.year,d.month-1,d.day+days));return {year:x.getUTCFullYear(),month:x.getUTCMonth()+1,day:x.getUTCDate()};}
function dayPoint(d,minutes,tz){if(minutes===1440)return zonedMs({...addDate(d,1),hour:0,minute:0},tz);return zonedMs({...d,hour:Math.floor(minutes/60),minute:minutes%60},tz);}
function mergeBusy(rows){
  const sorted=rows.filter(x=>x.end>x.start).sort((a,b)=>a.start-b.start);const out=[];
  for(const row of sorted){const last=out.at(-1);if(last&&row.start<=last.end){last.end=Math.max(last.end,row.end);last.events.push(...row.events);}else out.push({...row,events:[...row.events]});}
  return out;
}
function buildAvailability(state, query={}, now=Date.now()) {
  const timezone=String(query.timezone||DEFAULT_TZ);
  try { new Intl.DateTimeFormat('en',{timeZone:timezone}); } catch { throw Error('Invalid timezone'); }
  const startMin=parseClock(query.day_start,'00:00'), endMin=parseClock(query.day_end,'24:00');
  if(endMin<=startMin) throw Error('day_end must be after day_start (use 24:00 for midnight)');
  const minSlot=Math.max(1,Math.min(1440,Number(query.min_slot_minutes)||60));
  const from=query.from?Date.parse(query.from):now;
  const to=query.to?Date.parse(query.to):from+7*DAY_MS;
  if(!Number.isFinite(from)||!Number.isFinite(to)||to<=from||to-from>31*DAY_MS) throw Error('Availability range must be valid and at most 31 days');
  const hosts=Array.isArray(state.hosts)?state.hosts:[]; const events=Array.isArray(state.events)?state.events:[];
  const globalReasons=[];
  if(!state.fetched_at)globalReasons.push('Zoom schedule has not been fetched');
  if(Array.isArray(state.errors)&&state.errors.length)globalReasons.push('Some Zoom account requests failed');
  const accounts=hosts.map(host=>{
    const reasons=[...(host.schedule_coverage?.reasons||[])];
    if(!host.schedule_coverage?.complete) reasons.push('Meeting and webinar schedule coverage is incomplete');
    const relevant=events.filter(e=>String(e.host_email||'').toLowerCase()===String(host.email||'').toLowerCase()).map(e=>{
      const start=Date.parse(e.start_time), duration=Number(e.duration_min);
      if(!Number.isFinite(start)||!Number.isFinite(duration)||duration<=0)return null;
      return {start,end:start+duration*60000,events:[{id:e.id,type:e.type,topic:e.topic||''}]};
    }).filter(Boolean);
    const merged=mergeBusy(relevant);
    const busy=merged.filter(x=>x.end>from&&x.start<to).map(x=>({start:new Date(Math.max(x.start,from)).toISOString(),end:new Date(Math.min(x.end,to)).toISOString(),events:x.events}));
    const free=[];
    const complete=reasons.length===0&&Boolean(state.fetched_at);
    if(complete){let d=localDate(from,timezone);for(let guard=0;guard<33;guard++,d=addDate(d,1)){
      const ws=Math.max(from,dayPoint(d,startMin,timezone)),we=Math.min(to,dayPoint(d,endMin,timezone));
      if(ws>=to)break;if(we<=ws)continue;let cursor=ws;
      for(const b of merged){if(b.end<=cursor||b.start>=we)continue;if(b.start-cursor>=minSlot*60000)free.push({start:new Date(cursor).toISOString(),end:new Date(Math.min(b.start,we)).toISOString(),duration_minutes:Math.round((Math.min(b.start,we)-cursor)/60000)});cursor=Math.max(cursor,b.end);if(cursor>=we)break;}
      if(we-cursor>=minSlot*60000)free.push({start:new Date(cursor).toISOString(),end:new Date(we).toISOString(),duration_minutes:Math.round((we-cursor)/60000)});
    }}
    return {email:host.email,name:host.host_name||host.name||host.email,account_type:typeInfo(host.account_type),capacity:{meeting:host.meeting_capacity??null,webinar:host.webinar_capacity??null},coverage:{complete,reasons:[...new Set(reasons)]},busy,free};
  });
  const complete=accounts.length>0&&accounts.every(a=>a.coverage.complete)&&globalReasons.length===0;
  return {range:{from:new Date(from).toISOString(),to:new Date(to).toISOString(),timezone,day_start:query.day_start||'00:00',day_end:query.day_end||'24:00',min_slot_minutes:minSlot},accounts,coverage:{complete,reasons:globalReasons},source:{fetched_at:state.fetched_at||null,next_fetch_at:state.next_fetch_at||null}};
}
module.exports={buildAvailability,mergeBusy,zonedMs,partsAt};
