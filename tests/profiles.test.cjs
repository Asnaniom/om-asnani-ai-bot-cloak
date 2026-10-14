const {test}=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const os=require('node:os');const path=require('node:path');const {ProfileStore}=require('../bridge/manager/profiles');
const {chatReview,cleanSessionKnowledge}=require('../bridge/manager/profile-content');
function setup(t){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'webinar-profile-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return new ProfileStore(dir);}
test('profiles persist, require explicit choice, isolate worker snapshot and action schedules',t=>{const s=setup(t);assert.throws(()=>s.select(undefined));const p=s.save({name:'Claude Workshop',knowledge:'RAG is retrieval augmented generation.',faqs:[{question:'What is RAG?',answer:'Reviewed'}],actions:[{at:'0:15:00',action:'message',text:'Welcome'},{at:'0:16:00',action:'launch_poll',poll:'Check-in'}]});assert.throws(()=>s.save({name:' claude workshop '}));assert.throws(()=>s.save({name:'Bad',actions:[{at:'0:99:01',action:'message',text:'bad'}]}));const env=s.prepare('123',p.id);assert.equal(JSON.parse(fs.readFileSync(env.WEBINAR_PROFILE_PATH)).name,p.name);assert.equal(JSON.parse(fs.readFileSync(env.WEBINAR_MESSAGES_PATH))[0].catch_up,false);s.save({...p,knowledge:'Updated'},p.id);assert.notEqual(JSON.parse(fs.readFileSync(env.WEBINAR_PROFILE_PATH)).knowledge,'Updated');const blank=s.prepare('124','new');assert.equal(JSON.parse(fs.readFileSync(blank.WEBINAR_PROFILE_PATH)).knowledge,'');assert.equal(new ProfileStore(path.dirname(s.dir)).list().length,1);});
test('generated answers remain pending until approval and next run sees reviewed aliases',t=>{
 const s=setup(t);const p=s.save({name:'Claude workshop',knowledge:'Transcript',faqs:[],actions:[]});
 const first=s.prepare('first',p.id);const event={id:'11111111-1111-4111-8111-111111111111',profile_id:p.id,profile_updated_at:p.updated_at,meeting_id:'first',source:'llm_fallback',question:'How do I upload a PDF?',answer:'Use the upload button.',delivery:'delivered',created_at:new Date().toISOString()};
 fs.mkdirSync(first.WEBINAR_LEARNING_LOG,{recursive:true});fs.writeFileSync(path.join(first.WEBINAR_LEARNING_LOG,event.id+'.json'),JSON.stringify(event));
 const second=s.prepare('second',p.id);assert.deepEqual(JSON.parse(fs.readFileSync(second.WEBINAR_PROFILE_PATH)).approved_answers,[]);
 assert.equal(s.learning.pending(p).length,1);
 s.learning.approve(p,event.id,[event.question,'Where can I add a PDF?']);
 const third=s.prepare('third',p.id);const saved=JSON.parse(fs.readFileSync(third.WEBINAR_PROFILE_PATH));assert.equal(saved.approved_answers[0].aliases.length,2);assert.equal(s.learning.pending(p).length,0);
 assert.throws(()=>s.learning.approve(p,event.id,[event.question]));
});
test('one profile prepares isolated concurrent webinar snapshots and review states',async t=>{
 const s=setup(t),p=s.save({name:'Parallel Claude',knowledge:'RAG uses retrieval.',faqs:[],actions:[{at:'0:02:00',action:'launch_poll',poll:'Knowledge check'},{at:'0:03:00',action:'lower_all_hands'},{at:'0:04:00',action:'mute_all'}]});
 const ids=['webinar-a','webinar-b','webinar-c'];
 const envs=await Promise.all(ids.map(id=>Promise.resolve().then(()=>s.prepare(id,p.id))));
 assert.equal(new Set(envs.map(e=>e.WEBINAR_PROFILE_PATH)).size,3);
 assert.equal(new Set(envs.map(e=>e.WEBINAR_MESSAGES_PATH)).size,3);
 for(let i=0;i<ids.length;i++){
  const snapshot=JSON.parse(fs.readFileSync(envs[i].WEBINAR_PROFILE_PATH));
  const actions=JSON.parse(fs.readFileSync(envs[i].WEBINAR_MESSAGES_PATH));
  assert.equal(snapshot.run_meeting_id,ids[i]);
  assert.equal(actions[0].poll,'Knowledge check');
  assert.equal(actions.length,3);
  assert.deepEqual(actions.map(a=>a.action),['launch_poll','lower_all_hands','mute_all']);
 }
 assert.equal(s.questionsAnswers(p.id).observed.length,0);
});
test('unified Q&A retains provenance and never promotes an observed question',t=>{
 const s=setup(t),p=s.save({name:'Q&A',knowledge:'',faqs:[{question:'Reviewed?',answer:'Yes.'}],actions:[],knowledge_additions:[{name:'session.vtt',kind:'session',text:'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHost: Welcome.'},{name:'chat.txt',kind:'chat',text:'00:00:03\tLearner: Why?\n00:00:04\tLearner: Why?'}]});
 const qa=s.questionsAnswers(p.id);assert.equal(qa.observed.length,1);assert.equal(qa.observed[0].question,'Why?');assert.equal(qa.observed[0].count,2);assert.deepEqual(qa.observed[0].times,['00:00:03','00:00:04']);assert.equal(qa.observed[0].source,'chat.txt');assert.equal(qa.approved.length,0);assert.equal(qa.pending.length,0);
 const saved=s.prepare('webinar-a',p.id),snapshot=JSON.parse(fs.readFileSync(saved.WEBINAR_PROFILE_PATH));assert.deepEqual(snapshot.faqs,[{question:'Reviewed?',answer:'Yes.'}]);assert.doesNotMatch(JSON.stringify(snapshot),/Why\?/);
});
test('a reviewed observed answer persists without revoking unrelated approved answers',t=>{
 const s=setup(t),p=s.save({name:'Review evolution',knowledge:'Original teaching.',faqs:[],actions:[],knowledge_additions:[{name:'chat.txt',kind:'chat',text:'00:00:03\tLearner: Why?'}]});
 const first=s.prepare('one',p.id),event={id:'33333333-3333-4333-8333-333333333333',profile_id:p.id,profile_updated_at:p.updated_at,profile_answer_revision:p.answer_revision,meeting_id:'one',source:'llm_fallback',question:'What is a project?',answer:'A saved workspace.',delivery:'delivered'};
 fs.mkdirSync(first.WEBINAR_LEARNING_LOG,{recursive:true});fs.writeFileSync(path.join(first.WEBINAR_LEARNING_LOG,event.id+'.json'),JSON.stringify(event));s.learning.approve(p,event.id,[event.question]);
 const updated=s.save({...p,faqs:[{question:'Why?',answer:'Because retrieval grounds the answer.'}]},p.id);
 assert.equal(updated.answer_revision,p.answer_revision);
 const qa=s.questionsAnswers(p.id);assert.equal(qa.approved.length,1);assert.equal(qa.observed[0].status,'answered');assert.equal(qa.observed[0].answer,'Because retrieval grounds the answer.');
 assert.equal(JSON.parse(fs.readFileSync(s.prepare('two',p.id).WEBINAR_PROFILE_PATH)).approved_answers.length,1);
 assert.throws(()=>s.save({...updated,faqs:[...updated.faqs,{question:'What is a project?',answer:'Conflicting.'}]},p.id),/conflicts with an approved/);
 const changed=s.save({...updated,knowledge_additions:[{name:'more.vtt',kind:'session',text:'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHost: Changed teaching.'}]},p.id);assert.notEqual(changed.answer_revision,p.answer_revision);assert.equal(s.questionsAnswers(p.id).approved.length,0);
});
test('legacy chat is review-only, originals stay intact, and chat-only uploads keep answer revision',t=>{
 const s=setup(t),transcript='WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHost: Claude Projects keep context.',chat='00:00:03\tLearner: What is a Project?\n00:00:04\tLearner: yes\n00:00:05\tPhani - Outskill: Resources at the end.\n00:00:06\tLearner: What is a Project?';
 const p=s.save({name:'Split',knowledge:'',faqs:[],actions:[],knowledge_additions:[{name:'session.vtt',text:transcript,kind:'session'},{name:'chat.txt',text:chat,kind:'chat'}]});
 assert.equal(p.sources.length,2);assert.match(p.knowledge,/What is a Project/);assert.match(p.session_knowledge,/Claude Projects/);assert.doesNotMatch(p.session_knowledge,/What is a Project/);assert.match(p.chat_review_raw,/What is a Project/);assert.equal(p.chat_review.items.find(x=>x.kind==='question').count,2);assert.equal(p.chat_review.noise_count,1);
 const env=s.prepare('first',p.id),snapshot=JSON.parse(fs.readFileSync(env.WEBINAR_PROFILE_PATH));assert.doesNotMatch(snapshot.session_knowledge,/What is a Project/);assert.doesNotMatch(JSON.stringify(snapshot),/chat\.txt|What is a Project/);
 const updated=s.save({...p,knowledge_additions:[{name:'chat-2.txt',kind:'chat',text:'00:00:07\tLearner: Cost?'}]},p.id);assert.equal(updated.answer_revision,p.answer_revision);assert.equal(updated.sources.length,3);assert.match(updated.chat_review_raw,/Cost\?/);
});
test('short substantive questions survive chat cleanup',()=>{const review=chatReview('00:00:01\tA: Why?\n00:00:02\tB: Cost?\n00:00:03\tC: What is 10x?\n00:00:04\tD: Yes, but how?\n00:00:05\tE: boom');assert.equal(review.items.filter(x=>x.kind==='question').length,4);assert.equal(review.noise_count,1);});
test('transcript cleaner removes formatting and only exact overlapping duplicate cues',()=>{
 const raw='session.vtt\r\nWEBVTT\r\n\r\n00:00:01.000 --> 00:00:04.000\r\nHost: Do not delete this.\r\n  code()\r\n\r\n00:00:03.000 --> 00:00:04.000\r\nHost: Do not delete this.\r\n  code()\r\n\r\n00:00:04.000 --> 00:00:06.000\r\nHost: Do not delete this.\r\n  code()\r\n\r\n00:00:06.000 --> 00:00:08.000\r\nHost: A different explanation.';
 const result=cleanSessionKnowledge(raw,['session.vtt']);assert.deepEqual([result.stats.original_cues,result.stats.clean_cues,result.stats.removed_overlap_duplicates],[4,3,1]);assert.equal((result.text.match(/Host: Do not delete this/g)||[]).length,2);assert.match(result.text,/\n  code\(\)/);assert.match(result.text,/Host: A different explanation/);assert.doesNotMatch(result.text,/WEBVTT/);
});
test('answers generated from a previous profile revision need fresh review',t=>{
 const s=setup(t);const p=s.save({name:'Changing workshop',knowledge:'Original',faqs:[],actions:[]});const env=s.prepare('first',p.id);const event={id:'22222222-2222-4222-8222-222222222222',profile_id:p.id,profile_updated_at:p.updated_at,source:'llm_fallback',question:'What is the fee?',answer:'Free.',delivery:'delivered'};
 fs.mkdirSync(env.WEBINAR_LEARNING_LOG,{recursive:true});fs.writeFileSync(path.join(env.WEBINAR_LEARNING_LOG,event.id+'.json'),JSON.stringify(event));const next=s.save({...p,knowledge:'Changed'},p.id);assert.equal(s.learning.pending(next)[0].stale,true);assert.throws(()=>s.learning.approve(next,event.id,[event.question]),/Profile changed/);
});
test('first transcript import binds to intended occurrence and creates one profile',async t=>{const s=setup(t);s.queue('123','Cloud Workshop','2026-09-19T10:00:00Z','occurrence-a');s.queue('124','cloud workshop');assert.equal(s.jobs().length,1);let start='2026-09-20T10:00:00Z',uuid='occurrence-b';let downloads=0;const urls=[];const fake=async url=>{urls.push(String(url));return String(url).includes('/recordings')?{ok:true,json:async()=>({start_time:start,uuid,recording_files:[{status:'completed',recording_type:'audio_transcript',download_url:'https://us06web.zoom.us/rec/download/transcript'}]})}:{ok:true,text:async()=>{downloads++;return 'WEBVTT\n\nRAG is retrieval augmented generation.'}}};await s.collect(async()=> 'secret',fake);assert.equal(urls[0],'https://api.zoom.us/v2/meetings/occurrence-a/recordings');assert.equal(s.list().length,0);assert.match(s.jobs()[0].error,/exact session/);assert.equal(downloads,0);start='2026-09-19T10:00:00Z';const j=s.jobs()[0];j.next_check=0;s.updateJob(j);await s.collect(async()=> 'secret',fake);assert.equal(s.list().length,0);assert.equal(downloads,0);uuid='occurrence-a';const j2=s.jobs()[0];j2.next_check=0;s.updateJob(j2);await s.collect(async()=> 'secret',fake);assert.equal(s.list().length,1);assert.equal(s.jobs()[0].status,'complete');assert.equal(downloads,1);await s.collect(async()=> 'secret',fake);s.queue('125','Cloud Workshop');assert.equal(s.list().length,1);assert.equal(s.jobs().length,1);});
test('recording lookup double encodes special occurrence UUID and retries until transcript is ready',async t=>{const s=setup(t),uuid='/abc//def+ghi=';s.queue('456','Workshop','2026-09-19T10:00:00Z',uuid);let ready=false,downloads=0,lookups=[];const fake=async url=>{if(String(url).includes('/recordings')){lookups.push(String(url));return {ok:true,json:async()=>({start_time:'2026-09-19T10:00:00Z',uuid,recording_files:ready?[{status:'completed',recording_type:'audio_transcript',download_url:'https://zoom.us/rec/download/transcript'}]:[]})}}downloads++;return {ok:true,text:async()=> 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nHello.'}};await s.collect(async()=> 'secret',fake);assert.equal(lookups[0],'https://api.zoom.us/v2/meetings/%252Fabc%252F%252Fdef%252Bghi%253D/recordings');assert.equal(s.jobs()[0].status,'waiting');assert.equal(downloads,0);ready=true;const job=s.jobs()[0];job.next_check=0;s.updateJob(job);await s.collect(async()=> 'secret',fake);assert.equal(s.jobs()[0].status,'complete');assert.equal(s.list().length,1);assert.equal(downloads,1);});
test('upcoming first session waits for actual live start before retrieving',async t=>{const s=setup(t);s.queue('321','Claude Workshop');let downloads=0;const fake=async url=>{downloads++;return {ok:false,status:404}};await s.collect(async()=> 'secret',fake,async()=>null);assert.equal(s.jobs()[0].status,'awaiting_start');assert.equal(downloads,0);const j=s.jobs()[0];j.next_check=0;s.updateJob(j);const started=new Date().toISOString();await s.collect(async()=> 'secret',fake,async()=>({start_time:started,uuid:'uuid-321'}));assert.equal(s.jobs()[0].started_at,started);assert.equal(s.jobs()[0].occurrence_uuid,'uuid-321');assert.equal(downloads,1);});
test('auto import refuses a recording when the live occurrence had no UUID',async t=>{const s=setup(t);s.queue('111','Workshop','2026-09-19T10:00:00Z');let downloads=0;const fake=async url=>String(url).includes('/recordings')?{ok:true,json:async()=>({start_time:'2026-09-19T10:00:00Z',uuid:'later',recording_files:[{status:'completed',recording_type:'audio_transcript',download_url:'https://zoom.us/rec/download/a'}]})}:{ok:true,text:async()=>{downloads++;return 'Transcript'}};await s.collect(async()=> 'secret',fake);assert.equal(downloads,0);assert.equal(s.list().length,0);});
test('malformed profile fields are rejected rather than crashing',t=>{const s=setup(t);for(const bad of [null,{name:'X',faqs:[{question:2,answer:'yes'}]},{name:'X',actions:[{at:'0:01:00',action:'message',text:3}]},{name:'X',knowledge:{text:'secret'}}])assert.throws(()=>s.save(bad));});
test('repeat-session chat uploads add unique context and persist without changing reviewed answers',t=>{
 const s=setup(t);
 const base=s.save({name:'Repeated workshop',knowledge:'Core transcript: RAG uses retrieval.',faqs:[{question:'What is RAG?',answer:'Reviewed answer'}],actions:[],knowledge_additions:[{name:'chat-1.txt',text:'Participant asks about vector search.'}]});
 assert.equal(base.upload_result.added,1);
 const updated=s.save({...base,knowledge_additions:[{name:'chat-1-copy.txt',text:' Participant asks about vector search. '},{name:'chat-2.txt',text:'Participant asks about citations.'}]},base.id);
 assert.deepEqual(updated.upload_result,{added:1,skipped:1});
 assert.match(updated.knowledge,/Core transcript: RAG uses retrieval/);
 assert.match(updated.knowledge,/vector search/);
 assert.match(updated.knowledge,/citations/);
 assert.equal(updated.sources.length,2);
 assert.deepEqual(updated.faqs,[{question:'What is RAG?',answer:'Reviewed answer'}]);
 const again=new ProfileStore(path.dirname(s.dir)).list()[0];
 assert.equal(again.sources.length,2);
 assert.equal(again.knowledge,updated.knowledge);
 assert.equal(again.upload_result,undefined);
 const before=s.list()[0].knowledge;
 assert.throws(()=>s.save({...updated,knowledge:'Edited away source text',knowledge_additions:[{name:'chat-1.txt',text:'Participant asks about vector search.'}]},updated.id),/cannot be edited directly/);
 assert.equal(s.list()[0].knowledge,before);
 assert.throws(()=>s.save({...updated,knowledge_additions:[{name:'huge.txt',text:'x'.repeat(2_000_000)}]},updated.id),/2 MB/);
 assert.equal(s.list()[0].knowledge,before);
});
