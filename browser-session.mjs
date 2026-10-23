import path from 'node:path';
import fs from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
process.env.CLOAKBROWSER_CACHE_DIR ||= path.join(root, 'browser-cache');
process.env.CLOAKBROWSER_AUTO_UPDATE = 'false';

// Dedicated bot browser factory. Never uses the user's personal Chrome profile.
export async function openSession({engine = 'cloak', profileId, headless = true}) {
  if (!/^[a-z0-9_-]{1,64}$/.test(profileId || '')) throw new Error('Invalid profile ID');
  if (!['cloak', 'stock'].includes(engine)) throw new Error('Unknown engine');
  const profile = path.join(process.env.BROWSER_PROFILE_DIR || path.join(root, 'profiles'), engine, profileId);
  await fs.mkdir(profile, {recursive: true, mode: 0o700});
  // Keep a profile exclusive to a single worker. Never silently substitute a
  // fresh profile and lose the account identity during concurrent execution.
  const lockPath = `${profile}.lock`;
  const {acquireProfileLock} = await import('./profile-lock.cjs');
  const unlock = await acquireProfileLock(lockPath);
  let context;
  try {
    if (engine === 'cloak') {
      const {launchPersistentContext} = await import('cloakbrowser');
      context = await launchPersistentContext({
        userDataDir: profile, headless, humanize: false,
        timeout: 15000,
        args: [`--fingerprint=${createHash('sha256').update(profileId).digest().readUInt32BE(0)}`],
        contextOptions: {permissions: []},
      });
    } else {
      const {chromium} = await import('playwright-core');
      context = await chromium.launchPersistentContext(profile, {
        ...(process.env.BOT_CHROME_EXECUTABLE ? {executablePath:process.env.BOT_CHROME_EXECUTABLE} : {channel:'chrome'}),
        headless, permissions: [],
      });
    }
    let closed = false;
    context.on('close', () => { unlock().catch(error => console.error('[profile] unlock:', error.message)); });
    return {context, profile, async close() {
      if (closed) return;
      closed = true;
      try { await context.close(); } finally { await unlock(); }
    }};
  } catch (error) { await unlock(); throw error; }
}
