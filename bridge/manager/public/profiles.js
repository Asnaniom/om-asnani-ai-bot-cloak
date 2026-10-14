let webinarProfiles=[];
let knowledgeAdditionsSupported=false;
const profileSelections=JSON.parse(sessionStorage.getItem('webinar-profile-selections')||'{}');
function profileOptions(selected='') { return '<option value="">Select webinar profile…</option><option value="new" '+(selected==='new'?'selected':'')+'>New webinar / no profile</option>'+webinarProfiles.map(p=>'<option value="'+escape(p.id)+'" '+(p.id===selected?'selected':'')+'>'+escape(p.name)+'</option>').join(''); }
function profileChoice(e){return profileSelections[String(e.id)+'|'+(e.start_time||'')]||'';}
function profileControl(e){return '<label class="profile-choice"><span class="sr-only">Webinar profile</span><select aria-label="Webinar profile for '+escape(e.topic||'this session')+'" data-profile-id="'+escape(e.id)+'">'+profileOptions(profileChoice(e))+'</select></label><details class="playback-settings"><summary title="Optional recording playback timing">Playback</summary><div class="playback-settings-panel"><label>Actual recording playback start with timezone<input data-playback-start="'+escape(e.id)+'" type="text" placeholder="2026-09-19T10:00:00+05:30"></label><small>Set this only when replaying a recording. Use the time playback actually begins.</small></div></details>';}
function bindProfileChoices(events){document.querySelectorAll('[data-profile-id]').forEach((select,i)=>{const e=events[i];const btn=select.closest('.upcoming-row').querySelector('.add-btn');btn.disabled=isUpcomingAttemptActive(e)||!select.value;btn.title=!select.value?'Select a webinar profile first':!browserJoinReady()?browserJoinExplanation():'';select.onchange=()=>{profileSelections[String(e.id)+'|'+(e.start_time||'')]=select.value;sessionStorage.setItem('webinar-profile-selections',JSON.stringify(profileSelections));btn.disabled=isUpcomingAttemptActive(e)||!select.value;btn.title=!select.value?'Select a webinar profile first':!browserJoinReady()?browserJoinExplanation():'';};});}

