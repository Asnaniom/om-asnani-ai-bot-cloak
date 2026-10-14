const test=require('node:test');const assert=require('node:assert/strict');
const {buildAvailability}=require('../bridge/manager/account-availability');
const host={email:'host@example.com',host_name:'Host',account_type:2,meeting_capacity:300,webinar_capacity:500,schedule_coverage:{complete:true,reasons:[]}};
function state(events=[],extra={}){return {fetched_at:1,next_fetch_at:2,hosts:[host],events,errors:[],...extra};}
test('merges meeting and webinar overlaps and returns IST working-hour gaps',()=>{const r=buildAvailability(state([
 {id:'m',type:'meeting',host_email:host.email,start_time:'2026-10-10T05:00:00.000Z',duration_min:90},
 {id:'w',type:'webinar',host_email:host.email,start_time:'2026-10-10T06:00:00.000Z',duration_min:60}
]),{from:'2026-10-10T03:30:00Z',to:'2026-10-10T15:30:00Z'},Date.parse('2026-10-10T03:30:00Z'));
 assert.equal(r.accounts[0].busy.length,1);assert.deepEqual(r.accounts[0].free.map(x=>x.duration_minutes),[90,510]);assert.deepEqual(r.accounts[0].capacity,{meeting:300,webinar:500});assert.equal(r.accounts[0].account_type.label,'Licensed');
});
test('clips past today and supports a 24-hour day ending at midnight',()=>{const now=Date.parse('2026-10-10T12:00:00Z');const r=buildAvailability(state(),{from:new Date(now).toISOString(),to:'2026-10-10T18:30:00Z',day_start:'00:00',day_end:'24:00'},now);assert.equal(r.accounts[0].free[0].start,new Date(now).toISOString());assert.equal(r.accounts[0].free[0].end,'2026-10-10T18:30:00.000Z');});
test('does not claim free time when an account schedule is incomplete',()=>{const s=state();s.hosts=[{...host,schedule_coverage:{complete:false,reasons:['recurring webinar could not be expanded']}}];const r=buildAvailability(s,{from:'2026-10-10T03:30:00Z',to:'2026-10-10T15:30:00Z'});assert.equal(r.accounts[0].coverage.complete,false);assert.deepEqual(r.accounts[0].free,[]);});
test('keeps adjacent minimum slots and rejects cross-midnight hours',()=>{const r=buildAvailability(state([{id:'m',type:'meeting',host_email:host.email,start_time:'2026-10-10T04:30:00Z',duration_min:60}]),{from:'2026-10-10T03:30:00Z',to:'2026-10-10T06:30:00Z',min_slot_minutes:60});assert.deepEqual(r.accounts[0].free.map(x=>x.duration_minutes),[60,60]);assert.throws(()=>buildAvailability(state(),{day_start:'21:00',day_end:'09:00'}),/after/);});
test('keeps separate occurrences of the same recurring series in the busy calendar',()=>{const r=buildAvailability(state([
 {id:'series',occurrence_id:'one',type:'webinar',host_email:host.email,start_time:'2026-10-10T04:30:00Z',duration_min:60},
 {id:'series',occurrence_id:'two',type:'webinar',host_email:host.email,start_time:'2026-10-10T07:30:00Z',duration_min:60}
]),{from:'2026-10-10T03:30:00Z',to:'2026-10-10T09:30:00Z'});assert.equal(r.accounts[0].busy.length,2);assert.deepEqual(r.accounts[0].free.map(x=>x.duration_minutes),[60,120,60]);});
test('defaults to the full 24-hour local day',()=>{const r=buildAvailability(state(),{from:'2026-10-09T18:30:00Z',to:'2026-10-10T18:30:00Z'});assert.equal(r.range.day_start,'00:00');assert.equal(r.range.day_end,'24:00');assert.equal(r.accounts[0].free.length,1);assert.equal(r.accounts[0].free[0].duration_minutes,1440);});
