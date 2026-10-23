const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const root = path.resolve(__dirname, '..');
const file = path.join(root, 'bridge', 'data', 'dashboard-agent-preflight.json');
const instanceId = crypto.randomUUID();
function readEvidence(source=file,pid=process.pid,instance=instanceId) {
  try { const data=JSON.parse(fs.readFileSync(source, 'utf8')); return data.pid===pid&&data.instance_id===instance&&data.engine==='cloak'&&data.blank_browser_only===true?data:null; }
  catch { return null; }
}
const current = () => readEvidence();
async function run() {
  const profileId = `dashboard-preflight-${process.pid}`;
  let session;
  let timedOut=false;
  let timeout;
  const cleanProfile=()=>{
    const profiles=process.env.BROWSER_PROFILE_DIR||path.join(root,'profiles');
    fs.rmSync(path.join(profiles,'cloak',profileId),{recursive:true,force:true});
    fs.rmSync(path.join(profiles,'cloak',`${profileId}.lock`),{force:true});
  };
  const result = {at:new Date().toISOString(),pid:process.pid,instance_id:instanceId,engine:'cloak',blank_browser_only:true,ok:false};
  try {
    const {openSession}=await import('../browser-session.mjs');
    // The browser's own launch timeout is 15s; this outer bound keeps HTTP
    // available even if the wrapper stalls. A late success is closed below.
    const pending=openSession({engine:'cloak',profileId,headless:false});
    pending.then(async late=>{if(timedOut){try{await late.close();}finally{cleanProfile();}}},()=>{if(timedOut)cleanProfile();}).catch(()=>{});
    session=await Promise.race([pending,new Promise((_,reject)=>{timeout=setTimeout(()=>{timedOut=true;reject(new Error('Blank Cloak launch timed out after 15 seconds'));},15000);})]);
    result.ok=true;
  } catch (error) { result.error=String(error.message||error).split('\n')[0].slice(0,300); }
  finally {
    clearTimeout(timeout);
    try { await session?.close(); } catch (error) { result.ok=false;result.error='Browser close failed: '+String(error.message||error).split('\n')[0].slice(0,200); }
    if(!timedOut)cleanProfile();
    fs.mkdirSync(path.dirname(file),{recursive:true});
    const tmp=file+`.${process.pid}.tmp`;
    fs.writeFileSync(tmp,JSON.stringify(result,null,2),{mode:0o600});
    fs.renameSync(tmp,file);
  }
  return result;
}
module.exports={current,readEvidence,run};
