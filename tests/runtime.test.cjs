const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {configure, readiness} = require('../runtime-config.cjs');
const {acquireProfileLock} = require('../profile-lock.cjs');

test('daily defaults preserve answer, greeting and scheduled-message configuration', () => {
  const env = {ANSWER_QUESTIONS:'true', GREET_NEW_ATTENDEES:'false', WEBINAR_MESSAGES_PATH:'/custom/messages.yaml', SLACK_BOT_TOKEN:'local-test-placeholder'};
  configure('/tmp/standalone-bot', env);
  assert.equal(env.BOT_BROWSER_ENGINE,'cloak');
  assert.equal(env.ZOOM_BACKEND,'bridge');
  assert.equal(env.MANAGER_PORT,'8011');
  assert.equal(env.ANSWER_QUESTIONS,'true');
  assert.equal(env.GREET_NEW_ATTENDEES,'false');
  assert.equal(env.WEBINAR_MESSAGES_PATH,'/custom/messages.yaml');
  assert.equal(env.SLACK_BOT_TOKEN,'local-test-placeholder');
  const status = readiness('/tmp/standalone-bot', env);
  assert.equal(status.aiKeyConfigured,false);
  assert.equal(JSON.stringify(status).includes('placeholder'),false);
});

test('six profile slots coexist, duplicates fail, and Stop permits reuse', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'cloak-lock-test-'));
  t.after(() => fs.rm(dir,{recursive:true,force:true}));
  const releases=[];
  try {
    for (let i=0;i<6;i++) releases.push(await acquireProfileLock(path.join(dir,`${i}.lock`)));
    await assert.rejects(acquireProfileLock(path.join(dir,'0.lock')),/already in use/);
    await releases[0]();
    await releases[0](); // repeated close is safe
    const restarted = await acquireProfileLock(path.join(dir,'0.lock'));
    await restarted();
  } finally { await Promise.all(releases.map(release => release())); }
});