function showProfileList(){
 document.getElementById('profileForm').hidden=true;
 document.getElementById('profileBrowse').hidden=false;
 document.getElementById('newProfile').focus();
}
function showProfileEditor(){
 document.getElementById('profileBrowse').hidden=true;
 document.getElementById('profileForm').hidden=false;
 document.getElementById('profileName').focus();
}
async function loadWebinarProfiles(){
 const r=await fetch('/api/webinar-profiles');
 if(!r.ok)throw Error('Could not load webinar profiles');
 const data=await r.json();
 webinarProfiles=data.profiles;
 knowledgeAdditionsSupported=data.knowledge_additions_supported===true;
 const manual=document.getElementById('manualProfile');
 const selected=manual.value;
 manual.innerHTML=profileOptions(selected);
 document.getElementById('addBtn').disabled=!manual.value;
 document.getElementById('addBtn').textContent=browserJoinReady()?'Join':'Check readiness';
 document.getElementById('profileCount').textContent=webinarProfiles.length+' saved '+(webinarProfiles.length===1?'profile':'profiles');
 document.getElementById('profileList').innerHTML=webinarProfiles.length
  ?webinarProfiles.map(p=>'<article class="profile-row"><div class="type-icon" aria-hidden="true">🎙</div><div class="topic"><div>'+escape(p.name)+'</div><div class="topic-host">Webinar profile</div></div><div class="profile-row-detail"><span class="profile-detail-label">FAQ answers</span><strong>'+p.faqs.length+'</strong></div><div class="profile-row-detail"><span class="profile-detail-label">Automated actions</span><strong>'+p.actions.filter(a=>a.enabled!==false).length+' enabled · '+p.actions.filter(a=>a.enabled===false).length+' drafts</strong></div><div class="profile-row-detail"><span class="profile-detail-label">Knowledge</span><strong>'+p.knowledge.length.toLocaleString()+' characters</strong></div><button type="button" class="profile-edit" data-edit-profile="'+escape(p.id)+'" aria-label="Edit '+escape(p.name)+'">Edit profile</button></article>').join('')
  :'<div class="upcoming-empty">No webinar profiles yet. Create a profile to save knowledge, FAQ answers, and automated actions.</div>';
 document.querySelectorAll('[data-edit-profile]').forEach(b=>b.onclick=()=>editProfile(webinarProfiles.find(p=>p.id===b.dataset.editProfile)));
 document.getElementById('profileImports').innerHTML=data.imports.map(j=>'<p><b>'+escape(j.name)+'</b> — '+escape(j.status==='complete'?'Profile created':j.error||'Waiting for the first session’s Zoom transcript')+(j.status!=='complete'?' <button data-retry-import="'+escape(j.id)+'">Check again</button>':'')+'</p>').join('');
 document.querySelectorAll('[data-retry-import]').forEach(b=>b.onclick=async()=>{b.disabled=true;try{await fetch('/api/webinar-profiles/imports/'+b.dataset.retryImport+'/retry',{method:'POST'});await loadWebinarProfiles();}catch(e){document.getElementById('profileListStatus').textContent=e.message;}finally{b.disabled=false;}});
}
let editingProfileId=null;
let pendingKnowledgeSources=[];
let profilePolls=[];
function renderProfileSources(saved=[]){
 const isChat=s=>s.kind==='chat'||(!s.kind&&/chat/i.test(s.name||''));
 const session=saved.filter(s=>!isChat(s)).length+pendingKnowledgeSources.filter(s=>!isChat(s)).length;
 const chat=saved.filter(isChat).length+pendingKnowledgeSources.filter(isChat).length;
 document.getElementById('profileKnowledgeHint').textContent=session?session+' session source'+(session===1?'':'s')+' retained. Add another file to update knowledge.':'';
 document.getElementById('profileChatFiles').closest('label').title=chat?chat+' chat export'+(chat===1?'':'s')+' retained':'';
}
function renderChatReview(observed=[]){
 const box=document.getElementById('profileChatReview');
 const questions=Array.isArray(observed)?observed:[];
 box.replaceChildren();
 for(const item of questions){const text=item.question||item.text;if(item.status==='answered'){const faq=[...document.querySelectorAll('#profileFaqs .profile-faq')].find(r=>r.querySelector('input').value.trim().toLowerCase()===text.trim().toLowerCase());if(faq){faq.querySelector('.profile-review-state').textContent='Reviewed answer · Observed in chat · Active next run';continue;}}const row=document.createElement('div');row.className='profile-observed-question';const question=document.createElement('p');question.textContent=text;const meta=document.createElement('small');meta.textContent='Observed · '+(item.status==='answered'?'Reviewed answer':'Needs answer')+(item.source?' · '+item.source:'')+(item.first_at?' · '+item.first_at:'')+(item.count>1?' · '+item.count+' times':'');const answer=document.createElement('textarea');answer.setAttribute('aria-label','Answer for observed question');answer.placeholder='Write a reviewed answer';answer.value=item.answer||'';if(item.status==='answered')answer.readOnly=true;row.append(question,meta,answer);if(item.status!=='answered'){const add=document.createElement('button');add.type='button';add.textContent='Add reviewed answer';add.onclick=()=>{if(!answer.value.trim())return;addFaq({question:text,answer:answer.value.trim()});row.remove();};row.append(add);}box.append(row);}
}
function addFaq(f={},saved=false) {const row=document.createElement('div');row.className='profile-faq';row.innerHTML='<span class="profile-review-state"></span><input aria-label="FAQ question" placeholder="Question"><textarea aria-label="FAQ answer" placeholder="Reviewed answer"></textarea><button type="button">Remove</button>';row.querySelector('.profile-review-state').textContent=saved?'Reviewed answer · Active next run':'Reviewed answer · Save profile to use';row.querySelector('input').value=f.question||'';row.querySelector('textarea').value=f.answer||'';row.querySelector('button').onclick=()=>row.remove();document.getElementById('profileFaqs').append(row);}
function updateActionDetails(row,poll=''){
 const type=row.querySelector('[data-action-type]').value,details=row.querySelector('[data-action-details]');details.replaceChildren();
 if(type==='message'){const field=document.createElement('textarea');field.setAttribute('aria-label','Chat message');field.placeholder='Exact chat message';field.value=row.dataset.message||'';details.append(field);return;}
 if(type.includes('poll')){const field=document.createElement('input');field.type='text';field.setAttribute('aria-label','Poll title');field.placeholder='Exact poll title in the webinar';field.value=poll||'';details.append(field);const hint=document.createElement('small');hint.textContent='Matched to this webinar’s poll when the bot joins.';details.append(hint);return;}
 const hint=document.createElement('small');hint.textContent='No additional details.';details.append(hint);
}
function addAction(a={}){
 const row=document.createElement('div');row.className='profile-action';
 row.innerHTML='<label class="action-enable"><input data-action-enabled type="checkbox"> Enable</label><label>Time <input data-action-time aria-label="Action time" placeholder="0:15:00"></label><label>Action <select data-action-type aria-label="Action type"><option value="message">Send chat</option><option value="launch_poll">Start poll</option><option value="end_poll">End poll</option><option value="share_poll_results">Share poll results</option><option value="disable_reactions">Disable reactions</option><option value="enable_reactions">Enable reactions</option><option value="lower_all_hands">Lower all hands</option><option value="mute_all">Mute all</option></select></label><label>Count time from <select data-action-timing aria-label="Count time from"><option value="meeting_start">Webinar start</option><option value="recording_playback">Recording playback start</option></select></label><button type="button" data-action-remove>Remove</button><div data-action-details></div><p data-action-review></p>';
 row.dataset.message=a.text||'';row.dataset.poll=a.poll||'';row.dataset.source=a.source||'';row.dataset.reviewFlags=JSON.stringify(a.review_flags||[]);
 row.querySelector('[data-action-enabled]').checked=a.enabled!==undefined?a.enabled:Object.keys(a).length>0;
 row.querySelector('[data-action-time]').value=a.at||'0:15:00';row.querySelector('[data-action-type]').value=a.action||'message';row.querySelector('[data-action-timing]').value=a.timing_basis||'meeting_start';
 row.querySelector('[data-action-type]').onchange=()=>{const message=row.querySelector('[data-action-details] textarea'),poll=row.querySelector('[data-action-details] input');if(message)row.dataset.message=message.value;if(poll)row.dataset.poll=poll.value;updateActionDetails(row,row.dataset.poll);};
 row.querySelector('[data-action-remove]').onclick=()=>row.remove();updateActionDetails(row,a.poll||'');
 const flags=a.review_flags||[];row.querySelector('[data-action-review]').textContent=a.source==='recovered_chat'?(flags.includes('dated_content')?'Check dates before enabling. ':'')+(flags.includes('link')?'Check link before enabling. ':'')+(flags.includes('audience_unverified')?'Audience unverified. ':''):'';
 document.getElementById('profileActions').append(row);
}

