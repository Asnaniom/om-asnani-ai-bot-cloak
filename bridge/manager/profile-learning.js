const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const norm = s => String(s || '').normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}_]+/gu)?.join(' ') || '';
function write(file, value) {
 fs.mkdirSync(path.dirname(file), {recursive:true});
 const tmp=file+'.'+crypto.randomUUID()+'.tmp';
 fs.writeFileSync(tmp, JSON.stringify(value,null,2), {mode:0o600});
 fs.renameSync(tmp,file);
}
function read(file, fallback) {try{return JSON.parse(fs.readFileSync(file,'utf8'));}catch{return fallback;}}
function safeId(id) {if(!/^[a-f0-9-]{36}$/i.test(String(id)))throw Error('Invalid profile ID');return id;}
class ProfileLearning {
 constructor(dir){this.dir=path.join(dir,'webinar-profiles','learning');}
 eventsDir(id){return path.join(this.dir,safeId(id),'events');}
 reviewFile(id){return path.join(this.dir,safeId(id),'review.json');}
 state(id){return read(this.reviewFile(id),{decisions:{},approved:[]});}
 events(id){let names=[];try{names=fs.readdirSync(this.eventsDir(id));}catch{return [];}return names.filter(n=>/^[a-f0-9-]{36}\.json$/i.test(n)).flatMap(n=>{const e=read(path.join(this.eventsDir(id),n),null);return e&&e.profile_id===id&&e.source==='llm_fallback'?[e]:[];});}
 pending(profile){
  const state=this.state(profile.id), groups=new Map();
  for(const e of this.events(profile.id)){
   if(state.decisions[e.id]||!e.question||!e.answer)continue;
   const revision=e.profile_answer_revision||e.profile_updated_at;
   const pair=String(revision)+'\u0000'+norm(e.question)+'\u0000'+e.answer.trim();
   if(!groups.has(pair))groups.set(pair,{id:e.id,question:e.question,answer:e.answer,delivery:e.delivery,created_at:e.created_at,profile_updated_at:e.profile_updated_at,profile_answer_revision:e.profile_answer_revision,meeting_id:e.meeting_id,duplicate_count:0,event_ids:[]});
   const g=groups.get(pair);g.duplicate_count++;g.event_ids.push(e.id);
  }
  return [...groups.values()].map(g=>({...g,stale:g.profile_answer_revision?g.profile_answer_revision!==profile.answer_revision:g.profile_updated_at!==profile.updated_at})).sort((a,b)=>String(b.created_at).localeCompare(String(a.created_at)));
 }
 approve(profile,eventId,aliases){
  const pending=this.pending(profile).find(p=>p.event_ids.includes(eventId));
  if(!pending)throw Error('Pending answer not found');
  if(pending.stale)throw Error('Profile changed since this answer was generated; review against the current source first');
  if(!Array.isArray(aliases)||!aliases.length||aliases.length>20)throw Error('Add 1–20 question aliases');
  const clean=[...new Map(aliases.map(a=>String(a||'').trim()).filter(a=>a&&a.length<=500).map(a=>[norm(a),a])).values()];
  if(!clean.some(a=>norm(a)===norm(pending.question)))throw Error('Keep the original question as an alias');
  const state=this.state(profile.id);
  const existing=[...(profile.faqs||[]).map(f=>({aliases:[f.question],answer:f.answer})),...state.approved];
  for(const alias of clean){
   const conflict=existing.find(e=>e.aliases.some(a=>norm(a)===norm(alias)));
   if(conflict&&conflict.answer!==pending.answer)throw Error('Question alias conflicts with an existing approved answer or FAQ');
  }
  const same=state.approved.find(a=>a.answer===pending.answer);
  if(same)same.aliases=[...new Map([...same.aliases,...clean].map(a=>[norm(a),a])).values()];
  else state.approved.push({id:crypto.randomUUID(),answer:pending.answer,aliases:clean,source_event_id:pending.id,approved_at:Date.now(),source_profile_updated_at:profile.updated_at,source_answer_revision:profile.answer_revision});
  for(const id of pending.event_ids)state.decisions[id]='approved';
  write(this.reviewFile(profile.id),state);
  return state.approved;
 }
 dismiss(profile,eventId){
  const pending=this.pending(profile).find(p=>p.event_ids.includes(eventId));
  if(!pending)throw Error('Pending answer not found');
  const state=this.state(profile.id);
  for(const id of pending.event_ids)state.decisions[id]='dismissed';
  write(this.reviewFile(profile.id),state);
 }
}
module.exports={ProfileLearning};
