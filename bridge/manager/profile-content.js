const crypto=require('node:crypto');

const normalize=s=>String(s||'').normalize('NFKC').toLowerCase().replace(/\s+/g,' ').trim();
function sourceKind(source){return source.kind==='chat'||source.kind==='session'?source.kind:/chat/i.test(source.name||'')?'chat':'session';}
function splitContent(profile){
 const text=String(profile.knowledge||''), sources=profile.sources||[];
 const markers=sources.flatMap(source=>{const name=String(source.name||'');if(!name)return[];const match=RegExp('(?:^|\\n)'+name.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'\\s*\\n').exec(text);return match?[{start:match.index+(match[0].startsWith('\n')?1:0),bodyStart:match.index+match[0].length,name,kind:sourceKind(source)}]:[];}).sort((a,b)=>a.start-b.start);
 if(!markers.length)return {session_knowledge:text,chat_review_raw:''};
 const session=[],chat=[];
 if(text.slice(0,markers[0].start).trim())session.push(text.slice(0,markers[0].start).trim());
 markers.forEach((m,i)=>{const body=text.slice(m.bodyStart,markers[i+1]?.start??text.length).trim();(m.kind==='chat'?chat:session).push(m.name+'\n'+body);});
 return {session_knowledge:session.join('\n\n'),chat_review_raw:chat.join('\n\n')};
}
const CUE_LINE=/^(\d{2}:\d{2}:\d{2}[.,]\d{3})\s*-->\s*(\d{2}:\d{2}:\d{2}[.,]\d{3})(.*)$/;
function seconds(stamp){const [h,m,rest]=stamp.replace(',','.').split(':');return Number(h)*3600+Number(m)*60+Number(rest);}
function cleanSessionKnowledge(raw,sourceNames=[]){
 const lines=String(raw||'').replace(/\r\n?/g,'\n').split('\n');
 const names=new Set(sourceNames.map(String));
 const out=[];let originalCues=0,removedOverlapDuplicates=0,firstCueSeen=false;
 let lastCue=null;
 for(let i=0;i<lines.length;i++){
  const line=lines[i].replace(/[ \t]+$/,'');
  const cue=CUE_LINE.exec(line.trim());
  if(cue){
   firstCueSeen=true;originalCues++;
   let end=i+1;while(end<lines.length&&!CUE_LINE.test(lines[end].trim())&&!names.has(lines[end].trim())&&!(/^\d+$/.test(lines[end].trim())&&CUE_LINE.test((lines[end+1]||'').trim())))end++;
   const bodyLines=lines.slice(i+1,end);while(bodyLines.length&&!bodyLines[0].trim())bodyLines.shift();while(bodyLines.length&&!bodyLines[bodyLines.length-1].trim())bodyLines.pop();
   const body=bodyLines.join('\n');
   const exactOverlapping=lastCue&&seconds(cue[1])<lastCue.end&&seconds(cue[2])===lastCue.end&&body===lastCue.body;
   if(exactOverlapping){removedOverlapDuplicates++;i=end-1;continue;}
   out.push(cue[1]+' --> '+cue[2]+cue[3],body);
   lastCue={end:seconds(cue[2]),body};i=end-1;continue;
  }
  if(names.has(line.trim())){lastCue=null;firstCueSeen=false;}
  if(!firstCueSeen&&line.trim()==='WEBVTT')continue;
  if(/^\d+$/.test(line.trim())&&CUE_LINE.test((lines[i+1]||'').trim()))continue;
  out.push(line);
 }
 const cleaned=out.join('\n').replace(/\n{3,}/g,'\n\n').trim();
 return {text:cleaned,stats:{raw_characters:String(raw||'').length,clean_characters:cleaned.length,original_cues:originalCues,clean_cues:originalCues-removedOverlapDuplicates,removed_overlap_duplicates:removedOverlapDuplicates}};
}
function chatReview(raw){
 const entries=[];let current=null,unparsed=0;
 for(const line of String(raw||'').split(/\r?\n/)){
  const match=/^(\d{2}:\d{2}:\d{2})\t([^:\t]+):[ \t]*(.*)$/.exec(line);
  if(match){current={at:match[1],sender:match[2].trim(),text:match[3].trim()};entries.push(current);}
  else if(current&&line.trim())current.text+='\n'+line.trim();
  else if(line.trim()&&!/\.(txt|md|vtt|srt)$/i.test(line.trim()))unparsed++;
 }
 const groups=new Map();let noise_count=0,other_count=0;
 for(const e of entries){
  const text=e.text.trim();
  if(!text)continue;
  if(/^(?:yes+|yep|yeah|no+|ok(?:ay)?|boom+|b+o+m+|mb|me+|clear|ready|thanks?|wow|heart|thumbs?\s*up|[0-9]+x?|[\p{Emoji_Presentation}\p{Extended_Pictographic}\s!?.,]+)$/iu.test(text)){noise_count++;continue;}
  const broadcast=/\boutskill\b/i.test(e.sender)&&(/https?:\/\/|\b[^\s@]+@[^\s@]+\.[^\s@]+\b|\n/.test(text)||text.length>=70);
  const question=/\?|^(?:how|what|why|when|where|who|which|can|could|is|are|do|does|please tell|please explain)\b/i.test(text);
  const kind=broadcast?'broadcast_candidate':question?'question':'other';
  if(kind==='other'){other_count++;continue;}
  const key=kind+'\0'+normalize(text),prior=groups.get(key);
  if(prior){prior.count++;prior.last_at=e.at;prior.times.push(e.at);}
  else groups.set(key,{kind,text,sender:e.sender,first_at:e.at,last_at:e.at,times:[e.at],count:1});
 }
 return {items:[...groups.values()].sort((a,b)=>a.first_at.localeCompare(b.first_at)),noise_count,other_count,unparsed_count:unparsed,total_messages:entries.length};
}
function contentHash(text){return crypto.createHash('sha256').update(String(text||'')).digest('hex');}
module.exports={splitContent,cleanSessionKnowledge,chatReview,sourceKind,contentHash};
