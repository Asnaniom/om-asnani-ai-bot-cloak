const fs = require('node:fs/promises');
async function acquireProfileLock(lockPath) {
  let handle;
  for (let attempt = 0; attempt < 2; attempt++) {
    try { handle = await fs.open(lockPath, 'wx', 0o600); break; }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const contents = await fs.readFile(lockPath, 'utf8');
      const pid = Number(contents.trim());
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Profile lock is incomplete; inspect it before retrying.');
      try { process.kill(pid, 0); }
      catch (probe) {
        if (probe.code === 'ESRCH' && await fs.readFile(lockPath, 'utf8') === contents) {
          await fs.unlink(lockPath); continue;
        }
      }
      throw new Error('This webinar browser profile is already in use. Stop its worker before joining again.');
    }
  }
  if (!handle) throw new Error('Could not acquire browser profile lock.');
  try { await handle.writeFile(String(process.pid)); }
  catch (error) { await handle.close(); await fs.unlink(lockPath); throw error; }
  let released;
  return () => released ||= (async () => {
    await handle.close();
    await fs.unlink(lockPath).catch(error => { if (error.code !== 'ENOENT') throw error; });
  })();
}
module.exports = {acquireProfileLock};