async function loadLearnedAnswers(id){
 const box=document.getElementById('profileLearnedAnswers');const status=document.getElementById('profileLearningStatus');
 if(!id){renderChatReview([]);box.replaceChildren();return;}
 const r=await fetch('/api/webinar-profiles/'+encodeURIComponent(id)+'/questions-answers');const data=await r.json();if(!r.ok)throw Error(data.error||'Could not load questions and answers');
 renderChatReview(data.observed||[]);
 box.replaceChildren();
 for(const item of data.pending){
  const row=document.createElement('div');row.className='profile-learned-answer';
  const question=document.createElement('p');question.textContent=item.question;
  const answer=document.createElement('textarea');answer.value=item.answer;answer.readOnly=true;answer.setAttribute('aria-label','Generated answer awaiting review');
  const date=item.created_at?new Date(item.created_at):null;
  const meta=document.createElement('small');meta.textContent=(item.stale?'Needs fresh review':'Pending review')+(date&&!Number.isNaN(date.valueOf())?' · '+date.toLocaleDateString():'')+(item.meeting_id?' · webinar '+item.meeting_id:'');
  const aliases=document.createElement('textarea');aliases.setAttribute('aria-label','Approved question wordings');aliases.value=item.question;aliases.placeholder='One question wording per line';
  const approve=document.createElement('button');approve.type='button';approve.textContent='Approve for next run';approve.disabled=item.stale;
  approve.onclick=async()=>{try{const result=await fetch('/api/webinar-profiles/'+encodeURIComponent(id)+'/learned-answers/'+encodeURIComponent(item.id)+'/approve',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({aliases:aliases.value.split('\n').map(s=>s.trim()).filter(Boolean)})});const body=await result.json();if(!result.ok)throw Error(body.error);status.textContent='Answer approved for the next bot join.';await loadLearnedAnswers(id);}catch(e){status.textContent=e.message;}};
  const dismiss=document.createElement('button');dismiss.type='button';dismiss.textContent='Dismiss';dismiss.onclick=async()=>{try{const result=await fetch('/api/webinar-profiles/'+encodeURIComponent(id)+'/learned-answers/'+encodeURIComponent(item.id)+'/dismiss',{method:'POST'});const body=await result.json();if(!result.ok)throw Error(body.error);status.textContent='Answer dismissed.';await loadLearnedAnswers(id);}catch(e){status.textContent=e.message;}};
  row.append(question,answer,meta,aliases,approve,dismiss);box.append(row);
 }
 for(const item of data.approved){const row=document.createElement('div');row.className='profile-learned-answer';const question=document.createElement('p');question.textContent=item.question||(item.aliases||[])[0]||'';const answer=document.createElement('textarea');answer.value=item.answer;answer.readOnly=true;answer.setAttribute('aria-label','Approved generated answer');const meta=document.createElement('small');const date=item.approved_at?new Date(item.approved_at):null;meta.textContent='Approved · Active next run'+(date&&!Number.isNaN(date.valueOf())?' · '+date.toLocaleDateString():'');row.append(question,answer,meta);box.append(row);}
 if(data.outdated_approved_count){const note=document.createElement('small');note.textContent=data.outdated_approved_count+' older approved answer(s) held back for review';box.append(note);}
}
function editProfile(p){
 editingProfileId=p?.id||null;pendingKnowledgeSources=[];profilePolls=[];
 document.getElementById('profileName').value=p?.name||'';
 document.getElementById('profileKnowledge').value=p?.session_knowledge||p?.knowledge||'';
 const cleanup=p?.session_cleanup;document.getElementById('profileCleanupSummary').textContent=cleanup?'Cleaned for answers: '+cleanup.clean_cues+' timestamped cues from '+cleanup.original_cues+' original cues; '+cleanup.removed_overlap_duplicates+' exact overlapping duplicates removed. Original: '+cleanup.raw_characters.toLocaleString()+' characters; cleaned: '+cleanup.clean_characters.toLocaleString()+' characters.':'Original session text is kept when this profile is saved.';
 document.getElementById('profileKnowledge').readOnly=!!p?.sources?.length;
 document.getElementById('profileKnowledgeLabel').textContent=p?.sources?.length?'Imported session knowledge preview':'Session transcript and notes';
 document.getElementById('profileKnowledgeHint').textContent=p?.sources?.length?'Saved source content is read-only. Add another session file to update answer knowledge.':'';
 renderChatReview([]);
 document.getElementById('profileSessionFiles').value='';document.getElementById('profileChatFiles').value='';
 document.getElementById('profileFaqs').replaceChildren();document.getElementById('profileActions').replaceChildren();for(const f of p?.faqs||[])addFaq(f,true);for(const a of p?.actions||[])addAction(a);renderProfileSources(p?.sources||[]);
 document.getElementById('profileEditorTitle').textContent=p?'Update webinar profile':'Create webinar profile';document.getElementById('saveProfile').textContent=p?'Update Profile':'Save webinar profile';document.getElementById('profileStatus').textContent='';document.getElementById('profileLearningStatus').textContent='';loadLearnedAnswers(editingProfileId).catch(e=>document.getElementById('profileLearningStatus').textContent=e.message);showProfileEditor();
}
document.getElementById('newProfile').onclick=()=>editProfile(null);
document.getElementById('backToProfiles').onclick=showProfileList;
document.getElementById('tabProfiles').addEventListener('click',()=>{
 if(!document.getElementById('panelProfiles').hidden)showProfileList();
});
document.getElementById('addProfileFaq').onclick=()=>addFaq();document.getElementById('addProfileAction').onclick=()=>addAction();
document.getElementById('manualProfile').onchange=e=>{document.getElementById('addBtn').disabled=!e.target.value;document.getElementById('addBtn').textContent=browserJoinReady()?'Join':'Check readiness';};
async function receiveProfileFiles(e,kind){const status=document.getElementById('profileStatus');try{for(const file of e.target.files){if(file.size>5000000)throw Error('File exceeds 5 MB');status.textContent='Reading '+file.name+'…';const base64=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result.split(',')[1]);reader.onerror=reject;reader.readAsDataURL(file);});const r=await fetch('/api/webinar-profiles/extract',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:file.name,base64})});const j=await r.json();if(!r.ok)throw Error(j.error);pendingKnowledgeSources.push({name:file.name,kind,text:j.text});}renderProfileSources(webinarProfiles.find(p=>p.id===editingProfileId)?.sources||[]);status.textContent='Files ready to add. Save the profile to keep them.';}catch(err){status.textContent=err.message;}finally{e.target.value='';}}
document.getElementById('profileSessionFiles').onchange=e=>receiveProfileFiles(e,'session');
document.getElementById('profileChatFiles').onchange=e=>receiveProfileFiles(e,'chat');
document.getElementById('profileForm').onsubmit=async e=>{
 e.preventDefault();const status=document.getElementById('profileStatus');
 const body={id:editingProfileId,name:document.getElementById('profileName').value,knowledge:document.getElementById('profileKnowledge').value,knowledge_additions:pendingKnowledgeSources,faqs:[...document.querySelectorAll('#profileFaqs .profile-faq')].map(r=>({question:r.querySelector('input').value,answer:r.querySelector('textarea').value})),actions:[...document.querySelectorAll('#profileActions .profile-action')].map(r=>{const action=r.querySelector('[data-action-type]').value;const value=r.querySelector('[data-action-details] textarea, [data-action-details] input')?.value||'';return {at:r.querySelector('[data-action-time]').value,action,text:action==='message'?value:'',poll:action.includes('poll')?value:'',enabled:r.querySelector('[data-action-enabled]').checked,timing_basis:r.querySelector('[data-action-timing]').value,source:r.dataset.source||'',review_flags:JSON.parse(r.dataset.reviewFlags||'[]')};})};
 try{if(pendingKnowledgeSources.length&&!knowledgeAdditionsSupported)throw Error('Knowledge updates require a dashboard restart before these files can be saved');const r=await fetch('/api/webinar-profiles',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});const p=await r.json();if(!r.ok)throw Error(p.error);if(pendingKnowledgeSources.length&&!p.upload_result)throw Error('Knowledge files were not confirmed by the server. Restart the dashboard and review this profile.');editingProfileId=p.id;pendingKnowledgeSources=[];await loadWebinarProfiles();const count=p.upload_result||{};document.getElementById('profileListStatus').textContent='Webinar profile saved. '+(count.added||0)+' source '+((count.added||0)===1?'file':'files')+' added'+(count.skipped?', '+count.skipped+' duplicate '+(count.skipped===1?'file':'files')+' skipped':'')+'. Updates apply when a bot next joins.';showProfileList();refreshUpcoming().catch(()=>{});}catch(err){status.textContent=err.message;}
};
loadWebinarProfiles().then(()=>refreshUpcoming()).catch(e=>document.getElementById('profileListStatus').textContent=e.message);
setInterval(()=>loadWebinarProfiles().catch(()=>{}),60000);
