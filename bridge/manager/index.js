/**
 * Always-on manager service.
 *
 * - Serves the directory at http://127.0.0.1:8000/ (always reachable)
 * - Reads bridge/data/meetings/<id>/{state.json, events.jsonl} so meetings
 *   show up even when their bridge is offline ("ended" cards)
 * - Spawns bridge + Python child processes when the user pastes a Zoom URL
 *   into the directory's "+ Add meeting" form
 *
 * Listens on MANAGER_PORT (default 8000).
 *
 * Storage layout shared with bridges:
 *   bridge/data/meetings/<meeting_id>/
 *     state.json   - latest snapshot (status: 'live'|'ended', ...)
 *     events.jsonl - append-only chat + status events
 */

// Load .env from repo root so we get ZOOM_WEBHOOK_SECRET_TOKEN etc.
require('dotenv').config({ path: require('path').resolve(__dirname, '../../.env') });

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const { spawn } = require('child_process');
const express = require('express');
const { URL: NodeURL } = require('url');
const { verifyWebhookSignature, buildUrlValidationResponse } = require('../node-bridge/rtms');
const { SlackLifecycleReporter, buildMeetingReport, readEvents } = require('./reporting');
const { createZoomReports } = require('./zoom-reports');
const { createPastEvents } = require('./past-events');
const { buildAvailability } = require('./account-availability');
const {current: currentBrowserPreflight} = require('../../scripts/browser-preflight.cjs');

const REPO_ROOT = path.resolve(__dirname, '../..');
const {configure, readiness} = require('../../runtime-config.cjs');
const {ENGINES, readEngine, saveEngine} = require('../../bridge-settings.cjs');
configure(REPO_ROOT);
const DATA_DIR = process.env.BRIDGE_DATA_DIR || path.resolve(__dirname, '../data');
const MEETINGS_DIR = path.join(DATA_DIR, 'meetings');
const LOGS_DIR = path.join(DATA_DIR, 'logs');
const BRIDGE_INDEX = path.resolve(__dirname, '../node-bridge/index.js');
const PYTHON_BIN = fs.existsSync(path.join(REPO_ROOT, '.venv/bin/python'))
  ? path.join(REPO_ROOT, '.venv/bin/python')
  : (process.env.PYTHON || 'python3');

fs.mkdirSync(MEETINGS_DIR, { recursive: true });
fs.mkdirSync(LOGS_DIR, { recursive: true });

const PORT = parseInt(process.env.MANAGER_PORT || '8000');
const HOST = process.env.MANAGER_HOST || '127.0.0.1';
const PORT_RANGE_START = parseInt(process.env.BRIDGE_PORT_RANGE_START || '8765');
const PORT_RANGE_END = parseInt(process.env.BRIDGE_PORT_RANGE_END || '8800');

// In-memory registry of spawned children — {meeting_id → {bridgePid, pythonPid, port}}
const children = new Map();
const portsInUse = new Set();

function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function releaseStoppedPair(meetingId, ent) {
  if (ent.bridgeAlive || ent.pythonAlive) return;
  if (children.get(meetingId) === ent) children.delete(meetingId);
  portsInUse.delete(ent.port);
}

