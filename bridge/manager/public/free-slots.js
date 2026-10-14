(() => {
  const ZONE = 'Asia/Kolkata';
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  function requestRange(now = new Date()) {
    return { from: now.toISOString(), to: new Date(now.getTime() + 7 * 86400000).toISOString() };
  }
  function capacityLabel(account) {
    const capacity = account?.capacity || {};
    const meeting = capacity.meeting == null ? 'Unknown' : Number(capacity.meeting).toLocaleString();
    const webinar = capacity.webinar == null ? 'Unknown' : Number(capacity.webinar).toLocaleString();
    return 'Meeting ' + meeting + ' · Webinar ' + webinar;
  }
  function eligibleAccount(account, mode='webinar') {
    const licensed=Number(account?.account_type?.code)===2 || account?.account_type?.label==='Licensed';
    if(!licensed) return false;
    return mode==='webinar' ? Number(account?.capacity?.webinar)>0 : mode==='meeting';
  }
  function relevantCapacityLabel(account, mode='webinar') {
    const value=account?.capacity?.[mode];
    return (mode==='webinar'?'Webinar ':'Meeting ')+(value==null?'Unknown':Number(value).toLocaleString());
  }
  function slotParts(slot) {
    const start = new Date(slot?.start), end = new Date(slot?.end);
    if (!Number.isFinite(start.valueOf()) || !Number.isFinite(end.valueOf())) return null;
    const date = new Intl.DateTimeFormat('en-IN',{timeZone:ZONE,weekday:'short',day:'numeric',month:'short'}).format(start);
    const time = new Intl.DateTimeFormat('en-IN',{timeZone:ZONE,hour:'numeric',minute:'2-digit'});
    return { date, time: time.format(start) + '–' + time.format(end), duration: slot.duration_minutes == null ? '' : slot.duration_minutes + ' min', startMs:start.valueOf() };
  }
  function flattenSlots(accounts, mode='webinar') {
    const rows=[];
    for (const account of Array.isArray(accounts) ? accounts : []) {
      if (!eligibleAccount(account,mode) || account?.coverage?.complete !== true || !Array.isArray(account.free)) continue;
      for (const slot of account.free) {
        const parts=slotParts(slot); if(!parts) continue;
        rows.push({...parts,email:account.email||'Email unavailable',type:account?.account_type?.label||account?.account_type?.code||'Unknown',limit:relevantCapacityLabel(account,mode)});
      }
    }
    return rows.sort((a,b)=>a.startMs-b.startMs||a.email.localeCompare(b.email));
  }
  if (typeof document === 'undefined') { if (typeof module !== 'undefined') module.exports={requestRange,capacityLabel,eligibleAccount,relevantCapacityLabel,slotParts,flattenSlots}; return; }
  const list = document.getElementById('availabilityList');
  const meta = document.getElementById('availabilityMeta');
  const coverage = document.getElementById('availabilityCoverage');
  const hours = document.getElementById('availabilityHours');
  const refresh = document.getElementById('availabilityRefresh');
  const mode=document.createElement('select');
  mode.id='availabilityType';mode.setAttribute('aria-label','Slot type');mode.innerHTML='<option value="webinar" selected>Webinar</option><option value="meeting">Meeting</option>';
  refresh.before(mode);
  let latestData=null;
  function reasons(value) { return Array.isArray(value) ? value.filter(Boolean).join(' · ') : ''; }
  function render(data) {
    const accounts = Array.isArray(data?.accounts) ? data.accounts : [];
    const selectedMode=mode.value;
    const eligible=accounts.filter(account=>eligibleAccount(account,selectedMode));
    const rows=flattenSlots(accounts,selectedMode);
    const incomplete=eligible.filter(account=>account?.coverage?.complete!==true);
    meta.className='upcoming-meta';
    meta.textContent=rows.length+' free '+selectedMode+' '+(rows.length===1?'slot':'slots')+' · '+eligible.length+' licensed '+(eligible.length===1?'account':'accounts')+' · next 7 days · IST · minimum 1 hour';
    const incompleteText=incomplete.length ? ' Availability unknown for '+incomplete.map(account=>account.email||'an unnamed account').join(', ')+'.' : '';
    coverage.textContent=data?.coverage?.complete===true&&!incomplete.length ? 'All configured account calendars were checked.' : 'Coverage incomplete. '+(reasons(data?.coverage?.reasons)||'Unavailable account ranges are excluded.')+incompleteText;
    const scheduleUrl=selectedMode==='webinar'?'https://zoom.us/webinar/schedule':'https://zoom.us/meeting/schedule';
    const scheduleLabel=selectedMode==='webinar'?'Webinar':'Meeting';
    list.innerHTML=rows.length ? '<div class="availability-table"><div class="availability-row availability-header"><span>Date</span><span>Time</span><span>Account email</span><span>Account type</span><span>Limit</span><span></span></div>'+rows.map(row=>'<div class="availability-row"><span class="availability-date" data-label="Date">'+esc(row.date)+'</span><span class="availability-time" data-label="Time">'+esc(row.time)+'<small>'+esc(row.duration)+'</small></span><span class="availability-email" data-label="Account email">'+esc(row.email)+'</span><span class="availability-type" data-label="Account type">'+esc(row.type)+'</span><span class="availability-limit" data-label="Limit">'+esc(row.limit)+'</span><details class="availability-schedule"><summary>Schedule now</summary><div class="availability-schedule-menu"><div><b>'+esc(row.email)+'</b><br>'+esc(row.date)+' · '+esc(row.time)+'</div><a href="'+scheduleUrl+'" target="_blank" rel="noopener noreferrer">'+scheduleLabel+' ↗</a><small>Zoom opens the signed-in account and does not prefill this slot. Choose Schedule For if available, or sign in as this account.</small></div></details></div>').join('')+'</div>' : '<div class="upcoming-empty">No free '+esc(selectedMode)+' slot of at least 1 hour is available for a confirmed licensed account in this window.</div>';
  }
  async function load() {
    refresh.disabled=true; meta.className='upcoming-meta refreshing'; meta.textContent='Loading Zoom account availability…'; coverage.textContent='';
    const [dayStart,dayEnd]=hours.value.split('|'); const range=requestRange();
    const query=new URLSearchParams({from:range.from,to:range.to,timezone:ZONE,day_start:dayStart,day_end:dayEnd,min_slot_minutes:'60'});
    try { const response=await fetch('/api/account-availability?'+query,{cache:'no-store'}); const data=await response.json().catch(()=>({})); if(!response.ok) throw new Error(data.error||'Availability request failed'); latestData=data;render(data); }
    catch(error){ meta.className='upcoming-meta errored';meta.textContent='Could not load free slots';coverage.textContent=error.message;list.innerHTML='<div class="upcoming-empty">Availability is currently unavailable.</div>'; }
    finally { refresh.disabled=false; }
  }
  refresh.addEventListener('click',load); hours.addEventListener('change',load);mode.addEventListener('change',()=>latestData&&render(latestData)); document.getElementById('tabAvailability').addEventListener('click',load); load();
})();
