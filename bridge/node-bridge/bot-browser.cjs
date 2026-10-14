const fs = require('node:fs/promises');
const path = require('node:path');

function classify(snapshot) {
  // In-meeting structure takes precedence over words appearing in live chat.
  if (snapshot.meetingApp && snapshot.leaveButton && snapshot.toolbar) return 'joined';
  if (/automated bots (?:aren.t|are not) allowed|we detected you may be a bot/i.test(snapshot.text)) return 'blocked';
  if (/meeting has ended|webinar has ended|meeting is no longer available/i.test(snapshot.text)) return 'ended';
  if (/waiting for (?:the )?host|host will let you in|please wait.*host/i.test(snapshot.text)) return 'waiting';
  return 'joining';
}

async function snapshot(page) {
  return page.evaluate(() => {
    const visible = el => Boolean(el && el.getBoundingClientRect().width && el.getBoundingClientRect().height);
    const buttons = [...document.querySelectorAll('button')].filter(visible);
    return {
      meetingApp: visible(document.querySelector('#meeting-app, .meeting-app')),
      toolbar: visible(document.querySelector('.footer, .foot-bar, #wc-footer, [class*="footer"]')),
      leaveButton: buttons.some(b => /^(leave|leave webinar|leave meeting)$/i.test((b.innerText || b.getAttribute('aria-label') || '').trim())),
      text: (document.body?.innerText || '').slice(0, 12000),
    };
  });
}

async function launch(meetingId) {
  const engine = process.env.BOT_BROWSER_ENGINE || 'cloak';
  const {openSession} = await import('../../browser-session.mjs');
  const session = await openSession({engine, profileId: `webinar-${meetingId}`, headless: process.env.BOT_HEADLESS === 'true'});
  try {
    // Test profiles have no personal media access. Decline media permissions
    // for the new browser context before Zoom loads, without changing Chrome's
    // existing user profile or its site settings.
    await session.context.grantPermissions([], {origin: 'https://app.zoom.us'});
    const pg = session.context.pages()[0] || await session.context.newPage();
    console.log(`[browser] own-process engine=${engine}; independent profile=webinar-${meetingId}`);
    return {context: session.context, page: pg, browser: {close: () => session.close()}};
  } catch (e) { await session.close(); throw e; }
}

async function join(page, displayName, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  let clicked = false;
  while (Date.now() < deadline) {
    const state = classify(await snapshot(page));
    if (state === 'joined') return;
    if (state === 'blocked') throw new Error('ZOOM_AUTOMATION_BLOCKED: Zoom rejected this bot browser.');
    if (state === 'ended') throw new Error('ZOOM_SESSION_ENDED: webinar is no longer running.');
    if (!clicked && state !== 'waiting') {
      const name = page.locator('input[placeholder*="name" i], #inputname').first();
      if (await name.isVisible().catch(() => false)) await name.fill(displayName);
      const noMic = page.getByRole('button', {name: 'Continue without microphone', exact: true});
      if (await noMic.isVisible().catch(() => false)) await noMic.click({timeout: 1500}).catch(() => {});
      const noCamera = page.getByRole('button', {name: 'Continue without camera', exact: true});
      if (await noCamera.isVisible().catch(() => false)) await noCamera.click({timeout: 1500}).catch(() => {});
      const button = page.getByRole('button', {name: 'Join', exact: true});
      if (await button.isVisible().catch(() => false) && await button.isEnabled().catch(() => false)) {
        await button.click({timeout: 3000}); clicked = true;
      }
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw new Error('ZOOM_ADMISSION_TIMEOUT: no in-meeting controls appeared within the admission timeout.');
}

async function saveEvidence(page, meetingId, outcome) {
  const dir = path.join(process.env.BRIDGE_DATA_DIR, 'meetings', String(meetingId));
  await fs.mkdir(dir, {recursive: true});
  const s = await snapshot(page).catch(() => ({}));
  // Keep status evidence free of tokens, account cookies and chat content.
  await fs.writeFile(path.join(dir, 'admission.json'), JSON.stringify({
    at: new Date().toISOString(), meetingId, engine: process.env.BOT_BROWSER_ENGINE,
    outcome, meetingApp: s.meetingApp, toolbar: s.toolbar, leaveButton: s.leaveButton,
    classification: s.text === undefined ? 'unavailable' : classify(s),
    driver: 'bot-owned browser process', codexOperatedMeetingUI: false,
  }, null, 2));
}
module.exports = {launch, join, classify, saveEvidence};