const app = express();
const authRequired = process.env.REQUIRE_DASHBOARD_AUTH === 'true' || Boolean(process.env.RENDER);
const authUser = process.env.DASHBOARD_AUTH_USER || '';
const authPassword = process.env.DASHBOARD_AUTH_PASSWORD || '';
if (authRequired && (!authUser || authPassword.length < 16)) {
  throw new Error('DASHBOARD_AUTH_USER and DASHBOARD_AUTH_PASSWORD (16+ characters) are required');
}
if (process.env.RENDER) {
  let publicOrigin;
  try { publicOrigin = new NodeURL(process.env.PUBLIC_ORIGIN); } catch {}
  if (!publicOrigin || publicOrigin.protocol !== 'https:' || publicOrigin.origin !== process.env.PUBLIC_ORIGIN) {
    throw new Error('PUBLIC_ORIGIN must be the exact HTTPS Render service origin');
  }
}
function sameSecret(actual, expected) {
  const a = Buffer.from(String(actual));
  const b = Buffer.from(String(expected));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
app.use((req, res, next) => {
  if (!authRequired || req.path === '/healthz' || req.path === '/zoom-webhook') return next();
  const [scheme, encoded] = String(req.get('authorization') || '').split(' ');
  let user = '', password = '';
  if (scheme === 'Basic' && encoded) {
    const decoded = Buffer.from(encoded, 'base64').toString('utf8');
    const separator = decoded.indexOf(':');
    if (separator >= 0) [user, password] = [decoded.slice(0, separator), decoded.slice(separator + 1)];
  }
  if (sameSecret(user, authUser) && sameSecret(password, authPassword)) return next();
  res.setHeader('WWW-Authenticate', 'Basic realm="Cloak dashboard", charset="UTF-8"');
  res.status(401).send('Authentication required');
});
app.get('/healthz', (_req, res) => {
  try { fs.accessSync(DATA_DIR, fs.constants.R_OK | fs.constants.W_OK); res.json({ok:true}); }
  catch { res.status(503).json({ok:false, error:'persistent state unavailable'}); }
});
app.use(express.json({ limit: '8mb', verify: (req, _res, buf) => { req.rawBody = Buffer.from(buf); } }));

function isLocalhostOrigin(origin) {
  if (!origin) return false;
  try {
    const u = new NodeURL(origin);
    return ['127.0.0.1', 'localhost', '::1'].includes(u.hostname);
  } catch {
    return false;
  }
}

function isSameManagerOrigin(origin, req) {
  if (!origin) return true; // non-browser clients: Python, curl, tests
  try {
    const u = new NodeURL(origin);
    const configured = process.env.PUBLIC_ORIGIN ? new NodeURL(process.env.PUBLIC_ORIGIN) : null;
    if (configured) return u.origin === configured.origin;
    return ['127.0.0.1', 'localhost', '::1'].includes(u.hostname) && Number(u.port || 80) === PORT;
  } catch {
    return false;
  }
}

app.use((req, res, next) => {
  const origin = req.get('Origin');
  if (origin && isLocalhostOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') {
    return isSameManagerOrigin(origin, req) ? res.sendStatus(204) : res.sendStatus(403);
  }
  if (req.method !== 'GET' && req.method !== 'HEAD' && !isSameManagerOrigin(origin, req)) {
    return res.status(403).json({ error: 'cross-origin state change blocked' });
  }
  next();
});

const HOP_BY_HOP_HEADERS = new Set(['connection','keep-alive','proxy-authenticate','proxy-authorization','te','trailer','transfer-encoding','upgrade']);
function bridgeDashboardBootstrap(prefix) {
  const value = JSON.stringify(prefix);
  return `<script>(function(){const p=${value};const f=window.fetch.bind(window);window.fetch=function(input,init){if(typeof input==='string'&&input.startsWith('/')&&!input.startsWith(p+'/'))input=p+input;return f(input,init)};const E=window.EventSource;window.EventSource=function(url,config){if(typeof url==='string'&&url.startsWith('/')&&!url.startsWith(p+'/'))url=p+url;return new E(url,config)};window.EventSource.prototype=E.prototype})();</script>`;
}
app.use('/bot/:meetingId', (req, res) => {
  const meetingId = String(req.params.meetingId || '');
  const child = children.get(meetingId);
  if (!child?.bridgeAlive) return res.status(404).json({error:'active bot not found'});
  const pathname = new NodeURL(req.url || '/', 'http://bridge.local').pathname;
  const allowed = (req.method === 'GET' && ['/dashboard','/events','/history','/info'].includes(pathname)) ||
    (req.method === 'POST' && pathname === '/force-answer');
  if (!allowed) return res.status(404).json({error:'bot route unavailable'});
  const headers = {};
  for (const [name, value] of Object.entries(req.headers)) {
    const lower = name.toLowerCase();
    if (!HOP_BY_HOP_HEADERS.has(lower) && !['authorization','cookie','host','origin'].includes(lower) && !lower.startsWith('x-forwarded-')) headers[name] = value;
  }
  const upstream = http.request({hostname:'127.0.0.1',port:child.port,path:req.url || '/',method:req.method,headers}, upstreamResponse => {
    const responseHeaders = {...upstreamResponse.headers};
    for (const name of Object.keys(responseHeaders)) if (HOP_BY_HOP_HEADERS.has(name.toLowerCase())) delete responseHeaders[name];
    if ((req.url || '').split('?')[0] === '/dashboard' && /text\/html/.test(String(upstreamResponse.headers['content-type'] || ''))) {
      const chunks = [];
      upstreamResponse.on('data', chunk => chunks.push(chunk));
      upstreamResponse.on('end', () => {
        const prefix = '/bot/' + encodeURIComponent(meetingId);
        const html = Buffer.concat(chunks).toString('utf8').replace('<head>', '<head>' + bridgeDashboardBootstrap(prefix));
        delete responseHeaders['content-length'];
        res.status(upstreamResponse.statusCode || 502).set(responseHeaders).send(html);
      });
      return;
    }
    res.status(upstreamResponse.statusCode || 502).set(responseHeaders);
    upstreamResponse.pipe(res);
  });
  upstream.on('error', () => { if (!res.headersSent) res.status(502).json({error:'bot bridge unavailable'}); else res.end(); });
  if (req.rawBody?.length) upstream.end(req.rawBody); else upstream.end();
});

const {registerProfiles} = require('./profiles');
const profileStore = registerProfiles(app,{dataDir:DATA_DIR,getToken:getS2SAccessToken,getLiveEvent:findLiveEvent});
app.use('/profile-assets', express.static(path.join(__dirname,'public')));

// ---- Discovery helpers --------------------------------------------------

function readJsonSafe(fp) {
  try { return JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { return null; }
}

// ---- Stats computation --------------------------------------------------
// Computed on-read from events.jsonl. Files cap at ~few-thousand lines for
// long meetings; a full scan is sub-millisecond. We cache by file mtime
// so the directory's 3s poll doesn't re-scan a meeting that hasn't grown.
const _statsCache = new Map(); // meeting_id -> { mtime, stats }
const NEGATIVE_WORDS = [
  'boring', 'confusing', 'confused', 'stop', 'leave', 'leaving', 'bored',
  'not clear', 'cant see', "can't see", 'unclear', 'lost', 'too fast',
  'too slow', 'waste', 'useless', 'bad audio', 'no audio', 'no sound',
];
const NEG_RE = new RegExp('\\\\b(' + NEGATIVE_WORDS.map(w => w.replace(/'/g, "['']")).join('|') + ')\\\\b', 'i');

function normalizeQuestion(t) {
  return String(t || '').toLowerCase()
    .replace(/[?!.\s]+$/, '')
    .replace(/^(sir|maam|ma'am|hi|hello|hey|please)[,:\s]+/, '')
    .replace(/[^\w\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function computeStats(meetingId) {
  const fp = path.join(MEETINGS_DIR, String(meetingId), 'events.jsonl');
  if (!fs.existsSync(fp)) return null;
  let mtime;
  try { mtime = fs.statSync(fp).mtimeMs; } catch { return null; }
  const cached = _statsCache.get(String(meetingId));
  if (cached && cached.mtime === mtime) return cached.stats;

  let chatMessages = 0;
  let totalWords = 0;
  let negativeMarkers = 0;
  let answered = 0;
  let cached_ = 0;
  let forced = 0;
  let skipped = 0;
  let failed = 0;
  // questionCounts: normalized text -> { count, original, sender }
  const questionCounts = new Map();
  // chatRowsByKey: track which chat messages have received a status
  // (key = sender|text). For pending count.
  const chatRowKeys = new Set();
  const statusedKeys = new Set();

  let raw;
  try { raw = fs.readFileSync(fp, 'utf8'); } catch { return null; }
  for (const line of raw.split('\n')) {
    if (!line) continue;
    let evt;
    try { evt = JSON.parse(line); } catch { continue; }
    if (evt.type === 'chat_message') {
      chatMessages++;
      const text = String(evt.text || '');
      const words = text.trim().split(/\s+/).filter(Boolean);
      totalWords += words.length;
      if (NEG_RE.test(text)) negativeMarkers++;
      const norm = normalizeQuestion(text);
      if (norm.length >= 6) {
        const cur = questionCounts.get(norm) || { count: 0, original: text, sender: evt.sender_name };
        cur.count++;
        questionCounts.set(norm, cur);
      }
      chatRowKeys.add(evt.message_id || ((evt.sender_name || '') + '|' + (evt.text || '')));
    } else if (evt.type === 'chat_status') {
      const k = evt.message_id || ((evt.sender_name || '') + '|' + (evt.text || ''));
      statusedKeys.add(k);
      const d = evt.decision || '';
      if (d === 'answered') answered++;
      else if (d === 'answered_cached') cached_++;
      else if (d === 'answered_forced') forced++;
      else if (d === 'send_failed') failed++;
      else if (d.startsWith('skipped') && d !== 'skipped_self_echo') skipped++;
    }
  }
  let pending = 0;
  for (const k of chatRowKeys) if (!statusedKeys.has(k)) pending++;
  // Sort repeat questions by count desc; keep top 5 with count >= 3
  const repeatQs = [...questionCounts.entries()]
    .filter(([, v]) => v.count >= 3)
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 5)
    .map(([norm, v]) => ({ text: v.original, count: v.count, normalized: norm }));

  const avgWords = chatMessages > 0 ? Math.round((totalWords / chatMessages) * 10) / 10 : 0;
  const stats = {
    chat_messages: chatMessages,
    answered, cache_hits: cached_, forced, skipped, failed, pending,
    answered_total: answered + cached_ + forced,
    avg_message_words: avgWords,
    negative_markers: negativeMarkers,
    repeat_questions: repeatQs,
  };
  _statsCache.set(String(meetingId), { mtime, stats });
  return stats;
}

function listMeetings() {
  if (!fs.existsSync(MEETINGS_DIR)) return [];
  const out = [];
  for (const id of fs.readdirSync(MEETINGS_DIR)) {
    const dir = path.join(MEETINGS_DIR, id);
    const s = readJsonSafe(path.join(dir, 'state.json'));
    if (!s) continue;
    const admission=readJsonSafe(path.join(dir,'admission.json'));
    if(!s.admitted_at&&admission?.outcome==='admitted'&&admission.classification==='joined'){
      const at=Date.parse(admission.at);if(Number.isFinite(at))s.admitted_at=at;
    }
    s.stats = computeStats(id);
    s.csat_config = readJsonSafe(path.join(dir, 'csat_config.json'));
    s.csat_results = readJsonSafe(path.join(dir, 'csat_results.json'));
    s.csat_state = readJsonSafe(path.join(dir, 'csat_state.json'));
    if (s.status === 'ended') s.report_meta = readJsonSafe(path.join(dir, 'report_meta.json'));
    out.push(s);
  }
  out.sort((a, b) => {
    if ((a.status === 'live') !== (b.status === 'live')) return a.status === 'live' ? -1 : 1;
    return (b.last_seen_at || 0) - (a.last_seen_at || 0);
  });
  return out;
}

// Liveness check: a bridge is "really live" if its state says live AND its
// last_seen_at is recent (≤30s) AND we can reach its /info. We can't block
// the directory render on async health pings, so we trust the staleness
// check and let the dashboard client probe on click.
function refreshStaleness() {
  const now = Date.now();
  for (const m of listMeetings()) {
    if (m.status === 'live' && m.last_seen_at && (now - m.last_seen_at) > 60000) {
      // Bridge hasn't checked in for a minute — mark it ended.
      const target = path.join(MEETINGS_DIR, m.meeting_id, 'state.json');
      try {
        const fresh = { ...m, status: 'ended', ended_at: m.last_seen_at };
        fs.writeFileSync(target + '.tmp', JSON.stringify(fresh, null, 2));
        fs.renameSync(target + '.tmp', target);
      } catch {}
    }
  }
}
setInterval(refreshStaleness, 15000);

// ---- Port + URL parsing --------------------------------------------------

function nextFreePort() {
  // Reclaim ports of children that died
  for (const port of [...portsInUse]) {
    const stillBusy = [...children.values()].some(c => c.port === port);
    if (!stillBusy) portsInUse.delete(port);
  }
  for (let p = PORT_RANGE_START; p <= PORT_RANGE_END; p++) {
    if (!portsInUse.has(p)) return p;
  }
  return null;
}

async function parseZoomUrl(input) {
  // Accept full Zoom URLs OR raw "meeting_id?tk=..." fragments.
  // Also supports webinar registration URLs like
  //   https://us06web.zoom.us/webinar/register/WN_<token>
  // by scraping the rendered page for the embedded `mn=<digits>` /
  // "meetingNumber" — registration tokens (WN_…) don't directly map to
  // numeric meeting IDs via any public REST endpoint, so the fetch is the
  // simplest robust path.
  try {
    const u = new NodeURL(input.trim());
    // Direct join/launcher path: /w/12345678901, /j/12345678901, /wc/12345678901/...
    const m = u.pathname.match(/\/(?:w|j|wc)\/(\d+)/);
    if (m) {
      const tk = u.searchParams.get('tk') || '';
      return { meeting_id: m[1], tk };
    }
    // Registration URL — need to scrape the page for the numeric id.
    if (/\/webinar\/register\/WN_/i.test(u.pathname)) {
      const id = await resolveRegistrationUrl(input.trim());
      return { meeting_id: id, tk: '' };
    }
    // Unknown path shape — fall through to the raw-string fallback.
  } catch {
    // URL constructor failed; drop through.
  }
  // Last-ditch: regex on raw string (matches "12345678901?tk=abc" fragments).
  const idM = input.match(/(\d{9,12})/);
  const tkM = input.match(/tk=([^&\s]+)/);
  return {
    meeting_id: idM ? idM[1] : null,
    tk: tkM ? tkM[1] : '',
  };
}

// Scrape a webinar registration page for the numeric meeting ID. Zoom
// embeds it as `mn=<digits>`, `"meetingNumber":<digits>`, or similar
// throughout the HTML. We try a few common patterns and return the first
// 10-11 digit hit. Returns null on any failure (network, HTML changed,
// nothing matched) so the caller can surface a clean 400.
async function resolveRegistrationUrl(url) {
  try {
    const r = await fetch(url, {
      redirect: 'follow',
      headers: {
        // Zoom's registration page renders differently for browser vs CLI
        // user-agents; pretend to be a desktop browser so we get the same
        // HTML the user would see.
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
                      '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      },
    });
    if (!r.ok) {
      console.log('[manager] registration fetch failed:', r.status, url);
      return null;
    }
    const html = await r.text();
    const patterns = [
      // Zoom's registration page embeds the webinar metadata as a JSON object
      // like `{"name":"…","number":83630332869,"encryptNumber":"…"}` — the
      // `"number":<digits>` shape is the most reliable hit. Patterns after
      // it are fallbacks observed on older / variant page layouts.
      /"number"\s*:\s*"?(\d{10,11})"?/,
      /\bmn=(\d{10,11})\b/,
      /"meetingNumber"\s*:\s*"?(\d{10,11})"?/,
      /"webinarId"\s*:\s*"?(\d{10,11})"?/,
      /\/(?:w|j|wc)\/(\d{10,11})/,
    ];
    for (const re of patterns) {
      const m = html.match(re);
      if (m) {
        console.log(`[manager] resolved registration URL → meeting_id ${m[1]}`);
        return m[1];
      }
    }
    console.log('[manager] no meeting_id pattern matched in registration page HTML');
    return null;
  } catch (e) {
    console.log('[manager] registration fetch error:', e.message);
    return null;
  }
}

// ---- Process spawning ---------------------------------------------------

function existingSiblings() {
  // Every currently-running child bridge becomes a sibling for the new one.
  return [...children.values()].map(c => `http://127.0.0.1:${c.port}`);
}

async function notifyRuntimeSiblingAdd(origin) {
  // Best-effort: tell every existing bridge about a new sibling so its
  // directory page picks the new meeting up immediately.
  for (const c of children.values()) {
    const url = `http://127.0.0.1:${c.port}/siblings/add`;
    try {
      await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ origin }),
      });
    } catch {}
  }
}

function spawnPair(meeting_id, tk, profileEnv = {}) {
  const engine = readEngine(DATA_DIR, process.env.BOT_BROWSER_ENGINE);
  const port = nextFreePort();
  if (!port) throw new Error('no free ports');
  portsInUse.add(port);

  const siblings = existingSiblings();

  // Bridge subprocess
  const bridgeLog = fs.openSync(path.join(LOGS_DIR, `bridge-${port}.log`), 'a');
  const bridgeEnv = {
    ...process.env,
    BOT_BROWSER_ENGINE: engine,
    BRIDGE_PORT: String(port),
    BRIDGE_SIBLINGS: siblings.join(','),
  };
  const bridgeChild = spawn(process.execPath, [BRIDGE_INDEX], {
    cwd: REPO_ROOT,
    env: bridgeEnv,
    stdio: ['ignore', bridgeLog, bridgeLog],
    detached: false,
  });
  bridgeChild.on('exit', (code, signal) => {
    console.log(`[manager] bridge ${port} exited (code ${code}, signal ${signal})`);
    const ent = children.get(meeting_id);
    if (ent && ent.bridgePid === bridgeChild.pid) {
      ent.bridgeAlive = false;
      if (ent.pythonAlive) { try { process.kill(ent.pythonPid, 'SIGTERM'); } catch {} }
      releaseStoppedPair(meeting_id, ent);
    }
  });

  // Python subprocess (waits a moment so bridge is up first)
  const pythonLog = fs.openSync(path.join(LOGS_DIR, `python-${port}.log`), 'a');
  const pythonEnv = {
    ...process.env,
    BRIDGE_URL: `http://127.0.0.1:${port}`,
    BOT_BROWSER_ENGINE: engine,
    MEETING_ID: meeting_id,
    ...profileEnv,
    WEBINAR_STATE_PATH: path.join(MEETINGS_DIR, meeting_id, 'scheduled_messages_state.json'),
    MEETING_WEBINAR_TOKEN: tk,
  };
  const pythonChild = spawn(PYTHON_BIN, ['-m', 'src.main'], {
    cwd: REPO_ROOT,
    env: pythonEnv,
    stdio: ['ignore', pythonLog, pythonLog],
    detached: false,
  });
  pythonChild.on('exit', (code, signal) => {
    console.log(`[manager] python for ${meeting_id} exited (code ${code}, signal ${signal})`);
    const ent = children.get(meeting_id);
    if (ent && ent.pythonPid === pythonChild.pid) {
      ent.pythonAlive = false;
      releaseStoppedPair(meeting_id, ent);
    }
  });

  children.set(meeting_id, {
    meeting_id,
    port,
    bridgePid: bridgeChild.pid,
    pythonPid: pythonChild.pid,
    bridgeAlive: true,
    pythonAlive: true,
    browser_engine: engine,
    spawned_at: Date.now(),
  });

  // Tell existing siblings about this new bridge so their directories update.
  setTimeout(() => notifyRuntimeSiblingAdd(`http://127.0.0.1:${port}`), 2000);

  return { port, bridgePid: bridgeChild.pid, pythonPid: pythonChild.pid };
}

async function stopPair(meeting_id) {
  const ent = children.get(meeting_id);
  if (!ent) return false;
  if (ent.stopping) return true;
  ent.stopping = true;
  try { process.kill(ent.pythonPid, 'SIGTERM'); } catch {}
  // Give Python a brief chance to call /leave, then stop the bridge and wait
  // until the port is actually free. Previously the endpoint returned before
  // this happened, so an immediate re-add was rejected as already running.
  await sleep(500);
  try { process.kill(ent.bridgePid, 'SIGTERM'); } catch {}
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline && (pidAlive(ent.pythonPid) || pidAlive(ent.bridgePid))) {
    await sleep(100);
  }
  if (pidAlive(ent.pythonPid)) { try { process.kill(ent.pythonPid, 'SIGKILL'); } catch {} }
  if (pidAlive(ent.bridgePid)) { try { process.kill(ent.bridgePid, 'SIGKILL'); } catch {} }
  ent.pythonAlive = false;
  ent.bridgeAlive = false;
  releaseStoppedPair(meeting_id, ent);
  return true;
}

// ---- Webhook-based participant tracking ---------------------------------
// Receives webinar.participant_joined / participant_left from Zoom and
// maintains a real-time concurrent counter per meeting_id, independent
// of whether the bot is present. This catches peaks from BEFORE the bot
// joined, which DOM scraping can't.
//
// State persisted to state.json under separate keys
// (webhook_participants_*) so it sits alongside the DOM-scraped numbers
// without overwriting them.
const webhookCounters = new Map(); // meeting_id -> { current, peak, peakAt, anchor }

function readMeetingState(meetingId) {
  return readJsonSafe(path.join(MEETINGS_DIR, String(meetingId), 'state.json'));
}
function writeMeetingStatePatch(meetingId, patch) {
  // Merge patch into existing state.json (or create new). Atomic rename.
  try {
    fs.mkdirSync(path.join(MEETINGS_DIR, String(meetingId)), { recursive: true });
    const target = path.join(MEETINGS_DIR, String(meetingId), 'state.json');
    const existing = readJsonSafe(target) || { meeting_id: String(meetingId) };
    const merged = { ...existing, ...patch };
    const tmp = target + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(merged, null, 2));
    fs.renameSync(tmp, target);
  } catch (e) {
    console.error('[webhook] state patch failed:', e.message);
  }
}

function bumpWebhookCounter(meetingId, delta) {
  if (!meetingId) return;
  const key = String(meetingId);
  const now = Date.now();
  let entry = webhookCounters.get(key);
  if (!entry) {
    entry = { current: 0, peak: 0, peakAt: null, anchor: now };
    webhookCounters.set(key, entry);
  }
  entry.current = Math.max(0, entry.current + delta);
  if (entry.current > entry.peak) {
    entry.peak = entry.current;
    entry.peakAt = now;
  }
  writeMeetingStatePatch(key, {
    webhook_participants_current: entry.current,
    webhook_participants_peak: entry.peak,
    webhook_participants_peak_at: entry.peakAt,
    webhook_anchor_ts: entry.anchor,
    last_seen_at: now,
  });
}

// Zoom requires webhook handlers to respond fast. Receiver only updates
// counters; no blocking IO.
app.post('/zoom-webhook', (req, res) => {
  const secretToken = process.env.ZOOM_WEBHOOK_SECRET_TOKEN;
  if (!secretToken) {
    return res.status(500).json({ error: 'ZOOM_WEBHOOK_SECRET_TOKEN not set' });
  }
  const event = req.body && req.body.event;
  const payload = (req.body && req.body.payload) || {};
  const obj = payload.object || {};

  const webhookTimestamp = Number(req.get('x-zm-request-timestamp'));
  const timestampFresh = Number.isInteger(webhookTimestamp) && Math.abs(Math.floor(Date.now() / 1000) - webhookTimestamp) <= 300;
  if (!timestampFresh || !verifyWebhookSignature(req, secretToken)) {
    console.log('[manager-webhook] bad signature, rejecting');
    return res.status(401).json({ error: 'invalid signature' });
  }

  // URL validation handshake — Zoom POSTs this once when you save the URL.
  if (event === 'endpoint.url_validation') {
    const reply = buildUrlValidationResponse(payload.plainToken, secretToken);
    console.log('[manager-webhook] url_validation challenge → replying');
    return res.status(200).json(reply);
  }

  // Participant join/leave (both webinar and meeting event names)
  if (
    event === 'webinar.participant_joined' ||
    event === 'meeting.participant_joined'
  ) {
    const meetingId = obj.id;
    bumpWebhookCounter(meetingId, +1);
    return res.json({ ok: true });
  }
  if (
    event === 'webinar.participant_left' ||
    event === 'meeting.participant_left'
  ) {
    const meetingId = obj.id;
    bumpWebhookCounter(meetingId, -1);
    return res.json({ ok: true });
  }

  // RTMS events arrive at the one public manager endpoint, then route to the
  // bridge that owns that meeting. Zoom puts RTMS fields directly under
  // payload (not payload.object), for both meetings and webinars.
  if (/^(meeting|webinar)\.rtms_(started|stopped)$/.test(event || '')) {
    const rtms = payload.object && Object.keys(payload.object).length ? payload.object : payload;
    const meetingId = String(rtms.meeting_id || rtms.id || '');
    const ent = meetingId ? children.get(meetingId) : null;
    if (!ent || !ent.bridgeAlive) {
      console.log('[manager-webhook] RTMS event has no live bridge', event, meetingId || '(no meeting_id)');
      return res.status(202).json({ ok: true, forwarded: false, reason: 'no live bridge' });
    }
    const target = `http://127.0.0.1:${ent.port}/zoom-webhook`;
    const headers = { 'Content-Type': 'application/json' };
    if (req.get('x-zm-signature')) headers['x-zm-signature'] = req.get('x-zm-signature');
    if (req.get('x-zm-request-timestamp')) headers['x-zm-request-timestamp'] = req.get('x-zm-request-timestamp');
    const body = req.rawBody ? Buffer.from(req.rawBody) : Buffer.from(JSON.stringify(req.body));
    fetch(target, { method: 'POST', headers, body })
      .then(async r => console.log('[manager-webhook] forwarded', event, meetingId, '→', r.status, (await r.text()).slice(0, 160)))
      .catch(e => console.error('[manager-webhook] RTMS forward failed:', e.message));
    return res.status(202).json({ ok: true, forwarded: true, meeting_id: meetingId });
  }

  // Catch-all ack
  console.log('[manager-webhook] event', event, '(unhandled)');
  res.json({ ok: true });
});

// ---- Upcoming meetings discovery (account-wide) -------------------------
// Iterates all active users on the Zoom account via S2S OAuth and lists
// their upcoming webinars + meetings. Throttled so we don't burn the
// 80 req/sec budget — 1.5s between each user-endpoint call means a 26
// user × 2 endpoint fetch finishes in ~78 seconds.
//
// Persisted to bridge/data/upcoming.json so it survives manager restarts.
// Refreshed every 6 hours automatically. Manual refresh via
// POST /api/upcoming-meetings/refresh.
const UPCOMING_FILE = path.join(DATA_DIR, 'upcoming.json');
const UPCOMING_REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;   // 6 hours
const UPCOMING_PER_USER_DELAY_MS = 500;                    // 0.5s between fetches — well under Zoom's 30/sec light-read budget
const UPCOMING_REQUEST_TIMEOUT_MS = 10000;
const UPCOMING_REFRESH_DEADLINE_MS = 4 * 60 * 1000;
let upcomingState = {
  fetched_at: null,
  next_fetch_at: null,
  fetching: false,
  user_count: 0,
  events: [],
  errors: [],
  fetch_duration_ms: null,
};

function loadUpcomingFromDisk() {
  const d = readJsonSafe(UPCOMING_FILE);
  if (d && Array.isArray(d.events)) {
    upcomingState = { ...upcomingState, ...d, fetching: false };
  }
}
function saveUpcomingToDisk() {
  try {
    fs.writeFileSync(UPCOMING_FILE + '.tmp', JSON.stringify(upcomingState, null, 2));
    fs.renameSync(UPCOMING_FILE + '.tmp', UPCOMING_FILE);
  } catch (e) {
    console.error('[upcoming] save failed:', e.message);
  }
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function fetchUpcomingMeetings() {
  if (upcomingState.fetching) {
    console.log('[upcoming] already in progress; skipping concurrent fetch');
    return;
  }
  upcomingState.fetching = true;
  const startTs = Date.now();
  const deadline = startTs + UPCOMING_REFRESH_DEADLINE_MS;
  const errors = [];
  const zoomFetch = (url, options = {}) => fetch(url, {...options, signal: AbortSignal.timeout(UPCOMING_REQUEST_TIMEOUT_MS)});

  try {
    const token = await getS2SAccessToken();
    if (!token) {
      errors.push(_s2sLastError || 'S2S OAuth not configured (need ZOOM_ACCOUNT_ID + S2S client creds)');
      upcomingState.errors = errors;
      upcomingState.fetching = false;
      saveUpcomingToDisk();
      return;
    }

    // Step 1: list users (single API call, no throttle needed)
    let users = [];
    try {
      const r = await zoomFetch('https://api.zoom.us/v2/users?page_size=300&status=active', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!r.ok) {
        const t = await r.text();
        errors.push(`list users HTTP ${r.status}: ${t.slice(0, 200)}`);
      } else {
        const j = await r.json();
        users = j.users || [];
      }
    } catch (e) {
      errors.push(`list users exception: ${e.message}`);
    }

    if (users.length === 0) {
      upcomingState = {
        ...upcomingState,
        fetched_at: Date.now(),
        next_fetch_at: Date.now() + UPCOMING_REFRESH_INTERVAL_MS,
        fetching: false,
        user_count: 0,
        events: [],
        errors,
        fetch_duration_ms: Date.now() - startTs,
      };
      saveUpcomingToDisk();
      return;
    }

    // Step 2: for each user, fetch settings (capacity) + webinars + meetings.
    // For each webinar, also fetch registrant count. All throttled.
    const events = [];
    let completedUsers = 0;
    upcomingState.progress = {processed:0,total:users.length,current:null};
    saveUpcomingToDisk();
    for (const [userIndex, u] of users.entries()) {
      const email = u.email;
      if (!email) continue;
      if (Date.now() >= deadline) {
        errors.push(`availability refresh reached its ${UPCOMING_REFRESH_DEADLINE_MS/60000}-minute safety limit`);
        for (const pending of users.slice(userIndex)) pending._availability={account_type:pending.type??null,meeting_capacity:null,webinar_capacity:null,schedule_coverage:{complete:false,reasons:['Zoom schedule was not reached before the refresh safety limit']}};
        break;
      }
      upcomingState.progress={processed:userIndex,total:users.length,current:email};
      saveUpcomingToDisk();
      const hostName = `${u.first_name || ''} ${u.last_name || ''}`.trim() || email;
      const scheduleReasons = [];

      // 2a. User settings — to get webinar_capacity (the host's plan cap)
      let webinarCapacity = null;
      let meetingCapacity = null;
      try {
        const r = await zoomFetch(
          `https://api.zoom.us/v2/users/${encodeURIComponent(email)}/settings`,
          { headers: { Authorization: `Bearer ${token}` } }
        );
        if (r.ok) {
          const j = await r.json();
          const feat = j.feature || {};
          webinarCapacity = feat.webinar_capacity || null;
          meetingCapacity = feat.meeting_capacity || feat.large_meeting_capacity || null;
        } else if (r.status !== 400 && r.status !== 404) {
          errors.push(`settings/${email}: ${r.status}`);
        }
      } catch (e) {
        errors.push(`settings/${email}: ${e.message}`);
      }
      await sleep(UPCOMING_PER_USER_DELAY_MS);

      // 2b. Webinars list
      let webinars = [];
      try {
        let cursor = '';
        do {
          const r = await zoomFetch(`https://api.zoom.us/v2/users/${encodeURIComponent(email)}/webinars?type=upcoming&page_size=300&next_page_token=${encodeURIComponent(cursor)}`, { headers: { Authorization: `Bearer ${token}` } });
          if (!r.ok) {
            if (r.status !== 404 && r.status !== 400) errors.push(`webinars/${email}: ${r.status}`);
            if (r.status !== 400) scheduleReasons.push(`Webinar schedule could not be read (HTTP ${r.status})`);
            break;
          }
          const j = await r.json(); webinars.push(...(j.webinars || [])); cursor = j.next_page_token || '';
          if (cursor) await sleep(UPCOMING_PER_USER_DELAY_MS);
        } while (cursor);
      } catch (e) {
        errors.push(`webinars/${email}: ${e.message}`);
        scheduleReasons.push('Webinar schedule request failed');
      }
      await sleep(UPCOMING_PER_USER_DELAY_MS);

      // 2c. For each webinar, fetch registrant count (cheapest call: page_size=1)
      for (const w of webinars) {
        let webinarRows = [w];
        if (Number(w.type) === 9) {
          try {
            const detail = await zoomFetch(`https://api.zoom.us/v2/webinars/${encodeURIComponent(w.id)}`, {headers:{Authorization:`Bearer ${token}`}});
            if (!detail.ok) throw Error(`HTTP ${detail.status}`);
            const body = await detail.json();
            if (!Array.isArray(body.occurrences)) throw Error('occurrences missing');
            webinarRows = body.occurrences.filter(o=>o.status!=='deleted').map(o=>({...w,start_time:o.start_time,duration:o.duration||w.duration,occurrence_id:o.occurrence_id||null}));
          } catch (e) { scheduleReasons.push(`Recurring webinar ${w.id} could not be expanded`); webinarRows=[]; }
          await sleep(UPCOMING_PER_USER_DELAY_MS);
        }
        let registrantsCount = null;
        try {
          const r = await zoomFetch(
            `https://api.zoom.us/v2/webinars/${encodeURIComponent(w.id)}/registrants?status=approved&page_size=1`,
            { headers: { Authorization: `Bearer ${token}` } }
          );
          if (r.ok) {
            const j = await r.json();
            registrantsCount = typeof j.total_records === 'number' ? j.total_records : null;
          } else if (r.status !== 400 && r.status !== 404) {
            errors.push(`registrants/${w.id}: ${r.status}`);
          }
        } catch (e) {
          errors.push(`registrants/${w.id}: ${e.message}`);
        }
        for (const occurrence of webinarRows) events.push({
          id: String(w.id),
          occurrence_id: occurrence.occurrence_id || null,
          type: 'webinar',
          topic: w.topic || '',
          start_time: occurrence.start_time || null,
          host_email: email,
          host_name: hostName,
          duration_min: occurrence.duration || null,
          join_url: w.join_url || null,
          registrants_count: registrantsCount,
          participant_capacity: webinarCapacity,
          // NOTE: registration_cap (per-webinar registrants_restrict_number) is
          // NOT fetched here. Would require GET /webinars/{id} per webinar (~45
          // extra API calls per refresh). Add if needed.
        });
        await sleep(UPCOMING_PER_USER_DELAY_MS);
      }

      // 2d. Regular meetings list
      try {
        let cursor='';
        do {
          const r = await zoomFetch(`https://api.zoom.us/v2/users/${encodeURIComponent(email)}/meetings?type=upcoming&page_size=300&next_page_token=${encodeURIComponent(cursor)}`, { headers: { Authorization: `Bearer ${token}` } });
          if (r.ok) {
            const j = await r.json(); cursor=j.next_page_token||'';
            for (const m of (j.meetings || [])) {
              let meetingRows=[m];
              if(Number(m.type)===8){
                try{const detail=await zoomFetch(`https://api.zoom.us/v2/meetings/${encodeURIComponent(m.id)}`,{headers:{Authorization:`Bearer ${token}`}});if(!detail.ok)throw Error(`HTTP ${detail.status}`);const body=await detail.json();if(!Array.isArray(body.occurrences))throw Error('occurrences missing');meetingRows=body.occurrences.filter(o=>o.status!=='deleted').map(o=>({...m,start_time:o.start_time,duration:o.duration||m.duration,occurrence_id:o.occurrence_id||null}));}
                catch(e){scheduleReasons.push(`Recurring meeting ${m.id} could not be expanded`);meetingRows=[];}
                await sleep(UPCOMING_PER_USER_DELAY_MS);
              }
              for(const occurrence of meetingRows)
            events.push({
              id: String(m.id),
              occurrence_id: occurrence.occurrence_id || null,
              type: 'meeting',
              topic: m.topic || '',
              start_time: occurrence.start_time || null,
              host_email: email,
              host_name: hostName,
              duration_min: occurrence.duration || null,
              join_url: m.join_url || null,
              registrants_count: null,         // regular meetings don't expose registrants the same way
              participant_capacity: meetingCapacity,
            });
            }
          } else { if (r.status !== 404 && r.status !== 400) errors.push(`meetings/${email}: ${r.status}`); scheduleReasons.push(`Meeting schedule could not be read (HTTP ${r.status})`); cursor=''; }
          if(cursor)await sleep(UPCOMING_PER_USER_DELAY_MS);
        } while(cursor);
      } catch (e) {
        errors.push(`meetings/${email}: ${e.message}`);
        scheduleReasons.push('Meeting schedule request failed');
      }
      u._availability = {account_type:u.type??null,meeting_capacity:meetingCapacity,webinar_capacity:webinarCapacity,schedule_coverage:{complete:scheduleReasons.length===0,reasons:[...new Set(scheduleReasons)]}};
      completedUsers=userIndex+1;
      upcomingState.progress={processed:completedUsers,total:users.length,current:null};
      await sleep(UPCOMING_PER_USER_DELAY_MS);
    }

    events.sort((a, b) => (a.start_time || '').localeCompare(b.start_time || ''));

    upcomingState = {
      fetched_at: Date.now(),
      next_fetch_at: Date.now() + UPCOMING_REFRESH_INTERVAL_MS,
      fetching: false,
      user_count: users.length,
      hosts: users.map(u=>({email:u.email,host_name:`${u.first_name||''} ${u.last_name||''}`.trim(),...u._availability})).filter(u=>u.email),
      events,
      errors,
      fetch_duration_ms: Date.now() - startTs,
      progress: {processed:completedUsers,total:users.length,current:null},
    };
    saveUpcomingToDisk();
    pastEvents.observeUpcoming(events);
    console.log(`[upcoming] fetched ${events.length} events across ${users.length} users in ${(upcomingState.fetch_duration_ms/1000).toFixed(1)}s (errors: ${errors.length})`);
  } catch (e) {
    console.error('[upcoming] fatal:', e.message);
    upcomingState.errors = [...errors, `fatal: ${e.message}`];
  } finally {
    upcomingState.fetching = false;
  }
}

app.get('/api/upcoming-meetings', (req, res) => {
  res.json(upcomingState);
});
app.get('/api/account-availability', (req, res) => {
  try { res.json(buildAvailability(upcomingState, req.query)); }
  catch (error) { res.status(400).json({error:error.message}); }
});
app.post('/api/upcoming-meetings/refresh', (req, res) => {
  if (upcomingState.fetching) {
    return res.status(409).json({ ok: false, reason: 'already fetching; try again when current run completes' });
  }
  fetchUpcomingMeetings().catch(e => console.error('[upcoming] refresh error:', e));
  res.json({ ok: true, started: true });
});

// Manual refresh only — no startup auto-fetch, no scheduled refresh.
// User clicks the "↻ Refresh from Zoom" button when they want fresh data.
// Existing cached data loads from disk so the panel isn't empty on boot.
loadUpcomingFromDisk();
let pastEvents;

// ---- API endpoints -------------------------------------------------------

function runtimeStatus() {
  const engine = readEngine(DATA_DIR, process.env.BOT_BROWSER_ENGINE);
  const preflight=currentBrowserPreflight();
  const joinReadiness={ok:engine!=='cloak'||preflight?.ok===true,engine,reason:engine==='cloak'&&!preflight?.ok?(preflight?.error||'Blank Cloak browser preflight has not passed in this dashboard process'):null};
  return {...readiness(REPO_ROOT), engine, browser: ENGINES[engine],managerPid:process.pid,joinReadiness};
}
function bridgeLocation(meetingId, port) {
  return authRequired
    ? {bridge_path:'/bot/' + encodeURIComponent(meetingId)}
    : {port, bridge_url:`http://127.0.0.1:${port}`};
}
app.get('/api/runtime', (req, res) => res.json(runtimeStatus()));
app.post('/api/browser', (req, res) => {
  try { saveEngine(DATA_DIR, req.body?.engine); }
  catch (error) { return res.status(400).json({error: error.message}); }
  res.json(runtimeStatus());
});

app.get('/api/meetings', (req, res) => {
  const meetings = listMeetings().map(m => {
    const visible = authRequired ? Object.fromEntries(Object.entries(m).filter(([key]) => key !== 'bridge_url')) : m;
    return ({
    ...visible,
    // Augment with manager-side process info if we spawned it
    browser_engine: children.get(m.meeting_id)?.browser_engine || null,
    spawned_by_manager: children.has(m.meeting_id),
  });});
  res.json({ meetings, count: meetings.length });
});

app.get('/api/meeting/:id', (req, res) => {
  const id = req.params.id;
  const state = readJsonSafe(path.join(MEETINGS_DIR, id, 'state.json'));
  if (!state) return res.status(404).json({ error: 'not found' });
  // Stream events if requested (for the read-only ended-meeting dashboard)
  const wantEvents = req.query.events === '1';
  let events = [];
  if (wantEvents) {
    const fp = path.join(MEETINGS_DIR, id, 'events.jsonl');
    if (fs.existsSync(fp)) {
      try {
        events = fs.readFileSync(fp, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map(line => { try { return JSON.parse(line); } catch { return null; } })
          .filter(Boolean);
      } catch {}
    }
  }
  res.json({ state, events, event_count: events.length });
});

function reportForMeeting(meeting) {
  const events = readEvents(MEETINGS_DIR, meeting.meeting_id);
  return buildMeetingReport(meeting, events, computeStats(meeting.meeting_id) || {});
}

function persistMeetingReport(meeting) {
  const report = reportForMeeting(meeting);
  const dir = path.join(MEETINGS_DIR, String(meeting.meeting_id));
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, 'report.json');
  fs.writeFileSync(`${target}.tmp`, JSON.stringify(report, null, 2));
  fs.renameSync(`${target}.tmp`, target);
  return report;
}

app.get('/api/meeting/:id/report', (req, res) => {
  const meeting = readJsonSafe(path.join(MEETINGS_DIR, req.params.id, 'state.json'));
  if (!meeting) return res.status(404).json({ error: 'not found' });
  try { return res.json(persistMeetingReport(meeting)); }
  catch (error) { return res.status(500).json({ error: error.message }); }
});

const slackReporter = new SlackLifecycleReporter({
  webhookUrl: process.env.SLACK_WEBHOOK_URL,
  stateFile: path.join(DATA_DIR, 'slack_notified.json'),
  intervalMinutes: process.env.SLACK_ATTENDANCE_INTERVAL_MINUTES || 30,
});

async function runLifecycleReporting() {
  const meetings = listMeetings();
  for (const meeting of meetings) {
    if (meeting.status === 'ended') {
      try { persistMeetingReport(meeting); }
      catch (error) { console.error('[report] persist failed:', error.message); }
    }
  }
  try { await slackReporter.tick(meetings, reportForMeeting); }
  catch (error) { console.error('[slack] lifecycle notification failed:', error.message); }
}
setInterval(() => runLifecycleReporting().catch(() => {}), 15_000);
setTimeout(() => runLifecycleReporting().catch(() => {}), 2_000);

app.post('/api/spawn', async (req, res) => {
  const joinReadiness=runtimeStatus().joinReadiness;
  if (!joinReadiness.ok) return res.status(503).json({code:'BROWSER_NOT_READY',error:`Cloak browser is not ready in this dashboard process: ${joinReadiness.reason}. Start the dashboard from the logged-in GUI service or normal Terminal, then retry.`});
  const { url, profile_id, title, scheduled_start_time, playback_start_time } = req.body || {};
  try { profileStore.select(profile_id); } catch(e) { return res.status(400).json({error:e.message}); }
  if (playback_start_time && (typeof playback_start_time !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?(?:Z|[+-]\d\d:\d\d)$/.test(playback_start_time) || !Number.isFinite(Date.parse(playback_start_time)))) return res.status(400).json({error:'Playback start must be an ISO date and time with a timezone'});
  if (!url) return res.status(400).json({ error: 'url required' });
  const { meeting_id, tk } = await parseZoomUrl(url);
  if (!meeting_id) {
    return res.status(400).json({
      error: 'could not parse meeting_id from url. Supported: /j/<id>, /w/<id>, /wc/<id>/..., ' +
             'or a webinar registration link (/webinar/register/WN_<token>).',
    });
  }

  // If this meeting already has a running child, refuse the duplicate spawn
  if (children.has(meeting_id)) {
    const ent = children.get(meeting_id);
    if (ent.bridgeAlive) {
      return res.status(409).json({
        error: 'meeting already running',
        ...bridgeLocation(meeting_id, ent.port),
      });
    }
    // Stale entry — clear so we can respawn.
    if (ent.pythonAlive) return res.status(409).json({error: 'previous worker is shutting down; retry shortly'});
    portsInUse.delete(ent.port);
    children.delete(meeting_id);
  }
  try {
    const live = profile_id === 'new' ? await findLiveEvent(meeting_id).catch(()=>null) : null;
    const profileEnv = profileStore.prepare(meeting_id, profile_id, title);
    const info = spawnPair(meeting_id, tk, {...profileEnv, WEBINAR_PLAYBACK_START_TIME: playback_start_time || ''});
    if (profile_id === 'new') {
      profileStore.queue(meeting_id, title || live?.topic, live?.start_time, live?.uuid, scheduled_start_time);
    }
    res.json({
      ok: true,
      meeting_id,
      ...bridgeLocation(meeting_id, info.port),
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/stop/:id', async (req, res) => {
  const id = req.params.id;
  const ok = await stopPair(id);
  if (!ok) return res.status(404).json({ error: 'no running process for this meeting' });
  res.json({ ok: true });
});

// ---- CSAT poll config + results -----------------------------------------
// Configures the bridge's CSAT scheduler by writing csat_config.json into
// the meeting's data directory. Bridge reads it on its tick and auto-fires
// launch/end/share at the configured offsets.
//
// Body: { poll_name: "CSAT", launch_offset_min: 90, duration_min: 2 }
app.post('/api/meeting/:id/csat-config', (req, res) => {
  const id = String(req.params.id);
  const { poll_name, launch_offset_min, duration_min } = req.body || {};
  if (!poll_name) return res.status(400).json({ error: 'poll_name required' });
  const launch = Number(launch_offset_min);
  const duration = Number(duration_min);
  if (!isFinite(launch) || launch < 0) return res.status(400).json({ error: 'launch_offset_min must be a non-negative number (minutes from bot join)' });
  if (!isFinite(duration) || duration <= 0) return res.status(400).json({ error: 'duration_min must be a positive number' });
  const dir = path.join(MEETINGS_DIR, id);
  if (!fs.existsSync(dir)) return res.status(404).json({ error: 'meeting not found — does the bot need to join first?' });
  try {
    const target = path.join(dir, 'csat_config.json');
    const cfg = { poll_name: String(poll_name).trim(), launch_offset_min: launch, duration_min: duration, configured_at: Date.now() };
    fs.writeFileSync(target + '.tmp', JSON.stringify(cfg, null, 2));
    fs.renameSync(target + '.tmp', target);
    res.json({ ok: true, csat_config: cfg });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Triggers the post-meeting fetch of poll results via Zoom REST API.
// Called automatically by the post-end loop below; also exposed for the
// dashboard to manually retry.
app.post('/api/meeting/:id/fetch-csat-results', async (req, res) => {
  const id = String(req.params.id);
  try {
    const out = await fetchCsatResults(id);
    res.json(out);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// --- Zoom S2S OAuth helper for past-webinar polls fetch ------------------
let _s2sToken = null;
let _s2sTokenExpiresAt = 0;
let _s2sLastError = '';
async function getS2SAccessToken() {
  if (_s2sToken && Date.now() < _s2sTokenExpiresAt) return _s2sToken;
  const cid = process.env.ZOOM_S2S_CLIENT_ID || process.env.ZOOM_CLIENT_ID;
  const sec = process.env.ZOOM_S2S_CLIENT_SECRET || process.env.ZOOM_CLIENT_SECRET;
  const acct = process.env.ZOOM_ACCOUNT_ID;
  _s2sLastError = '';
  if (!cid || !sec || !acct) {
    _s2sLastError = 'S2S OAuth not configured (need ZOOM_ACCOUNT_ID + S2S client creds)';
    return null;
  }
  const basic = Buffer.from(`${cid}:${sec}`).toString('base64');
  const u = new URL('https://zoom.us/oauth/token');
  u.searchParams.set('grant_type', 'account_credentials');
  u.searchParams.set('account_id', acct);
  try {
    const r = await fetch(u.toString(), {
      method: 'POST',
      headers: { Authorization: `Basic ${basic}` },
    });
    if (!r.ok) {
      const body = await r.text().catch(() => '');
      _s2sLastError = `S2S token HTTP ${r.status}: ${body.slice(0, 200)}`;
      return null;
    }
    const j = await r.json();
    _s2sToken = j.access_token;
    _s2sTokenExpiresAt = Date.now() + (j.expires_in - 60) * 1000;
    return _s2sToken;
  } catch (e) {
    _s2sLastError = `S2S token exception: ${e.message}`;
    return null;
  }
}

const zoomReports = createZoomReports({ meetingsDir: MEETINGS_DIR, getToken: getS2SAccessToken });
pastEvents=createPastEvents({dataDir:DATA_DIR,getToken:getS2SAccessToken,localMeetings:listMeetings,upcoming:()=>upcomingState,readReportMeta:zoomReports.readMeta});
pastEvents.observeUpcoming(upcomingState.events);
app.get('/api/past-events',(_req,res)=>res.json(pastEvents.snapshot()));
function pastReportEvent(req) { return pastEvents.snapshot().events.find(e => e.occurrence_key === req.query.key); }
const reportHtml = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
app.get('/api/past-events/report', async (req, res) => {
  const event = pastReportEvent(req);
  if (!event) return res.status(404).send('Past occurrence not found');
  const id = event.uuid || event.id;
  let meta;
  try { meta = await zoomReports.fetchMeta(id, { type: event.type, force: req.query.force === '1' }); }
  catch (error) { meta = { ok: false, reason: error.message }; }
  const key = encodeURIComponent(event.occurrence_key);
  const field = (label, value) => `<p><strong>${reportHtml(label)}:</strong> ${reportHtml(value == null ? 'Unavailable' : value)}</p>`;
  const body = `<h1>${reportHtml(event.topic || event.id)}</h1>${field('Type', event.type)}${field('Occurrence', event.start_time)}${field('Webinar or meeting ID', event.id)}${field('Reported participants', event.participants_count)}${meta.ok ? field('Attendee sessions', meta.attendee_sessions) + (event.type === 'webinar' && !event.uuid ? field('Registrants', meta.registrants_total) : '') : `<p role="alert">Zoom report unavailable: ${reportHtml(meta.reason || 'Unknown error')}</p>`}<p><a href="/api/past-events/report/attendees.csv?key=${key}">Download attendees CSV</a>${event.type === 'webinar' && !event.uuid ? ` · <a href="/api/past-events/report/registrants.csv?key=${key}">Download registrants CSV</a>` : ''}</p>`;
  res.type('html').send(`<!doctype html><html><head><meta charset="utf-8"><title>Past event report</title><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="font:16px system-ui;max-width:48rem;margin:2rem auto;padding:0 1rem">${body}</body></html>`);
});
for (const [kind, build] of [['attendees', zoomReports.attendeesCsv], ['registrants', zoomReports.registrantsCsv]]) {
  app.get(`/api/past-events/report/${kind}.csv`, async (req, res) => {
    const event = pastReportEvent(req);
    if (!event) return res.status(404).send('Past occurrence not found');
    if (kind === 'registrants' && (event.type !== 'webinar' || event.uuid)) return res.status(404).send('Occurrence-specific registrant report unavailable');
    const token = await getS2SAccessToken();
    if (!token) return res.status(503).send('Zoom report authentication unavailable');
    try { const csv = await build(token, event.uuid || event.id, event.type); res.type('text/csv; charset=utf-8'); res.setHeader('Content-Disposition', `attachment; filename="${kind}-${event.id}.csv"`); res.send(csv); }
    catch (error) { res.status(error.status || 502).send(`Zoom ${kind} report unavailable: ${error.message}`); }
  });
}
app.post('/api/past-events/refresh',(req,res)=>{const days=req.body?.days==null?7:Number(req.body.days),force=req.body?.force===true;if(![7,14,30,45,60,90].includes(days))return res.status(400).json({error:'Range must be 7, 14, 30, 45, 60, or 90 days'});if(pastEvents.snapshot().fetching)return res.status(409).json({error:'Past event refresh already running'});if(!pastEvents.needsRefresh(days,force))return res.json({ok:true,started:false,cached:true,coverage:pastEvents.snapshot().coverage});pastEvents.refresh({days,force}).catch(error=>console.error('[past] refresh:',error.message));res.json({ok:true,started:true});});
setTimeout(()=>pastEvents.refresh().catch(error=>console.error('[past] initial refresh:',error.message)),5000);
let reportPassRunning = false;
async function ensureReportMetaForEnded() {
  if (reportPassRunning) return;
  reportPassRunning = true;
  try { await zoomReports.ensureEndedMeta(listMeetings()); }
  catch (error) { console.error('[reports] meta pass error:', error.message); }
  finally { reportPassRunning = false; }
}
setInterval(ensureReportMetaForEnded, 60_000);
setTimeout(ensureReportMetaForEnded, 2_000);

app.get('/api/meeting/:id/report-meta', async (req, res) => {
  try { res.json(await zoomReports.fetchMeta(req.params.id, { force: req.query.force === '1' })); }
  catch (error) { res.status(error.status || 500).json({ ok: false, reason: error.message }); }
});
for (const [kind, build] of [['attendees', zoomReports.attendeesCsv], ['registrants', zoomReports.registrantsCsv]]) {
  app.get(`/api/meeting/:id/${kind}.csv`, async (req, res) => {
    const token = await getS2SAccessToken();
    if (!token) return res.status(503).send('S2S OAuth not configured');
    try {
      const csv = await build(token, req.params.id);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${kind}-${encodeURIComponent(req.params.id)}.csv"`);
      res.send(csv);
    } catch (error) { res.status(error.status || 500).send(`Failed to build ${kind} report: ${error.message}`); }
  });
}

async function findLiveEvent(id) {
 const token=await getS2SAccessToken(); if(!token)return null;
 for(const kind of ['webinars','meetings']) {
  let cursor='';
  do {
   const r=await fetch('https://api.zoom.us/v2/metrics/'+kind+'?type=live&page_size=100&next_page_token='+encodeURIComponent(cursor),{headers:{Authorization:'Bearer '+token},signal:AbortSignal.timeout(10000)});
   if(!r.ok)break;
   const page=await r.json();const found=(page[kind]||[]).find(e=>String(e.id)===String(id));if(found)return found;cursor=page.next_page_token||'';
  }while(cursor);
 }
 return null;
}

async function fetchCsatResults(meetingId) {
  const dir = path.join(MEETINGS_DIR, String(meetingId));
  const cfg = readJsonSafe(path.join(dir, 'csat_config.json'));
  if (!cfg || !cfg.poll_name) return { ok: false, reason: 'no csat_config for this meeting' };

  const token = await getS2SAccessToken();
  if (!token) return { ok: false, reason: _s2sLastError || 'S2S OAuth not configured (need ZOOM_ACCOUNT_ID + S2S client id/secret)' };

  // Zoom past-webinar polls: GET /v2/past_webinars/{webinarId}/polls
  const url = `https://api.zoom.us/v2/past_webinars/${encodeURIComponent(meetingId)}/polls`;
  let r;
  try {
    r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  } catch (e) { return { ok: false, reason: 'fetch failed: ' + e.message }; }
  if (!r.ok) {
    const body = await r.text().catch(() => '');
    return { ok: false, reason: `Zoom API HTTP ${r.status}: ${body.slice(0, 200)}` };
  }
  const data = await r.json();
  // Zoom returns { questions: [...] } for older API, { polls: [...] } shape too.
  // Each poll has { name, questions: [{ name, answers: [...], polling_id }] }
  // Each respondent shows up under questions[].answers when iterated.
  // For CSAT specifically (single-choice numeric), every answer is one rating.
  const all = data.polls || data.questions || [];
  const targetName = String(cfg.poll_name).toLowerCase();
  let matchedPoll = null;
  for (const p of all) {
    const n = String(p.name || p.title || '').toLowerCase();
    if (n.includes(targetName) || targetName.includes(n)) { matchedPoll = p; break; }
  }
  if (!matchedPoll) return { ok: false, reason: `poll '${cfg.poll_name}' not found in past_webinars response`, polls_seen: all.map(p => p.name || p.title) };

  // Pull every individual answer (one per respondent per question).
  // Zoom's report endpoint structure: matchedPoll.questions = [ { name, answers: [...] } ]
  // OR top-level matchedPoll.answer[] (varies by plan).
  const answers = [];
  if (Array.isArray(matchedPoll.questions)) {
    for (const q of matchedPoll.questions) {
      for (const a of (q.answers || [])) {
        const v = parseInt(String(a.answer || a).match(/\d+/)?.[0]);
        if (!isNaN(v)) answers.push(v);
      }
    }
  }
  // Some plans return responses directly:
  if (answers.length === 0 && Array.isArray(matchedPoll.respondents)) {
    for (const r of matchedPoll.respondents) {
      for (const a of (r.question_details || [])) {
        const v = parseInt(String(a.answer).match(/\d+/)?.[0]);
        if (!isNaN(v)) answers.push(v);
      }
    }
  }

  const count = answers.length;
  const sum = answers.reduce((a, b) => a + b, 0);
  const avg = count > 0 ? Math.round((sum / count) * 10) / 10 : null;
  const distribution = {};
  for (const v of answers) distribution[v] = (distribution[v] || 0) + 1;

  const result = {
    poll_name: cfg.poll_name,
    score: avg,
    response_count: count,
    distribution,
    fetched_at: Date.now(),
  };
  try {
    const target = path.join(dir, 'csat_results.json');
    fs.writeFileSync(target + '.tmp', JSON.stringify(result, null, 2));
    fs.renameSync(target + '.tmp', target);
  } catch {}
  return { ok: true, csat_results: result };
}

// Background sweep: for any ended meeting with csat_config but no
// csat_results.json yet, attempt to fetch. Runs every 60s. Past-webinar
// polls become available within ~30-60s of meeting end.
setInterval(async () => {
  if (!fs.existsSync(MEETINGS_DIR)) return;
  for (const id of fs.readdirSync(MEETINGS_DIR)) {
    const dir = path.join(MEETINGS_DIR, id);
    const state = readJsonSafe(path.join(dir, 'state.json'));
    if (!state || state.status !== 'ended') continue;
    if (!fs.existsSync(path.join(dir, 'csat_config.json'))) continue;
    if (fs.existsSync(path.join(dir, 'csat_results.json'))) continue;
    // Try once; failure is fine (we'll retry next tick)
    try { await fetchCsatResults(id); } catch {}
  }
}, 60_000);

// ---- Directory page ------------------------------------------------------

app.get('/', (req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.end(DIRECTORY_HTML.replace('<!-- PROFILE_PANEL -->',fs.readFileSync(path.join(__dirname,'public/profiles.html'),'utf8')).replace('/* PROFILE_SCRIPT */',fs.readFileSync(path.join(__dirname,'public/profiles.js'),'utf8')));
});

// ---- Ended-meeting read-only dashboard -----------------------------------

app.get('/meeting/:id', (req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.end(READONLY_DASHBOARD_HTML.replace('__MEETING_ID__', JSON.stringify(req.params.id)));
});

// ---- Boot ---------------------------------------------------------------

app.listen(PORT, HOST, () => {
  console.log('');
  console.log('  ╭──────────────────────────────────────────────────────────────╮');
  console.log('  │  Manager UI (always on):                                     │');
  console.log(`  │  http://127.0.0.1:${PORT}                                        │`);
  console.log('  │  Paste a Zoom URL to add a new meeting from the UI.          │');
  console.log('  ╰──────────────────────────────────────────────────────────────╯');
  console.log('');
});

// Clean up children on manager exit
function shutdown() {
  for (const ent of children.values()) {
    try { process.kill(ent.pythonPid, 'SIGTERM'); } catch {}
    try { process.kill(ent.bridgePid, 'SIGTERM'); } catch {}
  }
  setTimeout(() => process.exit(0), 6000);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// ---- HTML templates ------------------------------------------------------

const DIRECTORY_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Om Asnani AI · CloakBrowser</title>
<link rel="preconnect" href="https://rsms.me/"><link rel="stylesheet" href="https://rsms.me/inter/inter.css">
<style>
  :root {
    --bg: #0a0d12; --bg-elev: #11151c; --bg-card: #161b24;
    --border: #1f2733; --text: #e6edf3; --text-dim: #8b949e; --text-mute: #6e7681;
    --accent: #58a6ff; --green: #3fb950; --red: #f85149; --amber: #d29922;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: var(--bg); color: var(--text); font-family: 'Inter', -apple-system, sans-serif; -webkit-font-smoothing: antialiased; min-height: 100vh; }
  .wrap { max-width: 1100px; margin: 0 auto; padding: 48px 28px 80px; }
  h1 { font-size: 24px; font-weight: 600; letter-spacing: -0.02em; margin: 0 0 6px; }
  .subtitle { color: var(--text-mute); font-size: 13px; margin-bottom: 26px; }

  /* Add-meeting form */
  .add-form { background: var(--bg-card); border: 1px solid var(--border); border-radius: 12px; padding: 16px 18px; margin-bottom: 22px; display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
  .add-form label { font-size: 12px; color: var(--text-dim); margin-right: 4px; flex-shrink: 0; }
  .add-form input[type="text"] { flex: 1; min-width: 240px; background: var(--bg-elev); color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 9px 12px; font: 13px 'Inter', sans-serif; outline: none; transition: border-color 0.15s; }
  .add-form input[type="text"]:focus { border-color: var(--accent); }
  .add-form input[type="text"]::placeholder { color: var(--text-mute); }
  .add-form button { background: var(--accent); color: white; border: none; padding: 9px 18px; font: 500 13px 'Inter', sans-serif; border-radius: 8px; cursor: pointer; transition: background 0.15s, transform 0.15s; }
  .add-form button:hover { background: #79c0ff; transform: translateY(-1px); }
  .add-form button:disabled { opacity: 0.5; cursor: default; transform: none; }
  .add-form .status { font-size: 12px; color: var(--text-mute); flex-basis: 100%; margin-top: 4px; }
  .add-form .status.ok { color: var(--green); }
  .add-form .status.err { color: var(--red); }
  .form-hint { font-size: 11px; color: var(--text-mute); flex-basis: 100%; line-height: 1.5; margin-top: 4px; }
  .form-hint code { background: var(--bg-elev); padding: 1px 4px; border-radius: 3px; font-size: 10px; color: var(--text-dim); }
  .form-hint b { color: var(--text-dim); font-weight: 500; }

  /* Meetings grid */
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(380px, 1fr)); gap: 14px; align-items: start; }
  .meeting { background: var(--bg-card); border: 1px solid var(--border); border-radius: 12px; padding: 22px 24px; text-decoration: none; color: inherit; transition: transform 0.15s, border-color 0.15s, background 0.15s; display: flex; flex-direction: column; gap: 14px; position: relative; overflow: hidden; cursor: pointer; }
  .meeting:hover { border-color: var(--accent); transform: translateY(-2px); background: #1a2030; }
  .meeting.ended { opacity: 0.7; }
  .meeting.ended:hover { border-color: var(--amber); }
  .head { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; }
  .title { font-size: 18px; font-weight: 600; letter-spacing: -0.01em; word-break: break-word; flex: 1; min-width: 0; }
  .title.none { color: var(--text-mute); font-weight: 400; font-style: italic; }
  .pill { display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 6px; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; flex-shrink: 0; border: 1px solid transparent; }
  .pill.live { background: rgba(63,185,80,0.12); color: var(--green); border-color: rgba(63,185,80,0.3); }
  .pill.ended { background: rgba(210,153,34,0.12); color: var(--amber); border-color: rgba(210,153,34,0.3); }
  .dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
  .pill.live .dot { animation: pulse 2s infinite; }
  @keyframes pulse { 0% { box-shadow: 0 0 0 0 rgba(63,185,80,0.5); } 70% { box-shadow: 0 0 0 6px rgba(63,185,80,0); } 100% { box-shadow: 0 0 0 0 rgba(63,185,80,0); } }

  .bot-row { display: flex; align-items: center; gap: 10px; padding-top: 10px; border-top: 1px solid var(--border); }
  .bot-avatar { width: 28px; height: 28px; border-radius: 50%; background: linear-gradient(135deg, #5e7bff 0%, #a855f7 100%); display: flex; align-items: center; justify-content: center; font-size: 11px; font-weight: 600; color: white; }
  .bot-name { font-size: 13px; color: var(--text-dim); }

  .participants-row { display: flex; align-items: center; gap: 6px; font-size: 13px; color: var(--text-dim); flex-wrap: wrap; font-variant-numeric: tabular-nums; }
  .pp-cur { color: var(--green); font-weight: 700; font-size: 15px; letter-spacing: -0.01em; }
  .pp-cur-pct { color: var(--accent); font-weight: 500; font-size: 12px; }
  .pp-peak { color: var(--text); font-weight: 600; }
  .pp-mute { color: var(--text-mute); font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; }
  .pp-sep { color: var(--border); margin: 0 2px; }
  .pp-peakat { color: var(--text-mute); font-size: 11px; }
  .pp-source { margin-left: auto; font-size: 10px; padding: 2px 6px; border-radius: 4px; background: rgba(63,185,80,0.12); color: var(--green); text-transform: uppercase; letter-spacing: 0.05em; font-weight: 600; }
  .pp-source.dim { background: var(--gray-bg, rgba(139,148,158,0.12)); color: var(--text-mute); }

  /* Stats strip on each card */
  .reports-strip { background: var(--bg-elev); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; font-size: 12px; }
  .rep-title { font-weight: 600; margin-bottom: 5px; }
  .rep-row { display: flex; align-items: center; gap: 8px; padding: 3px 0; }
  .rep-kind { flex: 1; color: var(--text-dim); }
  .rep-link { color: var(--accent); cursor: pointer; white-space: nowrap; }
  .rep-note { color: var(--text-mute); font-size: 11px; }
  .stats-strip { display: flex; gap: 6px; flex-wrap: wrap; padding-top: 8px; border-top: 1px solid var(--border); }
  .stat-chip { display: inline-flex; align-items: center; gap: 5px; padding: 3px 9px; background: var(--bg-elev); border: 1px solid var(--border); border-radius: 5px; font-size: 11px; color: var(--text-mute); text-transform: uppercase; letter-spacing: 0.04em; font-weight: 500; }
  .stat-chip .chip-v { color: var(--text); font-weight: 600; font-variant-numeric: tabular-nums; text-transform: none; letter-spacing: normal; font-size: 12px; }
  .stat-chip.answered-chip { border-color: rgba(63,185,80,0.3); }
  .stat-chip.answered-chip .chip-v { color: var(--green); }
  .stat-chip.skipped-chip { border-color: rgba(248,81,73,0.3); }
  .stat-chip.skipped-chip .chip-v { color: var(--red); }
  .stat-chip.forced-chip { border-color: rgba(88,166,255,0.3); }
  .stat-chip.forced-chip .chip-v { color: var(--accent); }
  .stat-chip.pending-chip { border-color: rgba(210,153,34,0.3); }
  .stat-chip.pending-chip .chip-v { color: var(--amber); }
  .micro-stats { font-size: 12px; color: var(--text-mute); display: flex; gap: 8px; flex-wrap: wrap; }
  .micro-stats b { color: var(--text-dim); font-weight: 600; }
  .micro-stats .neg b { color: var(--red); }
  .repeat-row { font-size: 12px; color: var(--text-dim); padding-top: 8px; border-top: 1px solid var(--border); line-height: 1.5; }
  .repeat-row .pp-mute { margin-right: 4px; }

  /* CSAT block on cards */
  .csat-block { padding: 8px 12px; border-radius: 8px; cursor: pointer; transition: background 0.15s; }
  .csat-block.configurable { background: var(--bg-elev); border: 1px dashed var(--border); display: flex; align-items: center; gap: 8px; }
  .csat-block.configurable:hover { border-color: var(--accent); background: rgba(88,166,255,0.06); }
  .csat-block.pending { background: rgba(210,153,34,0.06); border: 1px solid rgba(210,153,34,0.25); }
  .csat-block.pending:hover { background: rgba(210,153,34,0.12); }
  .csat-block.done { background: rgba(63,185,80,0.08); border: 1px solid rgba(63,185,80,0.25); cursor: default; }
  .csat-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .csat-label { font-size: 10px; color: var(--text-mute); text-transform: uppercase; letter-spacing: 0.08em; font-weight: 600; }
  .csat-score { font-size: 20px; font-weight: 700; color: var(--green); font-variant-numeric: tabular-nums; letter-spacing: -0.01em; }
  .csat-out { font-size: 12px; color: var(--text-mute); font-weight: 500; margin-left: 1px; }
  .csat-resp { font-size: 11px; color: var(--text-mute); margin-left: auto; }
  .csat-dist { font-size: 11px; color: var(--text-mute); font-family: 'SF Mono', Menlo, monospace; margin-top: 4px; }
  .csat-cfg { font-size: 12px; color: var(--text-dim); }
  .csat-stage { font-size: 11px; color: var(--amber); margin-left: auto; text-transform: uppercase; letter-spacing: 0.04em; }
  .csat-cta { font-size: 12px; color: var(--text-mute); }
  .csat-block.configurable:hover .csat-cta { color: var(--accent); }

  .origin { font-size: 11px; color: var(--text-mute); font-family: 'SF Mono', Menlo, monospace; word-break: break-all; }
  .arrow { position: absolute; right: 22px; bottom: 18px; color: var(--text-mute); font-size: 16px; transition: transform 0.15s, color 0.15s; }
  .meeting:hover .arrow { color: var(--accent); transform: translate(3px, -3px); }

  .empty-card { background: var(--bg-card); border: 1px dashed var(--border); border-radius: 12px; padding: 60px 28px; color: var(--text-mute); font-size: 14px; text-align: center; }
  .empty-icon { font-size: 32px; margin-bottom: 12px; opacity: 0.4; }

  /* Upcoming meetings panel */
  .upcoming-section { margin-bottom: 32px; }
  .upcoming-head { display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; margin-bottom: 14px; flex-wrap: wrap; }
  .upcoming-title { font-size: 18px; font-weight: 600; letter-spacing: -0.01em; margin: 0; }
  .upcoming-meta { font-size: 12px; color: var(--text-mute); margin-top: 4px; }
  .upcoming-meta.refreshing { color: var(--amber); }
  .upcoming-meta.errored { color: var(--red); }
  .upcoming-controls { display: flex; gap: 8px; align-items: center; }
  .upcoming-controls select, .upcoming-controls button { background: var(--bg-card); color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 6px 12px; font: 12px 'Inter', sans-serif; cursor: pointer; }
  .upcoming-controls select { padding-right: 24px; }
  .upcoming-controls button:hover { border-color: var(--accent); }
  .upcoming-controls button:disabled { opacity: 0.5; cursor: default; }
  .upcoming-list { background: var(--bg-card); border: 1px solid var(--border); border-radius: 12px; }
  .upcoming-row { display: grid; grid-template-columns: 28px minmax(140px,1fr) 150px 110px 110px minmax(310px,auto); align-items: center; gap: 12px; padding: 12px 16px; border-bottom: 1px solid var(--border); font-size: 13px; }
  .upcoming-row:last-child { border-bottom: none; }
  .upcoming-row:hover { background: rgba(88,166,255,0.04); }
  .upcoming-row:has(.playback-settings[open]) { position: relative; z-index: 2; }
  .upcoming-row .type-icon { font-size: 14px; text-align: center; opacity: 0.8; }
  .upcoming-row .topic { font-weight: 500; color: var(--text); word-break: break-word; min-width: 0; line-height: 1.4; }
  .upcoming-row .topic .typetag { font-size: 9px; color: var(--text-mute); margin-left: 8px; text-transform: uppercase; letter-spacing: 0.05em; }
  .upcoming-row .topic-host { font-size: 11px; color: var(--text-mute); margin-top: 2px; font-weight: 400; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .upcoming-row .when { color: var(--text-dim); font-variant-numeric: tabular-nums; }
  .upcoming-row .when .relative { color: var(--accent); font-weight: 500; }
  .upcoming-row .when .soon { color: var(--amber); }
  .upcoming-row .when .now { color: var(--green); font-weight: 600; }
  .upcoming-row .host { color: var(--text-mute); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .upcoming-row .capacity { display: flex; flex-direction: column; gap: 2px; font-size: 11px; line-height: 1.3; }
  .upcoming-row .cap-label { color: var(--text-mute); text-transform: uppercase; letter-spacing: 0.05em; font-size: 9px; }
  .upcoming-row .cap-value { color: var(--text); font-variant-numeric: tabular-nums; font-weight: 500; }
  .upcoming-row .cap-value .cur { color: var(--text); font-weight: 700; font-size: 13px; }
  .upcoming-row .cap-value .max { color: var(--text-dim); }
  .upcoming-row .cap-value.full .cur { color: var(--red); }
  .upcoming-row .cap-value.near .cur { color: var(--amber); }
  .upcoming-row .cap-value.unset .cur { color: var(--text-mute); font-style: italic; font-weight: 400; }
  .upcoming-row .cap-bar { height: 3px; background: var(--bg-elev); border-radius: 2px; overflow: hidden; }
  .upcoming-row .cap-bar-fill { height: 100%; background: var(--green); border-radius: 2px; transition: width 0.2s; }
  .upcoming-row .cap-bar-fill.near { background: var(--amber); }
  .upcoming-row .cap-bar-fill.full { background: var(--red); }
  .upcoming-row .add-btn { background: var(--bg-elev); color: var(--accent); border: 1px solid var(--blue-border); padding: 6px 12px; border-radius: 6px; cursor: pointer; font: 12px 'Inter', sans-serif; transition: background 0.15s, color 0.15s; }
  .upcoming-row .add-btn:hover { background: var(--accent); color: white; }
  .upcoming-row .add-btn:disabled { opacity: 0.4; cursor: default; }
  .upcoming-row .add-btn.active { background: rgba(63,185,80,0.12); color: var(--green); border-color: rgba(63,185,80,0.3); }
  .past-head { display:flex;justify-content:space-between;align-items:flex-start;gap:12px;margin:0 0 12px; }
  .past-controls { display:flex;gap:8px;flex-wrap:wrap;justify-content:flex-end; }
  .past-controls select,.past-controls button,.past-pagination button { padding:7px 10px;border:1px solid var(--border);border-radius:7px;background:var(--bg-elev);color:var(--text);font:12px 'Inter',sans-serif; }
  .past-controls button { cursor:pointer; }
  .past-controls button:disabled,.past-pagination button:disabled { opacity:.5;cursor:default; }
  .past-coverage { color:var(--text-dim);font-size:11px;line-height:1.4;margin-top:3px;max-width:700px; }
  .past-list { display:flex;flex-direction:column;gap:6px; }
  .past-card { background:var(--bg-card);border:1px solid var(--border);border-radius:9px;padding:10px 14px;display:flex;flex-direction:column;gap:7px;min-width:0; }
  .past-card:hover { border-color:var(--blue-border); }
  .past-card-head { display:flex;justify-content:space-between;align-items:flex-start;gap:12px; }
  .past-topic { min-width:0;font-size:13px;font-weight:500;line-height:1.35;word-break:break-word; }
  .past-type { display:inline;color:var(--text-mute);font-size:10px;font-weight:500;margin-right:7px; }
  .past-subtitle { color:var(--text-dim);font-size:11px;line-height:1.4; }
  .past-status { font-size:10px;font-weight:600;white-space:nowrap;padding:5px 8px;border:1px solid var(--border);border-radius:6px; }
  .past-status.joined { color:var(--green);border-color:rgba(63,185,80,.3);background:rgba(63,185,80,.08); }.past-status.not_joined { color:var(--text-dim); }.past-status.attempted,.past-status.failed,.past-status.unknown { color:var(--amber);border-color:rgba(210,153,34,.3); }
  .past-card .stats-strip { padding-top:6px;gap:4px;flex-wrap:wrap;border-top:1px dashed var(--border); }
  .past-card .stats-strip .stat-chip { font-size:10px;padding:1px 6px; }
  .past-card .reports-strip { display:flex;flex-direction:column;gap:7px;padding:10px 0 0;margin-top:2px;border:0;border-top:1px solid var(--border);border-radius:0;background:transparent; }
  .past-card .rep-title { font-size:10px;text-transform:uppercase;letter-spacing:.05em;color:var(--text-mute);font-weight:600; }
  .past-card .rep-row { display:flex;align-items:center;gap:8px;flex-wrap:wrap; }
  .past-card .rep-kind { font-size:12px;color:var(--text-dim);min-width:200px; }
  .past-card .rep-kind b { color:var(--text); }
  .past-card .rep-note { color:var(--text-mute);font-size:10px; }
  .past-card .rep-link { display:inline-flex;align-items:center;gap:5px;font-size:11px;font-weight:600;padding:3px 10px;border-radius:6px;cursor:pointer;border:1px solid transparent;text-decoration:none; }
  .past-card .rep-link.csv { background:rgba(63,185,80,.12);color:var(--green);border-color:rgba(63,185,80,.3); }
  .past-card .rep-link.zoom { background:rgba(88,166,255,.1);color:var(--accent);border-color:rgba(88,166,255,.3); }
  .past-pagination { display:flex;align-items:center;justify-content:flex-end;gap:8px;margin-top:10px;color:var(--text-dim);font-size:11px; }
  .past-empty { padding:24px;color:var(--text-dim);font-size:12px;text-align:center; }
  .upcoming-actions { display: flex; align-items: center; justify-content: flex-end; gap: 8px; min-width: 0; }
  .upcoming-actions .profile-choice { margin: 0; min-width: 0; }
  .upcoming-actions .profile-choice select { margin: 0; width: 180px; }
  .upcoming-actions .add-btn { white-space: nowrap; }
  .upcoming-join-error { grid-column:2 / -1;color:var(--red);font-size:11px;line-height:1.4; }
  .upcoming-empty { padding: 36px; text-align: center; color: var(--text-mute); font-size: 13px; }
  .availability-controls { display:flex;gap:8px;align-items:center;flex-wrap:wrap; }
  .availability-controls select,.availability-controls button { background:var(--bg-card);color:var(--text);border:1px solid var(--border);border-radius:6px;padding:6px 10px;font:12px 'Inter',sans-serif; }
  .availability-controls button { cursor:pointer; }
  .availability-account { margin-bottom:12px;background:var(--bg-card);border:1px solid var(--border);border-radius:10px;overflow:hidden; }
  .availability-account-head { display:grid;grid-template-columns:minmax(180px,1fr) 160px 210px;gap:12px;padding:13px 16px;border-bottom:1px solid var(--border);align-items:center; }
  .availability-name { font-size:13px;font-weight:600;line-height:1.35; }
  .availability-email,.availability-detail { font-size:11px;color:var(--text-mute);margin-top:2px; }
  .availability-type { font-size:12px;color:var(--text-dim); }
  .availability-slots { display:flex;flex-direction:column; }
  .availability-slot { display:grid;grid-template-columns:130px 1fr 100px;gap:12px;padding:10px 16px;border-top:1px solid var(--border);font-size:12px;align-items:center; }
  .availability-slot:first-child { border-top:0; }
  .availability-slot-date { color:var(--text-dim);font-weight:500; }
  .availability-slot-time { color:var(--green);font-variant-numeric:tabular-nums;font-weight:600; }
  .availability-slot-duration { color:var(--text-mute);text-align:right; }
  .availability-warning { padding:13px 16px;color:var(--amber);font-size:12px;line-height:1.45; }
  .grid-section-title { font-size: 18px; font-weight: 600; letter-spacing: -0.01em; margin: 0 0 14px; }

  /* Tabs */
  .tabs { display: flex; gap: 0; border-bottom: 1px solid var(--border); margin-bottom: 22px; }
  .tab { background: transparent; border: none; color: var(--text-mute); padding: 12px 22px 14px; font: 500 14px 'Inter', sans-serif; cursor: pointer; border-bottom: 2px solid transparent; margin-bottom: -1px; transition: color 0.15s, border-color 0.15s; display: flex; align-items: center; gap: 8px; }
  .tab:hover { color: var(--text); }
  .tab.active { color: var(--text); border-bottom-color: var(--accent); }
  .tab-count { background: var(--bg-card); color: var(--text-mute); padding: 1px 8px; border-radius: 9999px; font-size: 11px; font-weight: 600; font-variant-numeric: tabular-nums; }
  .tab.active .tab-count { background: var(--accent); color: white; }
  .tab-count.live { background: rgba(63,185,80,0.15); color: var(--green); }
  .tab.active .tab-count.live { background: var(--green); color: white; }
  .tab-panel { animation: tabFade 0.15s ease; }
  @keyframes tabFade { from { opacity: 0; transform: translateY(2px); } to { opacity: 1; transform: none; } }
  @media (max-width: 1000px) {
    .upcoming-row { grid-template-columns: 28px minmax(0,1fr) minmax(290px,auto); }
    .upcoming-row .when, .upcoming-row .capacity, .upcoming-row .host { display: none; }
  }
  @media (max-width: 620px) {
    .upcoming-row { grid-template-columns: 28px minmax(0,1fr); }
    .upcoming-actions { grid-column: 2; justify-content: flex-start; flex-wrap: wrap; }
    .upcoming-actions .profile-choice select { width: min(52vw,190px); }
    .past-head { display:block; }.past-controls { justify-content:flex-start;margin-top:10px; }
    .past-card { padding:10px 14px; }
  }
</style><link rel="stylesheet" href="/profile-assets/profiles.css">
</head><body>
<div class="wrap">
  <h1>Om Asnani AI · live meetings</h1>
  <div class="add-form">
    <label for="browserEngine">Joining browser:</label>
    <select id="browserEngine" style="background:var(--bg-elev);color:var(--text);border:1px solid var(--border);border-radius:8px;padding:9px">
      <option value="cloak">CloakBrowser</option>
      <option value="stock">Chrome / Playwright</option>
    </select>
    <span id="browserSaveStatus" role="status">Applies to new bots. Stop and re-add to switch a running bot.</span>
  </div>
  <div class="subtitle" id="runtimeStatus">CloakBrowser · checking configuration…</div>
  <div class="status err" id="joinReadinessNotice" role="status" hidden></div>
  <div class="subtitle" id="subtitle">loading…</div>

  <form class="add-form" id="addForm" onsubmit="return false">
    <label>+ Add meeting:</label>
    <input type="text" id="urlInput" placeholder="paste Zoom meeting URL or just the ID (e.g. https://zoom.us/j/89168839177 or 89168839177)">
    <select id="manualProfile" aria-label="Webinar profile for pasted meeting"><option value="">Select webinar profile…</option></select><input id="playbackStartTime" type="text" aria-label="Actual recording playback start, ISO date and time with timezone" placeholder="Playback start, e.g. 2026-09-19T10:00:00+05:30"><button id="addBtn" type="submit" disabled>Join</button>
    <div class="form-hint">For recording reruns, enter the actual time playback began, including timezone. Current-topic questions use this time to locate the previous two minutes. Leave blank for live events.</div>
    <div class="form-hint">The bot fetches a panelist join token automatically via your S2S OAuth app — no need for <code>?tk=…</code> in the URL. Works for <b>webinars on your Zoom account</b>; regular meetings without panelists aren't supported.</div>
    <div class="status" id="addStatus"></div>
  </form>

  <nav class="tabs">
    <button class="tab" data-tab="upcoming" id="tabUpcoming">Upcoming <span class="tab-count" id="cntUpcoming">0</span></button>
    <button class="tab active" data-tab="live" id="tabLive">Live <span class="tab-count live" id="cntLive">0</span></button>
    <button class="tab" data-tab="past" id="tabPast">Past <span class="tab-count" id="cntPast">0</span></button>
    <button class="tab" data-tab="availability" id="tabAvailability">Free Slots</button>
    <button class="tab" data-tab="profiles" id="tabProfiles">Webinar Profile</button>
  </nav>

  <!-- PROFILE_PANEL -->
  <section class="tab-panel" id="panelUpcoming" hidden>
    <div class="upcoming-head">
      <div>
        <div class="upcoming-meta" id="upcomingMeta">loading…</div>
      </div>
      <div class="upcoming-controls">
        <select id="upcomingWindow">
          <option value="1d">Next 24h</option>
          <option value="7d" selected>Next 7 days</option>
          <option value="all">All upcoming</option>
        </select>
        <button id="upcomingRefresh">↻ Refresh from Zoom</button>
      </div>
    </div>
    <div id="upcomingTable"></div>
  </section>

  <section class="tab-panel" id="panelAvailability" hidden>
    <div class="upcoming-head"><div><h2 class="upcoming-title">Free Slots</h2><div class="upcoming-meta" id="availabilityMeta">Loading Zoom account availability…</div></div><div class="availability-controls"><label for="availabilityHours" class="upcoming-meta">Hours</label><select id="availabilityHours" aria-label="Hours to check"><option value="00:00|24:00" selected>Full day</option><option value="09:00|21:00">9:00 AM–9:00 PM IST</option></select><button id="availabilityRefresh" type="button">↻ Refresh</button></div></div>
    <div id="availabilityCoverage" class="past-coverage" role="status"></div>
    <div id="availabilityList" aria-live="polite"></div>
  </section>

  <section class="tab-panel" id="panelLive">
    <div id="gridLive" class="grid"></div>
    <div id="liveEmpty" class="empty-card" style="display:none">
      <div class="empty-icon">◌</div>
      No meetings currently live. Spawn one from the <a onclick="switchTab('upcoming')" style="color:var(--accent);cursor:pointer">Upcoming</a> tab or paste a URL.
    </div>
  </section>

  <section class="tab-panel" id="panelPast" hidden>
    <div class="past-head"><div><div id="pastMeta" class="upcoming-meta">Loading completed sessions…</div><div id="pastCoverage" class="past-coverage" role="status"></div></div><div class="past-controls"><select id="pastWindow" aria-label="Past date range"><option value="yesterday">Yesterday</option><option value="24h">Last 24 hours</option><option value="7d" selected>Last 7 days</option><option value="14d">Last 14 days</option><option value="30d">Last 30 days</option><option value="45d">Last 45 days</option><option value="60d">Last 60 days</option><option value="90d">Last 90 days</option></select><select id="pastBotFilter" aria-label="Bot status"><option value="all">All bot statuses</option><option value="joined">Bot joined</option><option value="not_joined">Did not join</option><option value="review">Needs review</option></select><button id="pastRefresh" type="button">↻ Refresh from Zoom</button></div></div>
    <div id="pastTable" class="past-list"></div><div id="pastPagination" class="past-pagination"></div>
  </section>
</div>
<script>
const grid = document.getElementById('grid');
const subtitle = document.getElementById('subtitle');
const addForm = document.getElementById('addForm');
const urlInput = document.getElementById('urlInput');
const addBtn = document.getElementById('addBtn');
const addStatus = document.getElementById('addStatus');

function initials(s){return (s||'?').trim().split(/\\s+/).slice(0,2).map(w=>w[0]||'').join('').toUpperCase()||'?';}
function escape(s){return String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
function fmtCount(n){if(n==null) return '—'; if(n>=1000) return (n/1000).toFixed(n>=10000?0:1).replace(/\\.0$/,'')+'K'; return String(n);}
function fmtOffset(ms){const t=Math.max(0,Math.floor(ms/1000));const h=Math.floor(t/3600);const m=Math.floor((t%3600)/60); if(h&&m) return h+'h'+m+'m'; if(h) return h+'h'; return m+'m';}
function elapsedSince(ts){if(!ts) return ''; const min=Math.round((Date.now()-ts)/60000); if(min<1) return 'just now'; if(min<60) return min+'m ago'; const h=Math.floor(min/60); return h+'h'+(min%60)+'m ago';}

function renderCard(m) {
  const isLive = m.status === 'live';
  const isEnded = m.status === 'ended';
  const t0 = m.joined_at || 0;
  const href = isLive ? ('/bot/' + encodeURIComponent(m.meeting_id) + '/dashboard') : ('/meeting/' + encodeURIComponent(m.meeting_id));
  const engineLabel = {cloak:'CloakBrowser',stock:'Chrome / Playwright'}[m.browser_engine];
  const sub = (isLive ? 'LIVE · monitoring chat' : ('ended ' + elapsedSince(m.ended_at || m.last_seen_at))) + (engineLabel ? ' · ' + engineLabel : '');
  const pillCls = isLive ? 'live' : 'ended';
  const pillLabel = isLive ? 'Live' : 'Ended';

  // Prefer webhook-based counters when available
  const hasWebhook = m.webhook_participants_peak != null && m.webhook_participants_peak > 0;
  const cur  = hasWebhook ? m.webhook_participants_current : m.participants_current;
  const peak = hasWebhook ? m.webhook_participants_peak    : m.participants_peak;
  const peakAtTs = hasWebhook ? m.webhook_participants_peak_at : m.participants_peak_at;
  const peakOffsetMs = peakAtTs ? (peakAtTs - (hasWebhook ? Math.min(m.webhook_anchor_ts || t0, t0) : t0)) : null;
  const livePct = (cur != null && peak) ? Math.round(cur / peak * 100) + '%' : null;
  const sourceTag = hasWebhook ? '<span class="pp-source">webhook</span>' : '<span class="pp-source dim">bot-only</span>';

  // Duration: ended - joined (live = now - joined)
  const endTs = m.ended_at || (isLive ? Date.now() : m.last_seen_at);
  const durationMs = (endTs && t0) ? Math.max(0, endTs - t0) : null;

  // Stats from events.jsonl
  const s = m.stats || {};
  const totalAnswered = s.answered_total || 0;
  const repeatRow = (s.repeat_questions && s.repeat_questions.length > 0)
    ? s.repeat_questions.slice(0, 2).map(q => '"' + escape(q.text.slice(0, 36)) + '" (' + q.count + ')').join(' · ')
    : null;

  return \`
    <a class="meeting \${isEnded ? 'ended' : ''}" href="\${href}">
      <div class="head">
        <div class="title \${m.meeting_title ? '' : 'none'}">\${m.meeting_title ? escape(m.meeting_title) : 'Meeting ' + escape(m.meeting_id)}</div>
        <span class="pill \${pillCls}"><span class="dot"></span>\${pillLabel}</span>
      </div>
      <div class="bot-row">
        <div class="bot-avatar">\${escape(initials(m.bot_name||'Om Asnani AI'))}</div>
        <div class="bot-name">\${escape(m.bot_name||'Om Asnani AI')} · \${escape(sub)}\${durationMs ? ' · ' + fmtOffset(durationMs) : ''}</div>
      </div>
      <div class="participants-row">
        👥 <span class="pp-cur">\${fmtCount(cur)}</span>\${livePct ? ' <span class="pp-cur-pct">('+livePct+')</span>' : ''}
        <span class="pp-mute">live</span>
        \${peak ? \`<span class="pp-sep">·</span><span class="pp-mute">peak</span> <span class="pp-peak">\${fmtCount(peak)}</span> \${peakOffsetMs!=null ? '<span class="pp-peakat">@ +'+fmtOffset(peakOffsetMs)+'</span>' : ''}\` : ''}
        \${sourceTag}
      </div>
      <div class="stats-strip">
        <span class="stat-chip"><span class="chip-v">\${s.chat_messages || 0}</span> chat msgs</span>
        <span class="stat-chip answered-chip"><span class="chip-v">\${totalAnswered}</span> answered</span>
        <span class="stat-chip skipped-chip"><span class="chip-v">\${s.skipped || 0}</span> skipped</span>
        \${s.forced > 0 ? '<span class="stat-chip forced-chip"><span class="chip-v">' + s.forced + '</span> forced</span>' : ''}
        \${s.pending > 0 ? '<span class="stat-chip pending-chip"><span class="chip-v">' + s.pending + '</span> pending</span>' : ''}
      </div>
      <div class="micro-stats">
        \${s.avg_message_words ? '<span>avg msg: <b>' + s.avg_message_words + '</b> words</span>' : ''}
        \${s.negative_markers > 0 ? '<span class="neg">· <b>' + s.negative_markers + '</b> negative marker' + (s.negative_markers > 1 ? 's' : '') + '</span>' : ''}
      </div>
      \${repeatRow ? '<div class="repeat-row"><span class="pp-mute">repeated Qs:</span> ' + repeatRow + '</div>' : ''}
      \${renderReports(m, isEnded)}
      \${renderCsatBlock(m, isLive, isEnded)}
      <div class="origin">\${isLive ? 'secure bot gateway' : 'meeting #' + escape(m.meeting_id)}</div>
      <div class="arrow">→</div>
    </a>\`;
}

function renderReports(m, isEnded) {
  if (!isEnded) return '';
  const report = m.report_meta;
  if (!report?.ok) return '<div class="reports-strip"><div class="rep-title">📄 Reports</div><div class="rep-kind">' + (report?.reason ? 'Unavailable — ' + escape(report.reason) : 'Fetching report data…') + '</div></div>';
  const id = encodeURIComponent(m.meeting_id);
  const zoom = report.zoom_url ? '<span class="rep-link" onclick="event.preventDefault();event.stopPropagation();window.open(&quot;' + escape(report.zoom_url) + '&quot;,&quot;_blank&quot;)">↗ Zoom</span>' : '';
  const attendees = report.attendee_sessions == null ? '—' : report.attendee_sessions.toLocaleString() + ' join sessions';
  const registrants = report.registrants_total == null ? '—' : report.registrants_total.toLocaleString();
  return '<div class="reports-strip"><div class="rep-title">📄 Reports</div>' +
    '<div class="rep-row"><span class="rep-kind">Attendees · <b>' + attendees + '</b> <span class="rep-note">CSV = unique people</span></span><span class="rep-link" onclick="event.preventDefault();event.stopPropagation();window.location=&quot;/api/meeting/' + id + '/attendees.csv&quot;">⬇ CSV</span>' + zoom + '</div>' +
    '<div class="rep-row"><span class="rep-kind">Registrants · <b>' + registrants + '</b></span><span class="rep-link" onclick="event.preventDefault();event.stopPropagation();window.location=&quot;/api/meeting/' + id + '/registrants.csv&quot;">⬇ CSV</span>' + zoom + '</div></div>';
}

function renderCsatBlock(m, isLive, isEnded) {
  // Three states:
  //   1. Has results -> show CSAT score + distribution
  //   2. Has config (live, awaiting fire) -> show "scheduled @ +Xm"
  //   3. No config -> small "Configure CSAT" button (live only; ended w/o results is too late to configure)
  if (m.csat_results) {
    const r = m.csat_results;
    const dist = r.distribution || {};
    const distStr = Object.keys(dist).sort((a,b)=>Number(a)-Number(b)).map(k => k + ':' + dist[k]).join(' · ');
    return \`<div class="csat-block done">
      <div class="csat-head"><span class="csat-label">CSAT</span><span class="csat-score">\${r.score != null ? r.score : '—'}<span class="csat-out">/10</span></span><span class="csat-resp">\${r.response_count || 0} response\${r.response_count === 1 ? '' : 's'}</span></div>
      \${distStr ? '<div class="csat-dist">' + escape(distStr) + '</div>' : ''}
    </div>\`;
  }
  if (m.csat_config) {
    const cfg = m.csat_config;
    const st = m.csat_state || {};
    let stage = 'scheduled';
    if (st.shared) stage = 'shared — waiting for results';
    else if (st.ended) stage = 'ended — about to share';
    else if (st.launched) stage = 'live — collecting';
    return \`<div class="csat-block pending" onclick="event.preventDefault();event.stopPropagation();editCsatConfig('\${escape(m.meeting_id)}',\${JSON.stringify(cfg).replace(/"/g,'&quot;')})">
      <div class="csat-head"><span class="csat-label">CSAT</span><span class="csat-cfg">\${escape(cfg.poll_name)} @ +\${cfg.launch_offset_min}m</span><span class="csat-stage">\${stage}</span></div>
    </div>\`;
  }
  if (isLive) {
    return \`<div class="csat-block configurable" onclick="event.preventDefault();event.stopPropagation();editCsatConfig('\${escape(m.meeting_id)}',null)">
      <span class="csat-label">CSAT</span><span class="csat-cta">⚙ Configure auto-poll</span>
    </div>\`;
  }
  return '';
}

async function editCsatConfig(meetingId, existing) {
  // Three sequential prompts. Browser prompt() is ugly but contained and
  // works without building a real modal. Easy to upgrade later.
  const cur = existing || {};
  const name = prompt(
    'CSAT poll name (must match the poll title you created in Zoom Web Portal):',
    cur.poll_name || 'CSAT'
  );
  if (!name) return;
  const launch = prompt(
    'Launch the poll how many minutes after bot joins the meeting?',
    cur.launch_offset_min != null ? String(cur.launch_offset_min) : '90'
  );
  if (launch === null) return;
  const dur = prompt(
    'How long to keep the poll open (minutes)?',
    cur.duration_min != null ? String(cur.duration_min) : '2'
  );
  if (dur === null) return;
  try {
    const r = await fetch('/api/meeting/' + encodeURIComponent(meetingId) + '/csat-config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        poll_name: name,
        launch_offset_min: parseFloat(launch),
        duration_min: parseFloat(dur),
      }),
    });
    if (!r.ok) {
      const e = await r.json().catch(() => ({}));
      alert('Failed: ' + (e.error || r.status));
      return;
    }
    setTimeout(refresh, 500);
  } catch (e) {
    alert('Failed: ' + e.message);
  }
}

const browserSelector = document.getElementById('browserEngine');
let savingBrowser = false;
let joinReadiness = null;
function browserJoinReady() { return browserSelector.value !== 'cloak' || joinReadiness?.ok === true; }
function browserJoinExplanation() {
  const reason = String(joinReadiness?.reason || 'the browser launch check has not passed');
  const detail = reason.includes('launchPersistentContext') ? 'CloakBrowser failed to start before Zoom opened.' : reason.slice(0, 140);
  return detail + ' Open Install-Cloak-Service.command from this project in Finder once, then reload the dashboard. No webinar join was attempted.';
}
browserSelector.addEventListener('change', async () => {
  savingBrowser = true;
  browserSelector.disabled = true;
  const status = document.getElementById('browserSaveStatus');
  status.textContent = 'Saving…';
  try {
    const response = await fetch('/api/browser', {
      method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({engine:browserSelector.value}),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Could not save browser');
    status.textContent = 'Saved. New bots will use ' + result.browser + '.';
  } catch (error) { status.textContent = error.message; }
  finally { savingBrowser = false; browserSelector.disabled = false; refresh(); }
});

async function refresh() {
  try {
    const wasJoinReady = browserJoinReady();
    const runtimeResponse = await fetch('/api/runtime', {cache: 'no-store'});
    const runtime = await runtimeResponse.json();
    if (!savingBrowser) browserSelector.value = runtime.engine;
    joinReadiness = runtime.joinReadiness || null;
    document.getElementById('runtimeStatus').textContent = runtime.browser + ' · ' +
      (runtime.llmCheck && !runtime.llmCheck.ok ? 'Last AI test failed: ' + runtime.llmCheck.message :
       !runtime.aiKeyConfigured ? 'AI replies unavailable: configure OPENROUTER_API_KEY in .env' :
       runtime.answersEnabled ? 'AI replies enabled' : 'AI replies paused in configuration') +
      ' · ' + (runtime.scheduledMessagesConfigured ? 'scheduled messages configured' : 'no scheduled-message file') +
      ' · RAG ' + (runtime.ragConfigured ? 'ready' : 'not built') +
      ' · Slack ' + (runtime.slackConfigured ? 'ready' : 'not configured') +
      ' · transcript ' + (runtime.rtmsConfigured ? 'RTMS ready' : 'captions only') +
      (runtime.engine === 'cloak' ? (browserJoinReady() ? ' · browser launch check passed' : ' · bot joining unavailable: ' + (joinReadiness?.reason || 'browser launch check pending')) : '');
    const readinessNotice = document.getElementById('joinReadinessNotice');
    readinessNotice.hidden = browserJoinReady();
    readinessNotice.textContent = browserJoinReady() ? '' : 'Bot joining is unavailable in this dashboard. ' + browserJoinExplanation();
    document.getElementById('addBtn').disabled = !document.getElementById('manualProfile').value;
    document.getElementById('addBtn').textContent = browserJoinReady() ? 'Join' : 'Check readiness';
    const r = await fetch('/api/meetings', { cache: 'no-store' });
    const j = await r.json();
    const live  = j.meetings.filter(m => m.status === 'live');
    const previousAttempts = [...latestAttemptById.values()].map(m => [m.meeting_id,m.status,m.join_state,m.last_seen_at].join(':')).join('|');
    latestAttemptById.clear();
    for (const meeting of j.meetings) if (!latestAttemptById.has(String(meeting.meeting_id))) latestAttemptById.set(String(meeting.meeting_id), meeting);
    for (const id of spawnedMeetingIds) {
      const attempt = latestAttemptById.get(id);
      if (attempt && (attempt.status === 'ended' || attempt.join_state === 'failed')) spawnedMeetingIds.delete(id);
    }
    const currentAttempts = [...latestAttemptById.values()].map(m => [m.meeting_id,m.status,m.join_state,m.last_seen_at].join(':')).join('|');
    if ((previousAttempts !== currentAttempts || wasJoinReady !== browserJoinReady()) && !document.getElementById('panelUpcoming').hidden) refreshUpcoming();

    // Update tab counts
    document.getElementById('cntLive').textContent = live.length;

    // Subtitle summary
    if (j.count === 0) {
      subtitle.textContent = 'No meetings connected yet. Use the Upcoming tab or paste a URL.';
    } else {
      subtitle.textContent = live.length + ' live · completed sessions in Past';
    }

    // Live panel
    const gridLive = document.getElementById('gridLive');
    const liveEmpty = document.getElementById('liveEmpty');
    if (live.length === 0) {
      gridLive.innerHTML = '';
      liveEmpty.style.display = '';
    } else {
      liveEmpty.style.display = 'none';
      gridLive.innerHTML = live.map(renderCard).join('');
    }

  } catch (e) {
    subtitle.textContent = 'failed to load: ' + e.message;
  }
}

// Tab switching
function switchTab(name) {
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.dataset.tab === name));
  document.querySelectorAll('.tab-panel').forEach(p => p.hidden = (p.id !== 'panel' + name.charAt(0).toUpperCase() + name.slice(1)));
  try { localStorage.setItem('omasnani-tab', name); } catch {}
}
document.querySelectorAll('.tab').forEach(t => t.onclick = () => switchTab(t.dataset.tab));
// Restore last selected tab, default to "live" if nothing saved
let initialTab = 'live';
try { initialTab = localStorage.getItem('omasnani-tab') || 'live'; } catch {}
switchTab(initialTab);

addForm.addEventListener('submit', async () => {
  if (!browserJoinReady()) { addStatus.className='status err'; addStatus.textContent=browserJoinExplanation(); return; }
  const url = urlInput.value.trim();
  if (!url) return;
  addBtn.disabled = true; addBtn.textContent = 'spawning…';
  addStatus.className = 'status'; addStatus.textContent = '';
  try {
    const r = await fetch('/api/spawn', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, profile_id: document.getElementById('manualProfile').value, playback_start_time: document.getElementById('playbackStartTime').value.trim() }),
    });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || 'spawn failed');
    addStatus.className = 'status ok';
    addStatus.textContent = 'Bot process started for meeting ' + j.meeting_id + '; waiting for Zoom admission…';
    urlInput.value = '';
    setTimeout(refresh, 2000);
  } catch (e) {
    addStatus.className = 'status err';
    addStatus.textContent = e.message;
  } finally {
    addBtn.disabled = !document.getElementById('manualProfile').value; addBtn.textContent = browserJoinReady() ? 'Join' : 'Check readiness';
  }
});

refresh();
setInterval(refresh, 3000);

// ---- Upcoming meetings panel ------------------------------------------
const upcomingTable = document.getElementById('upcomingTable');
const upcomingMeta = document.getElementById('upcomingMeta');
const upcomingWindow = document.getElementById('upcomingWindow');
const upcomingRefreshBtn = document.getElementById('upcomingRefresh');
const spawnedMeetingIds = new Set();
const latestAttemptById = new Map();

function currentUpcomingAttempt(event) {
  const attempt = latestAttemptById.get(String(event.id));
  if (!attempt) return null;
  const start = Date.parse(event.start_time || '');
  const observed = Number(attempt.last_seen_at || attempt.joined_at || 0);
  // A recurring webinar ID can appear on several dates. Never carry a prior
  // occurrence's failed or joined state onto the next occurrence.
  if (Number.isFinite(start) && Number.isFinite(observed) && observed && Math.abs(observed - start) > 12 * 3600000) return null;
  return attempt;
}
function isUpcomingAttemptActive(event) {
  const attempt = currentUpcomingAttempt(event);
  return (attempt && attempt.join_state !== 'failed' && attempt.status !== 'ended') || spawnedMeetingIds.has(String(event.id));
}
function upcomingJoinError(attempt) {
  if (!attempt || attempt.join_state !== 'failed') return '';
  const raw = String(attempt.join_error || '');
  if (raw.includes('launchPersistentContext') && raw.includes('SIGABRT')) return 'Bot could not join: CloakBrowser crashed while starting Chromium, before Zoom opened.';
  if (raw.includes('launchPersistentContext')) return 'Bot could not join: CloakBrowser failed to start, before Zoom opened.';
  return 'Bot could not join. Open the attempt details for the error.';
}

function fmtAbsTime(iso) {
  if (!iso) return '—';
  try {
    const d = new Date(iso);
    const opts = { hour: '2-digit', minute: '2-digit', hour12: false, month: 'short', day: 'numeric' };
    return d.toLocaleString([], opts);
  } catch { return iso; }
}
function fmtRelTime(iso) {
  if (!iso) return '';
  const ms = new Date(iso).getTime() - Date.now();
  if (Math.abs(ms) < 60000) return 'now';
  const mins = Math.round(ms / 60000);
  if (mins < 0) {
    const m = -mins;
    if (m < 60) return m + 'm ago';
    return Math.round(m/60) + 'h ago';
  }
  if (mins < 60) return 'in ' + mins + 'm';
  const hrs = mins / 60;
  if (hrs < 24) return 'in ' + Math.round(hrs) + 'h';
  return 'in ' + Math.round(hrs/24) + 'd';
}
function timeClass(iso) {
  if (!iso) return '';
  const ms = new Date(iso).getTime() - Date.now();
  if (Math.abs(ms) < 60000) return 'now';
  if (ms > 0 && ms < 60 * 60 * 1000) return 'soon';
  return '';
}

function filterByWindow(events, window) {
  if (window === 'all') return events;
  const now = Date.now();
  const cutoff = window === '1d' ? 24*60*60*1000 : 7*24*60*60*1000;
  return events.filter(e => {
    if (!e.start_time) return true;
    const t = new Date(e.start_time).getTime();
    return t < now + cutoff;
  });
}

async function addUpcomingToBot(event, btn) {
  if (!browserJoinReady()) { alert(browserJoinExplanation()); return; }
  btn.disabled = true;
  btn.textContent = 'spawning…';
  try {
    const r = await fetch('/api/spawn', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: event.join_url || ('https://zoom.us/j/' + event.id), profile_id: profileChoice(event), title: event.topic, scheduled_start_time: event.start_time, playback_start_time: btn.closest('.upcoming-row').querySelector('[data-playback-start]')?.value.trim() || '' }),
    });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || 'spawn failed');
    spawnedMeetingIds.add(String(event.id));
    btn.classList.add('active');
    btn.textContent = '◌ Bot starting';
    setTimeout(refresh, 2000);
  } catch (e) {
    btn.disabled = false;
    btn.textContent = 'Retry';
    alert('Failed to spawn: ' + e.message);
  }
}

function renderUpcoming(data) {
  const events = data && Array.isArray(data.events) ? data.events : [];
  const window = upcomingWindow.value;
  const filtered = filterByWindow(events, window);
  // Update tab counter with the filtered (visible) count
  document.getElementById('cntUpcoming').textContent = filtered.length;

  // Update meta line
  if (data.fetching) {
    upcomingMeta.className = 'upcoming-meta refreshing';
    upcomingMeta.textContent = 'Refreshing… (this takes ~80s with rate-limiting)';
  } else if (data.errors && data.errors.length > 0) {
    upcomingMeta.className = 'upcoming-meta errored';
    upcomingMeta.textContent = data.fetched_at
      ? data.events.length + ' events · last refreshed ' + fmtRelTime(new Date(data.fetched_at).toISOString()) + ' · ' + data.errors.length + ' errors'
      : 'errored — ' + data.errors[0];
  } else if (data.fetched_at) {
    upcomingMeta.className = 'upcoming-meta';
    upcomingMeta.textContent = events.length + ' upcoming · ' + (data.user_count || 0) + ' users scanned · refreshed ' + fmtRelTime(new Date(data.fetched_at).toISOString());
  } else {
    upcomingMeta.className = 'upcoming-meta';
    upcomingMeta.textContent = 'No data yet — click "Refresh from Zoom" to fetch upcoming meetings.';
  }

  // Update refresh button state
  upcomingRefreshBtn.disabled = !!data.fetching;
  upcomingRefreshBtn.textContent = data.fetching ? 'fetching…' : '↻ Refresh from Zoom';

  // Render rows
  if (filtered.length === 0) {
    upcomingTable.innerHTML = '<div class="upcoming-list"><div class="upcoming-empty">' +
      (events.length === 0 ? 'No upcoming meetings found. Click Refresh to fetch from Zoom.'
                           : 'No meetings in this time window. Try "All upcoming".') +
      '</div></div>';
    return;
  }
  function fmtNum(n) {
    if (n == null) return '—';
    if (n >= 1000) return n.toLocaleString();
    return String(n);
  }
  function capPercent(cur, max) {
    if (cur == null || !max) return 0;
    return Math.min(100, (cur / max) * 100);
  }
  function capStateClass(cur, max) {
    if (cur == null || !max) return 'unset';
    const pct = (cur / max) * 100;
    if (pct >= 90) return 'full';
    if (pct >= 70) return 'near';
    return '';
  }

  const rows = filtered.map(e => {
    const attempt = currentUpcomingAttempt(e);
    const isLive = isUpcomingAttemptActive(e);
    const failed = attempt?.join_state === 'failed';
    const tcls = timeClass(e.start_time);
    const regCur = e.registrants_count;
    const partCap = e.participant_capacity;
    let regCell;
    if (e.type === 'webinar') {
      const valHtml = regCur != null
        ? '<span class="cur">' + fmtNum(regCur) + '</span>'
        : '<span class="cur">—</span>';
      regCell = '<div class="capacity"><div class="cap-label">Registered</div><div class="cap-value">' + valHtml + '</div></div>';
    } else {
      regCell = '<div class="capacity"><div class="cap-label">Registered</div><div class="cap-value unset"><span class="cur">n/a</span></div></div>';
    }
    // Participant limit cell
    const partHtml = partCap
      ? '<span class="cur">' + fmtNum(partCap) + '</span>'
      : '<span class="cur">—</span>';
    const partCell = '<div class="capacity"><div class="cap-label">Participant limit</div><div class="cap-value">' + partHtml + '</div></div>';

    return \`<div class="upcoming-row">
      <div class="type-icon" title="\${escape(e.type)}">\${e.type === 'webinar' ? '🎙' : '📞'}</div>
      <div class="topic">
        <div>\${escape(e.topic || 'Untitled')} <span class="typetag">\${escape(e.type)}</span></div>
        <div class="topic-host">\${escape(e.host_email || e.host_name)}</div>
      </div>
      <div class="when">
        \${e.start_time ? escape(fmtAbsTime(e.start_time)) : '<i>no start time</i>'}<br>
        \${e.start_time ? '<span class="relative ' + tcls + '">' + escape(fmtRelTime(e.start_time)) + '</span>' : ''}
      </div>
      \${regCell}
      \${partCell}
      <div class="upcoming-actions">
        \${profileControl(e)}
        <button class="add-btn \${isLive ? 'active' : ''}" disabled>\${isLive ? (attempt?.admitted_at ? '✓ Bot live' : '◌ Starting bot') : !browserJoinReady() ? 'Check readiness' : failed ? 'Retry bot' : 'Add to bot'}</button>
      </div>
      \${failed ? '<div class="upcoming-join-error" role="alert">' + escape(upcomingJoinError(attempt)) + '</div>' : ''}
    </div>\`;
  }).join('');
  upcomingTable.innerHTML = '<div class="upcoming-list">' + rows + '</div>';

  // Wire up Add buttons
  upcomingTable.querySelectorAll('.add-btn').forEach((btn, idx) => {
    btn.onclick = () => addUpcomingToBot(filtered[idx], btn);
  });
  bindProfileChoices(filtered);
}

async function refreshUpcoming() {
  try {
    const r = await fetch('/api/upcoming-meetings', { cache: 'no-store' });
    if (!r.ok) return;
    const j = await r.json();
    renderUpcoming(j);
  } catch {}
}

upcomingRefreshBtn.addEventListener('click', async () => {
  upcomingRefreshBtn.disabled = true;
  upcomingRefreshBtn.textContent = 'starting…';
  try {
    const r = await fetch('/api/upcoming-meetings/refresh', { method: 'POST' });
    const j = await r.json();
    if (!r.ok) {
      alert(j.reason || 'refresh failed');
      upcomingRefreshBtn.disabled = false;
      upcomingRefreshBtn.textContent = '↻ Refresh from Zoom';
      return;
    }
    refreshUpcoming();
  } catch (e) {
    upcomingRefreshBtn.disabled = false;
    upcomingRefreshBtn.textContent = '↻ Refresh from Zoom';
  }
});
upcomingWindow.addEventListener('change', refreshUpcoming);

refreshUpcoming();
// While fetching, poll every 5s; otherwise every 30s
setInterval(refreshUpcoming, 15000);
/* PROFILE_SCRIPT */
</script><script src="/profile-assets/past.js" defer></script><script src="/profile-assets/free-slots.js" defer></script></body></html>`;

const READONLY_DASHBOARD_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Ended meeting · Om Asnani AI</title>
<link rel="preconnect" href="https://rsms.me/"><link rel="stylesheet" href="https://rsms.me/inter/inter.css">
<style>
  :root { --bg: #0a0d12; --bg-card: #161b24; --border: #1f2733; --text: #e6edf3; --text-dim: #8b949e; --text-mute: #6e7681; --accent: #58a6ff; --green: #3fb950; --red: #f85149; --amber: #d29922; --gray-bg: rgba(139,148,158,0.12); }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: var(--bg); color: var(--text); font-family: 'Inter', -apple-system, sans-serif; -webkit-font-smoothing: antialiased; min-height: 100vh; }
  .header { background: linear-gradient(180deg, #11151c 0%, var(--bg) 100%); border-bottom: 1px solid var(--border); padding: 18px 28px; }
  .header-inner { max-width: 1200px; margin: 0 auto; display: flex; align-items: center; gap: 18px; }
  .back-link { color: var(--text-mute); text-decoration: none; font-size: 13px; padding: 6px 10px; border-radius: 6px; }
  .back-link:hover { background: var(--bg-card); color: var(--text); }
  .meta { flex: 1; }
  .archive-label { font-size: 10px; color: var(--amber); text-transform: uppercase; letter-spacing: 0.08em; font-weight: 600; }
  .title { font-size: 18px; font-weight: 600; margin-top: 2px; }
  .stats-row { display: flex; gap: 24px; flex-shrink: 0; font-size: 12px; color: var(--text-mute); }
  .stat-v { color: var(--text); font-weight: 600; font-size: 15px; font-variant-numeric: tabular-nums; }
  .report { max-width: 1200px; margin: 18px auto 0; padding: 0 28px; display: grid; grid-template-columns: repeat(5,minmax(0,1fr)); gap: 8px; }
  .report-cell { background: var(--bg-card); border: 1px solid var(--border); border-radius: 9px; padding: 12px 14px; }
  .report-label { color: var(--text-mute); font-size: 10px; text-transform: uppercase; letter-spacing: .07em; }
  .report-value { margin-top: 4px; font-size: 20px; font-weight: 650; font-variant-numeric: tabular-nums; }
  .feed { max-width: 1200px; margin: 0 auto; padding: 22px 28px 60px; }
  .card { background: var(--bg-card); border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; margin-bottom: 8px; display: grid; grid-template-columns: 36px 1fr auto; gap: 12px; align-items: start; }
  .avatar { width: 36px; height: 36px; border-radius: 50%; background: var(--gray-bg); display: flex; align-items: center; justify-content: center; font-size: 13px; font-weight: 600; color: var(--text-dim); }
  .body-head { display: flex; gap: 8px; align-items: baseline; flex-wrap: wrap; }
  .sender { font-size: 14px; font-weight: 600; }
  .ts { font-size: 11px; color: var(--text-mute); }
  .msg { font-size: 14px; line-height: 1.5; margin-top: 4px; word-break: break-word; }
  .tag { display: inline-flex; align-items: center; gap: 5px; padding: 4px 10px; border-radius: 6px; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; border: 1px solid transparent; white-space: nowrap; }
  .tag::before { content: ''; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
  .tag.answered { background: rgba(63,185,80,0.12); color: var(--green); border-color: rgba(63,185,80,0.3); }
  .tag.skipped { background: rgba(248,81,73,0.12); color: var(--red); border-color: rgba(248,81,73,0.3); }
  .tag.forced { background: rgba(88,166,255,0.12); color: var(--accent); border-color: rgba(88,166,255,0.3); }
  .tag.pending { background: var(--gray-bg); color: var(--text-dim); border-color: var(--border); }
  .reason { font-size: 11px; color: var(--text-mute); margin-top: 4px; text-align: right; max-width: 200px; }
  .empty { padding: 60px; text-align: center; color: var(--text-mute); }
</style></head><body>
<div class="header"><div class="header-inner">
  <a class="back-link" href="/">← all meetings</a>
  <div class="meta">
    <div class="archive-label">📁 ARCHIVED · READ-ONLY</div>
    <div class="title" id="ttl">loading…</div>
  </div>
  <div class="stats-row">
    <div><div class="stat-v" id="stEv">0</div>events</div>
    <div><div class="stat-v" id="stPeak">—</div>peak</div>
  </div>
</div></div>
<div class="report" id="report">
  <div class="report-cell"><div class="report-label">Duration</div><div class="report-value" id="rpDuration">—</div></div>
  <div class="report-cell"><div class="report-label">Peak attendance</div><div class="report-value" id="rpPeak">—</div></div>
  <div class="report-cell"><div class="report-label">Questions</div><div class="report-value" id="rpMessages">0</div></div>
  <div class="report-cell"><div class="report-label">Answered</div><div class="report-value" id="rpAnswered">0</div></div>
  <div class="report-cell"><div class="report-label">Response rate</div><div class="report-value" id="rpRate">0%</div></div>
</div>
<div class="feed" id="feed"><div class="empty">loading meeting log…</div></div>
<script>
const MEETING_ID = __MEETING_ID__;
const feed = document.getElementById('feed');
function escape(s){return String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
function initials(s){return (s||'?').trim().split(/\\s+/).slice(0,2).map(w=>w[0]||'').join('').toUpperCase()||'?';}
function fmtTime(ts){return new Date(ts).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});}
function fmtCount(n){if(n==null) return '—'; if(n>=1000) return (n/1000).toFixed(n>=10000?0:1).replace(/\\.0$/,'')+'K'; return String(n);}
function tagInfo(d) {
  if(!d) return {cls:'pending',label:'pending'};
  if(d==='answered') return {cls:'answered',label:'Answered'};
  if(d==='answered_cached') return {cls:'answered',label:'Cache hit'};
  if(d==='answered_forced') return {cls:'forced',label:'Forced answer'};
  if(d==='skipped_not_question') return {cls:'skipped',label:'Not a question'};
  if(d==='skipped_self_echo') return {cls:'skipped',label:'Self-echo'};
  if(d==='skipped_brain') return {cls:'skipped',label:'LLM skipped'};
  if(d==='skipped_preflight') return {cls:'skipped',label:'Pre-flight blocked'};
  if(d==='skipped_rate') return {cls:'skipped',label:'Rate limited'};
  if(d==='send_failed') return {cls:'skipped',label:'Send failed'};
  if(d.startsWith('skipped')) return {cls:'skipped',label:d.replace(/^skipped_/,'').replace(/_/g,' ')};
  return {cls:'pending',label:d};
}
async function load() {
  try {
    const [r, rr] = await Promise.all([
      fetch('/api/meeting/' + encodeURIComponent(MEETING_ID) + '?events=1'),
      fetch('/api/meeting/' + encodeURIComponent(MEETING_ID) + '/report')
    ]);
    if (!r.ok) { feed.innerHTML = '<div class="empty">meeting not found</div>'; return; }
    const j = await r.json();
    if (rr.ok) {
      const report = await rr.json();
      const mins = report.duration_seconds == null ? '—' : Math.round(report.duration_seconds / 60) + ' min';
      document.getElementById('rpDuration').textContent = mins;
      document.getElementById('rpPeak').textContent = fmtCount(report.participants.peak);
      document.getElementById('rpMessages').textContent = report.chat.messages;
      document.getElementById('rpAnswered').textContent = report.chat.answered;
      document.getElementById('rpRate').textContent = report.chat.response_rate + '%';
    }
    document.getElementById('ttl').textContent = j.state.meeting_title || 'Meeting ' + j.state.meeting_id;
    document.getElementById('stEv').textContent = j.event_count;
    document.getElementById('stPeak').textContent = fmtCount(j.state.participants_peak);
    // Render cards. Status events update existing chat cards.
    const cards = new Map();
    const statusByKey = new Map();
    // First pass: collect latest status per key
    for (const evt of j.events) {
      if (evt.type === 'chat_status') {
        const k = evt.message_id || ((evt.sender_name||'') + '|' + (evt.text||''));
        statusByKey.set(k, evt);
      }
    }
    feed.innerHTML = '';
    for (const evt of j.events) {
      if (evt.type !== 'chat_message') continue;
      const k = evt.message_id || ((evt.sender_name||'') + '|' + (evt.text||''));
      const st = statusByKey.get(k);
      const info = tagInfo(st ? st.decision : null);
      const card = document.createElement('div');
      card.className = 'card';
      card.innerHTML = \`
        <div class="avatar">\${escape(initials(evt.sender_name))}</div>
        <div>
          <div class="body-head">
            <span class="sender">\${escape(evt.sender_name||'')}</span>
            <span class="ts">\${fmtTime(evt._ts)}</span>
          </div>
          <div class="msg">\${escape(evt.text||'')}</div>
        </div>
        <div>
          <span class="tag \${info.cls}">\${escape(info.label)}</span>
          \${st && st.reason ? '<div class="reason">'+escape(st.reason)+'</div>' : ''}
        </div>
      \`;
      feed.appendChild(card);
    }
    if (!feed.firstChild) feed.innerHTML = '<div class="empty">no chat events recorded</div>';
  } catch (e) {
    feed.innerHTML = '<div class="empty">error: ' + escape(e.message) + '</div>';
  }
}
load();
</script></body></html>`;
