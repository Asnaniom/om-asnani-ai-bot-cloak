(() => {
  function windowBounds(range,nowMs=Date.now()){
    const now=new Date(nowMs);
    if(range==='yesterday'){
      const today=new Date(now);today.setHours(0,0,0,0);
      const yesterday=new Date(today);yesterday.setDate(yesterday.getDate()-1);
      return {start:yesterday.getTime(),end:today.getTime(),endExclusive:true};
    }
    const days=range==='24h'?1:Number(String(range).replace('d',''))||7;
    return {start:nowMs-days*86400000,end:nowMs,endExclusive:false};
  }
  if(typeof document==='undefined'){if(typeof module!=='undefined')module.exports={windowBounds};return;}
  const table = document.getElementById('pastTable');
  const meta = document.getElementById('pastMeta');
  const coverage = document.getElementById('pastCoverage');
  const pager = document.getElementById('pastPagination');
  const windowField = document.getElementById('pastWindow');
  const botField = document.getElementById('pastBotFilter');
  const refreshButton = document.getElementById('pastRefresh');
  let response = {events:[],coverage:null,errors:[]};
  let page = 0;
  let attemptedRange=0,pendingRange=null,pollTimer=null;
  const pageSize = 50;
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const dateLabel = value => {
    const date = new Date(value);
    return value && !Number.isNaN(date.valueOf()) ? date.toLocaleString([], {day:'numeric',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit'}) : 'Date unavailable';
  };
  const statusLabel = {
    joined:'Bot joined', attempted:'Join attempted', failed:'Bot join failed',
    not_joined:'Did not join', unknown:'Bot status unknown'
  };
  const safeUrl = url => typeof url === 'string' && (/^https?:\/\//.test(url) || /^\/(?!\/)/.test(url));
  const reportButton = (url,label,kind) => safeUrl(url) ? '<a class="rep-link '+kind+'" href="'+esc(url)+'" target="_blank" rel="noopener noreferrer">'+label+'</a>' : '';
  function renderReports(event) {
    const links=event.report_links || {}, meta=event.report_meta;
    const csv=reportButton(links.attendees_csv,'⬇ CSV','csv');
    const report=reportButton(links.report,'↗ Report','zoom');
    const count=meta?.attendee_sessions==null?'':Number(meta.attendee_sessions).toLocaleString()+' join sessions';
    const label=count?'Attendees · <b>'+count+'</b>':'Attendees';
    const unavailable=csv||report?'':('<span class="rep-kind">'+(meta?.reason?'Unavailable — '+esc(meta.reason):'Report unavailable')+'</span>');
    return '<div class="reports-strip"><div class="rep-title">📄 Reports</div><div class="rep-row"><span class="rep-kind">'+label+'</span>'+csv+report+unavailable+'</div></div>';
  }
  const rangeDays = () => Number(windowField.value.replace('d','')) || (windowField.value === '24h' || windowField.value === 'yesterday' ? 1 : 7);
  function statChips(event) {
    const stats=event.stats,report=event.report_meta;
    const chips=[];
    const chip=(label,value)=>chips.push('<span class="stat-chip"><span class="chip-v">'+esc(value == null ? '—' : Number(value).toLocaleString())+'</span> '+esc(label)+'</span>');
    chip('attendees',event.participants_count);
    if(report?.attendee_sessions!=null)chip('join sessions',report.attendee_sessions);
    if(report?.registrants_total!=null)chip('registrants',report.registrants_total);
    if(stats){chip('chat msgs',stats.chat_messages);chip('answered',stats.answered_total);chip('skipped',stats.skipped);if(stats.forced!=null)chip('forced',stats.forced);if(stats.pending!=null)chip('pending',stats.pending);if(stats.avg_message_words!=null)chip('avg words',stats.avg_message_words);if(stats.negative_markers!=null)chip('negative markers',stats.negative_markers);if(Array.isArray(stats.repeat_questions))chip('repeat questions',stats.repeat_questions.length);}
    return chips.join('');
  }
  function filteredEvents() {
    const bounds=windowBounds(windowField.value);
    const bot = botField.value;
    return (response.events || []).filter(event => {
      const timestamp = new Date(event.start_time || event.end_time).getTime();
      if(!Number.isFinite(timestamp)||timestamp<bounds.start||(bounds.endExclusive?timestamp>=bounds.end:timestamp>bounds.end))return false;
      if (bot === 'joined' && event.bot_status !== 'joined') return false;
      if (bot === 'not_joined' && event.bot_status !== 'not_joined') return false;
      if (bot === 'review' && !['attempted','failed','unknown'].includes(event.bot_status)) return false;
      return true;
    }).sort((a,b) => new Date(b.start_time || b.end_time || 0) - new Date(a.start_time || a.end_time || 0));
  }
  function render() {
    const all = filteredEvents();
    const pages = Math.max(1, Math.ceil(all.length / pageSize));
    page = Math.min(page,pages-1);
    const rows = all.slice(page*pageSize,(page+1)*pageSize);
    document.getElementById('cntPast').textContent = (response.events || []).length;
    meta.textContent = all.length+' completed '+(all.length===1?'session':'sessions')+' shown';
    const errors = Array.isArray(response.errors) ? response.errors : [];
    const sourceText = typeof response.coverage === 'string' ? response.coverage : response.coverage?.message || response.coverage?.label ||
      (response.coverage?.complete ? 'Zoom account history checked for the last '+response.coverage.window_days+' days.' :
       'Zoom history is partial; showing available completed sessions.');
    const limits = Array.isArray(response.coverage?.limits) ? response.coverage.limits.filter(Boolean) : [];
    coverage.textContent = (response.fetching ? 'Fetching Zoom history… ' : '')+
      (sourceText || (response.fetched_at ? 'Zoom history checked '+dateLabel(response.fetched_at)+'.' : 'Zoom history has not been fully checked.'))+
      (rangeDays()>Number(response.coverage?.window_days||0)?' This range may be incomplete until Zoom refresh finishes.':'')+
      (limits.length ? ' '+limits.join(' ') : '')+
      (errors.length ? ' Some Zoom history may be missing: '+errors.map(e => typeof e === 'string' ? e : e.message || e.error || 'fetch failed').join('; ') : '');
    table.innerHTML = rows.length ? rows.map(event => {
      const status = statusLabel[event.bot_status] || statusLabel.unknown;
      const host=event.host_name||event.host_email||'';
      const durationMs=Date.parse(event.end_time)-Date.parse(event.start_time);
      const duration=Number.isFinite(durationMs)&&durationMs>=0?' · '+Math.floor(durationMs/3600000)+'h '+Math.floor((durationMs%3600000)/60000)+'m':'';
      return '<article class="past-card meeting ended">'+
        '<div class="past-card-head"><div class="past-topic"><span class="past-type">'+(event.type==='webinar'?'🎙 Webinar':'📞 Meeting')+'</span>'+esc(event.topic || 'Untitled session')+'</div>'+
        '<span class="past-status '+esc(event.bot_status || 'unknown')+'">'+esc(status)+'</span></div>'+
        '<div class="past-subtitle">'+esc(dateLabel(event.start_time || event.end_time))+duration+(host?' · '+esc(host):'')+'</div>'+
        '<div class="stats-strip">'+statChips(event)+'</div>'+
        renderReports(event)+'</article>';
    }).join('') : '<div class="past-empty">No completed sessions match these filters'+(errors.length ? '; Zoom history is incomplete.' : '.')+'</div>';
    pager.replaceChildren();
    if (pages > 1) {
      const previous = document.createElement('button'); previous.type='button'; previous.textContent='Previous'; previous.disabled=page===0; previous.onclick=()=>{page--;render();};
      const count = document.createElement('span'); count.textContent='Page '+(page+1)+' of '+pages;
      const next = document.createElement('button'); next.type='button'; next.textContent='Next'; next.disabled=page>=pages-1; next.onclick=()=>{page++;render();};
      pager.append(previous,count,next);
    }
  }
  async function load() {
    try {
      const result = await fetch('/api/past-events',{cache:'no-store'});
      const data = await result.json();
      if (!result.ok) throw Error(data.error || 'History unavailable');
      response = data;
      render();
      if(response.fetching){if(!pollTimer)pollTimer=setInterval(load,2000);}
      else {
        if(pollTimer){clearInterval(pollTimer);pollTimer=null;}
        if(pendingRange){const pending=pendingRange;pendingRange=null;if(pending.force||pending.days>Number(response.coverage?.window_days||0))refreshRange(pending.force,pending.days);}
      }
    } catch (error) {
      coverage.textContent='Completed-session history unavailable: '+error.message;
      table.innerHTML='<div class="past-empty">Could not load completed sessions.</div>';
    }
  }
  async function refreshRange(force=false,days=Math.max(7,rangeDays())){
    if(response.fetching){pendingRange={days,force};if(!pollTimer)pollTimer=setInterval(load,2000);return;}
    if(!force&&days<=attemptedRange)return;
    attemptedRange=Math.max(attemptedRange,days);
    refreshButton.disabled=true;
    try {
      const result=await fetch('/api/past-events/refresh',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({days,force})});
      const data=await result.json();
      if(!result.ok)throw Error(data.error || 'Zoom refresh unavailable');
      coverage.textContent=data.started?'Refreshing Zoom history…':'Showing recently checked Zoom history.';
      await load();
    }catch(error){coverage.textContent='Could not refresh Zoom history: '+error.message;}
    finally{refreshButton.disabled=false;}
  }
  windowField.onchange=()=>{page=0;render();const days=Math.max(7,rangeDays());if(days>Number(response.coverage?.window_days||0))refreshRange(false,days);};
  botField.onchange=()=>{page=0;render();};
  refreshButton.onclick=()=>refreshRange(true);
  document.getElementById('tabPast').addEventListener('click',load);
  load().then(()=>{const days=Math.max(7,rangeDays());if(days>Number(response.coverage?.window_days||0))refreshRange(false,days);});
  setInterval(()=>{if(!document.getElementById('panelPast').hidden)load();},30000);
})();
