/**
 * node-bridge — Playwright-based Zoom bridge for Mac.
 * Replaces the C++ Linux SDK bridge.
 * Same HTTP/SSE interface on port 8765 so Python orchestrator is unchanged.
 */

// Load .env from the repo root so the bridge sees the same vars Python uses.
require('dotenv').config({ path: require('path').resolve(__dirname, '../../.env') });

const fs = require('fs');
const path = require('path');
const botBrowser = require('./bot-browser.cjs');
const express = require('express');
const { RtmsConnection, verifyWebhookSignature, buildUrlValidationResponse } = require('./rtms');

// ---- Disk persistence layer ---------------------------------------------
// Each meeting gets its own directory under DATA_DIR/meetings/{meeting_id}/
// holding:
//   state.json   - latest snapshot (bot_name, title, bridge_url, status,
//                  joined_at, ended_at, peak, current participants…)
//   events.jsonl - append-only newline-delimited JSON, one event per line
// Same dir is shared by the always-on manager service (read-only) so the
// directory page survives bridge crashes and ended meetings stay browsable.
const DATA_DIR = process.env.BRIDGE_DATA_DIR || path.resolve(__dirname, '../data');
const MEETINGS_DIR = path.join(DATA_DIR, 'meetings');
let currentMeetingId = null;          // set by /join
let eventsFileStream = null;          // open WriteStream for the current meeting

function meetingDir(meetingId) {
  return path.join(MEETINGS_DIR, String(meetingId));
}
function ensureMeetingDir(meetingId) {
  fs.mkdirSync(meetingDir(meetingId), { recursive: true });
}
function eventsFilePath(meetingId) {
  return path.join(meetingDir(meetingId), 'events.jsonl');
}
function stateFilePath(meetingId) {
  return path.join(meetingDir(meetingId), 'state.json');
}
// Atomic write: tmp + rename, so a reader never sees a half-written file.
function writeStateAtomic(meetingId, state) {
  if (!meetingId) return;
  try {
    ensureMeetingDir(meetingId);
    const target = stateFilePath(meetingId);
    const tmp = target + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, target);
  } catch (e) {
    console.error('[persist] state write failed:', e.message);
  }
}
function appendEventLine(meetingId, enrichedEvent) {
  if (!meetingId || !eventsFileStream) return;
  try {
    eventsFileStream.write(JSON.stringify(enrichedEvent) + '\n');
  } catch (e) {
    console.error('[persist] event append failed:', e.message);
  }
}
function readStateIfAny(meetingId) {
  try {
    const fp = stateFilePath(meetingId);
    if (!fs.existsSync(fp)) return null;
    return JSON.parse(fs.readFileSync(fp, 'utf8'));
  } catch { return null; }
}
// Load past events for this meeting into the in-memory eventLog so the
// dashboard's history replay continues from where we left off.
function loadEventsFromDisk(meetingId) {
  try {
    const fp = eventsFilePath(meetingId);
    if (!fs.existsSync(fp)) return 0;
    const raw = fs.readFileSync(fp, 'utf8');
    const lines = raw.split('\n').filter(Boolean);
    let maxSeq = 0;
    for (const line of lines) {
      try {
        const evt = JSON.parse(line);
        eventLog.push(evt);
        if (evt._seq != null && evt._seq > maxSeq) maxSeq = evt._seq;
      } catch {}
    }
    // Continue the sequence from where the on-disk log left off so new
    // events get monotonically-increasing _seq and the dashboard SSE
    // dedup still works.
    eventSeq = Math.max(eventSeq, maxSeq);
    return lines.length;
  } catch (e) {
    console.error('[persist] event load failed:', e.message);
    return 0;
  }
}

// Prevent crashes from unhandled promise rejections
process.on('unhandledRejection', (err) => {
  console.error('[bridge] unhandledRejection:', err && err.message || err);
});
process.on('uncaughtException', (err) => {
  console.error('[bridge] uncaughtException:', err && err.message || err);
});

// Clean shutdown: when the manager (or anyone) sends SIGTERM/SIGINT,
// flip state.json status to "ended" + flush the events stream before
// the process dies. This makes the directory card flip to "ended"
// immediately instead of waiting for the manager's 60s staleness check.
let shuttingDown = false;
async function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[bridge] received ${signal}, marking meeting ended on disk…`);
  try {
    if (eventsFileStream) { try { eventsFileStream.end(); } catch {} }
    // Force "ended" status regardless of in-memory page state, since we
    // will not be alive to honor any further /info polls.
    if (currentMeetingId) {
      const port = process.env.BRIDGE_PORT || '8765';
      writeStateAtomic(currentMeetingId, {
        meeting_id: currentMeetingId,
        bot_name: botDisplayName || 'Om Asnani AI',
        meeting_title: meetingTitle || null,
        bridge_url: `http://127.0.0.1:${port}`,
        status: 'ended',
        joined_at: joinedAt,
        admitted_at: admittedAt,
        ended_at: Date.now(),
        last_seen_at: Date.now(),
        participants_current: currentParticipants,
        participants_peak: peakParticipants || null,
        participants_peak_at: peakAt,
        transcript_entries: transcriptBuffer.length,
        event_count: eventLog.length,
      });
    }
  } catch (e) {
    console.error('[bridge] shutdown snapshot failed:', e.message);
  }
  const deadline = setTimeout(() => process.exit(1), 5000);
  try { if (browser) await browser.close(); }
  catch (error) { console.error('[bridge] browser shutdown:', error.message); }
  clearTimeout(deadline);
  process.exit(0);
}
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

const app = express();
app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = Buffer.from(buf); } }));

// Permissive CORS for the directory page. Each bridge runs on its own
// localhost port (8765, 8766, …) and the directory cross-polls /info on
// every sibling. Without these headers the browser blocks the request
// and the directory shows "Bridge unreachable" even when the bridge is
// healthy. State-changing endpoints still reject cross-origin browser
// requests below.
function isLocalhostOrigin(origin) {
  if (!origin) return false;
  try {
    const u = new URL(origin);
    return ['127.0.0.1', 'localhost', '::1'].includes(u.hostname);
  } catch {
    return false;
  }
}

function isSameBridgeOrigin(origin) {
  if (!origin) return true; // non-browser clients: Python, curl, tests
  try {
    const u = new URL(origin);
    const port = Number(process.env.BRIDGE_PORT || '8765');
    return ['127.0.0.1', 'localhost', '::1'].includes(u.hostname) && Number(u.port || 80) === port;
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
    return isSameBridgeOrigin(origin) ? res.sendStatus(204) : res.sendStatus(403);
  }
  if (req.method !== 'GET' && req.method !== 'HEAD' && !isSameBridgeOrigin(origin)) {
    return res.status(403).json({ error: 'cross-origin state change blocked' });
  }
  next();
});

let browser = null;
let page = null;
const sseClients = [];

// In-memory event log so dashboards loading mid-session can replay
// everything the bot has seen since join. Each entry is the raw event
// object plus _seq (monotonic) and _ts (wall-clock ms). Capped to a
// generous ceiling; older entries dropped if exceeded. Resets when the
// bridge process restarts — by design.
const eventLog = [];
let eventSeq = 0;
const EVENT_LOG_MAX = 5000;

// Display state for the live dashboard header. Updated on /join and
// refreshed from the page title on demand.
let botDisplayName = process.env.BOT_DISPLAY_NAME || '';
let meetingTitle = '';
let joinedAt = null;
let admittedAt = null;
let joinState = 'idle'; // idle | joining | joined | failed
let joinError = null;

// Participant tracking — scraped from the bot's headless Chromium every
// PARTICIPANT_SCRAPE_INTERVAL_MS. We don't have a deeper Zoom API into
// per-meeting participant counts, so we read what the web client's
// toolbar shows ("2.6K Participants"). Numbers ≥ 1000 are shown
// abbreviated by Zoom (2.6K → 2600), so we lose precision past ~1k.
// Peak is tracked only from bot's join forward; we can't see anything
// before that.
let currentParticipants = null;
let peakParticipants = 0;
let peakAt = null;        // wall-clock ms when peak was first reached
const PARTICIPANT_SCRAPE_INTERVAL_MS = 10_000;

// Rolling transcript buffer: { speaker, text, ts, source } entries.
// Pushed to by:
//   - DOM caption monitor (source: "captions")  → only captures from when
//     bot joined the meeting forward
//   - RTMS WebSocket (source: "rtms")            → captures the entire
//     meeting from minute 1, regardless of when bot joined
const transcriptBuffer = [];
// Age-based retention: keep the full meeting transcript regardless of how
// long the meeting runs. We expire entries older than TRANSCRIPT_MAX_AGE_MS
// rather than capping by entry count so a 3h meeting holds 3h, a 9h meeting
// holds 9h, etc. Memory worst case for a 24h continuous meeting is ~50 MB
// at ~200 bytes per entry × 250k entries — bounded but generous.
const TRANSCRIPT_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours
// Hard upper bound to protect memory in pathological cases (e.g. a tunnel
// that never disconnects across multiple meetings); never expected to hit.
const TRANSCRIPT_HARD_CAP = 250000;

// Active RTMS connections keyed by meeting_uuid (so we can cleanly close
// them when meeting.rtms_stopped fires).
const rtmsConnections = new Map();

// Tracks when the host actually started the meeting (set when the first
// meeting.rtms_started webhook fires). Exposed via /meeting-state so the
// Python orchestrator can use it as the anchor for webinar-relative
// scheduled messages. Reset when meeting.rtms_stopped fires for that uuid.
let meetingStartedTs = null;
let meetingStartedUuid = null;

function appendTranscript(item, source) {
  if (!item || !item.text) return;
  // Cross-source dedup: if RTMS already pushed this exact line in the
  // last 60s, skip the DOM scrape (RTMS is authoritative).
  const dedupCutoff = Date.now() - 60_000;
  for (let i = transcriptBuffer.length - 1; i >= 0; i--) {
    const e = transcriptBuffer[i];
    if (e.ts < dedupCutoff) break;
    if (e.text === item.text && e.speaker === (item.speaker || '')) return;
  }
  transcriptBuffer.push({
    speaker: item.speaker || '',
    text: item.text,
    ts: item.ts || Date.now(),
    source,
  });
  // Age-based eviction: drop anything older than TRANSCRIPT_MAX_AGE_MS.
  const ageCutoff = Date.now() - TRANSCRIPT_MAX_AGE_MS;
  let evictTo = 0;
  while (evictTo < transcriptBuffer.length && transcriptBuffer[evictTo].ts < ageCutoff) {
    evictTo++;
  }
  if (evictTo > 0) transcriptBuffer.splice(0, evictTo);
  // Pathological safety net only — should never trigger for a single meeting.
  if (transcriptBuffer.length > TRANSCRIPT_HARD_CAP) {
    transcriptBuffer.splice(0, transcriptBuffer.length - TRANSCRIPT_HARD_CAP);
  }
}

// ---- SSE helpers --------------------------------------------------------

function emit(obj) {
  eventSeq += 1;
  const enriched = { ...obj, _seq: eventSeq, _ts: Date.now() };
  if (enriched.type === 'chat_message' && !enriched.message_id) {
    enriched.message_id = `msg_${Date.now()}_${eventSeq}`;
  }
  // Append to the rolling log so /history can replay it for late-arriving
  // dashboards. Drop oldest if we exceed the cap.
  eventLog.push(enriched);
  if (eventLog.length > EVENT_LOG_MAX) eventLog.splice(0, eventLog.length - EVENT_LOG_MAX);
  // Persist to disk so an ended-meeting card still has its full log and
  // a bridge crash doesn't lose history.
  appendEventLine(currentMeetingId, enriched);
  const line = `data: ${JSON.stringify(enriched)}\n\n`;
  sseClients.forEach(res => res.write(line));
  console.log('[bridge] emit:', JSON.stringify(obj));
}

// Periodic state.json snapshot — keeps the manager's directory in sync
// with the bridge's live state even if /info isn't being polled. Also
// refreshes meetingTitle from page.title() each tick so the directory
// picks up Zoom's title as soon as it renders (otherwise the title only
// updates when someone hits the bridge's /info endpoint directly).
async function snapshotState() {
  if (!currentMeetingId) return;
  // Refresh title from the live page
  if (page) {
    try {
      const t = await page.title();
      if (t && t !== 'Zoom') meetingTitle = t;
    } catch {}
  }
  const port = process.env.BRIDGE_PORT || '8765';
  writeStateAtomic(currentMeetingId, {
    meeting_id: currentMeetingId,
    bot_name: botDisplayName || 'Om Asnani AI',
    meeting_title: meetingTitle || null,
    bridge_url: `http://127.0.0.1:${port}`,
    status: page ? 'live' : 'ended',
    join_state: joinState,
    join_error: joinError,
    joined_at: joinedAt,
    admitted_at: admittedAt,
    ended_at: page ? null : (joinedAt ? Date.now() : null),
    last_seen_at: Date.now(),
    participants_current: currentParticipants,
    participants_peak: peakParticipants || null,
    participants_peak_at: peakAt,
    transcript_entries: transcriptBuffer.length,
    event_count: eventLog.length,
  });
}
setInterval(snapshotState, 5000);

// ---- CSAT poll scheduler ------------------------------------------------
// Reads bridge/data/meetings/{id}/csat_config.json (written by manager)
// and auto-fires launch / end / share-results poll actions at the
// configured offsets from meeting join. Stages persisted to csat_state.json
// so we don't re-fire after a restart.
//
// csat_config.json shape:
//   { poll_name: "CSAT", launch_offset_min: 90, duration_min: 2 }
let csatState = { loaded: false, launched: false, ended: false, shared: false };
function csatStateFile() {
  return currentMeetingId ? path.join(meetingDir(currentMeetingId), 'csat_state.json') : null;
}
function csatConfigFile() {
  return currentMeetingId ? path.join(meetingDir(currentMeetingId), 'csat_config.json') : null;
}
function writeCsatState() {
  const fp = csatStateFile();
  if (!fp) return;
  try {
    const tmp = fp + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(csatState, null, 2));
    fs.renameSync(tmp, fp);
  } catch (e) {
    console.error('[csat] state write failed:', e.message);
  }
}
function loadCsatStateFromDisk() {
  if (!currentMeetingId) return;
  const fp = csatStateFile();
  if (!fp || !fs.existsSync(fp)) { csatState = { loaded: true, launched: false, ended: false, shared: false }; return; }
  try {
    const d = JSON.parse(fs.readFileSync(fp, 'utf8'));
    csatState = { loaded: true, launched: false, ended: false, shared: false, ...d };
  } catch {}
}

async function csatTick() {
  if (!page || !currentMeetingId || !joinedAt) return;
  if (!csatState.loaded) loadCsatStateFromDisk();
  const cfg = readStateIfAny && (() => {
    const fp = csatConfigFile();
    if (!fp || !fs.existsSync(fp)) return null;
    try { return JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { return null; }
  })();
  if (!cfg || !cfg.poll_name) return;
  const elapsedMin = (Date.now() - joinedAt) / 60000;
  const launchAt = Number(cfg.launch_offset_min) || 90;
  const duration = Number(cfg.duration_min) || 2;
  const endAt    = launchAt + duration;
  const shareAt  = endAt + 0.5;
  try {
    if (!csatState.launched && elapsedMin >= launchAt) {
      console.log(`[csat] launching '${cfg.poll_name}' at +${elapsedMin.toFixed(1)}m`);
      const ok = await clickPollRowButton(page, cfg.poll_name, 'launch');
      try { await page.keyboard.press('Enter'); } catch {}
      csatState.launched = true;
      csatState.launched_at = Date.now();
      csatState.launched_ok = !!ok;
      writeCsatState();
    }
    if (csatState.launched && !csatState.ended && elapsedMin >= endAt) {
      console.log(`[csat] ending '${cfg.poll_name}' at +${elapsedMin.toFixed(1)}m`);
      const ok = (await clickPollRowButton(page, cfg.poll_name, 'end poll'))
              || (await clickPollRowButton(page, cfg.poll_name, 'end'));
      try { await page.keyboard.press('Enter'); } catch {}
      csatState.ended = true;
      csatState.ended_at = Date.now();
      csatState.ended_ok = !!ok;
      writeCsatState();
    }
    if (csatState.ended && !csatState.shared && elapsedMin >= shareAt) {
      console.log(`[csat] sharing results '${cfg.poll_name}' at +${elapsedMin.toFixed(1)}m`);
      const ok = (await clickPollRowButton(page, cfg.poll_name, 'share results'))
              || (await clickPollRowButton(page, cfg.poll_name, 'share'));
      csatState.shared = true;
      csatState.shared_at = Date.now();
      csatState.shared_ok = !!ok;
      writeCsatState();
    }
  } catch (e) {
    console.error('[csat] tick error:', e.message);
  }
}
setInterval(csatTick, 30_000);

app.get('/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
  sseClients.push(res);
  const hb = setInterval(() => res.write(': keepalive\n\n'), 15000);
  req.on('close', () => {
    clearInterval(hb);
    const i = sseClients.indexOf(res);
    if (i !== -1) sseClients.splice(i, 1);
  });
});

// ---- History playback ----------------------------------------------------
// Returns every event the bridge has emitted since startup (or since the
// oldest non-evicted entry). Dashboard fetches this on load and replays
// it BEFORE attaching to SSE, so a host opening the page mid-meeting sees
// every prior chat message + status decision + force-answer outcome.
// `seq` is the latest emitted sequence; SSE events carry `_seq` so the
// dashboard can skip anything ≤ this when the live stream attaches.
app.get('/history', (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.json({
    events: eventLog,
    seq: eventSeq,
    joined_at: joinedAt,
    meeting_title: meetingTitle,
    bot_name: botDisplayName,
  });
});

// ---- Health -------------------------------------------------------------

// ---- Live dashboard -----------------------------------------------------
// Browser page at http://127.0.0.1:8765/dashboard that connects to /events
// over SSE and renders every chat_message / participant event in a
// scrollable list. Lets a human watch in real time what the bot's DOM
// observer is actually capturing — handy when a question lands in the
// real Zoom chat but you're not sure whether the bot saw it.
// ---- Directory page -----------------------------------------------------
// Multi-instance overview at GET /. Lists this bridge plus any sibling
// bridges declared via BRIDGE_SIBLINGS env var (comma-separated URLs).
// Polls each bridge's /info to render a card per meeting; click a card →
// jumps to that bridge's /dashboard.
//
// Run two bridges:
//   BRIDGE_PORT=8765 BRIDGE_SIBLINGS=http://127.0.0.1:8766 node index.js
//   BRIDGE_PORT=8766 BRIDGE_SIBLINGS=http://127.0.0.1:8765 node index.js
// Both /'s show the same two-card directory.

function selfOrigin() {
  const port = process.env.BRIDGE_PORT || '8765';
  return `http://127.0.0.1:${port}`;
}

// Runtime-added siblings (via POST /siblings/add). Lets new bridges join
// the directory without restarting the existing ones.
const runtimeSiblings = new Set();

function siblingOrigins() {
  const raw = process.env.BRIDGE_SIBLINGS || '';
  const fromEnv = raw.split(',').map(s => s.trim().replace(/\/+$/, '')).filter(Boolean);
  return [...new Set([...fromEnv, ...runtimeSiblings])];
}

// POST /siblings/add { origin: "http://127.0.0.1:8767" }
// A newly-started bridge calls this on each existing bridge so the live
// directory picks it up immediately. Idempotent.
app.post('/siblings/add', (req, res) => {
  const { origin } = req.body || {};
  if (!origin || typeof origin !== 'string') {
    return res.status(400).json({ error: 'origin required' });
  }
  const clean = origin.trim().replace(/\/+$/, '');
  if (clean === selfOrigin()) {
    return res.json({ ok: true, note: 'self origin, ignored' });
  }
  runtimeSiblings.add(clean);
  console.log('[bridge] sibling registered at runtime:', clean);
  res.json({ ok: true, siblings: siblingOrigins() });
});

app.get('/', (req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  const origins = [selfOrigin(), ...siblingOrigins()];
  // dedup
  const uniq = [...new Set(origins)];
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Om Asnani AI · meetings</title>
<link rel="preconnect" href="https://rsms.me/"><link rel="stylesheet" href="https://rsms.me/inter/inter.css">
<style>
  :root {
    --bg: #0a0d12; --bg-elev: #11151c; --bg-card: #161b24;
    --border: #1f2733; --text: #e6edf3; --text-dim: #8b949e; --text-mute: #6e7681;
    --accent: #58a6ff; --green: #3fb950; --red: #f85149;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: var(--bg); color: var(--text); font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; -webkit-font-smoothing: antialiased; min-height: 100vh; }
  .wrap { max-width: 1000px; margin: 0 auto; padding: 56px 28px 80px; }
  h1 { font-size: 24px; font-weight: 600; letter-spacing: -0.02em; margin: 0 0 6px; }
  .subtitle { color: var(--text-mute); font-size: 14px; margin-bottom: 32px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(380px, 1fr)); gap: 14px; }
  .meeting {
    background: var(--bg-card); border: 1px solid var(--border); border-radius: 12px;
    padding: 22px 24px; text-decoration: none; color: inherit;
    transition: transform 0.15s, border-color 0.15s, background 0.15s;
    display: flex; flex-direction: column; gap: 14px;
    position: relative; overflow: hidden;
  }
  .meeting:hover { border-color: var(--accent); transform: translateY(-2px); background: #1a2030; }
  .meeting.offline { opacity: 0.65; }
  .meeting-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
  .meeting-title { font-size: 18px; font-weight: 600; letter-spacing: -0.01em; word-break: break-word; flex: 1; min-width: 0; }
  .meeting-title.empty { color: var(--text-mute); font-weight: 400; font-style: italic; }
  .status-pill {
    display: inline-flex; align-items: center; gap: 6px;
    padding: 4px 10px; border-radius: 6px;
    font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em;
    flex-shrink: 0;
  }
  .status-pill.live { background: rgba(63,185,80,0.12); color: var(--green); border: 1px solid rgba(63,185,80,0.3); }
  .status-pill.offline { background: rgba(248,81,73,0.12); color: var(--red); border: 1px solid rgba(248,81,73,0.3); }
  .live-dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
  .status-pill.live .live-dot { box-shadow: 0 0 0 0 var(--green); animation: pulse 2s infinite; }
  @keyframes pulse {
    0% { box-shadow: 0 0 0 0 rgba(63,185,80,0.5); }
    70% { box-shadow: 0 0 0 6px rgba(63,185,80,0); }
    100% { box-shadow: 0 0 0 0 rgba(63,185,80,0); }
  }
  .bot-row { display: flex; align-items: center; gap: 10px; padding-top: 10px; border-top: 1px solid var(--border); }
  .bot-avatar {
    width: 28px; height: 28px; border-radius: 50%;
    background: linear-gradient(135deg, #5e7bff 0%, #a855f7 100%);
    display: flex; align-items: center; justify-content: center;
    font-size: 11px; font-weight: 600; color: white;
  }
  .bot-name { font-size: 13px; color: var(--text-dim); }
  .meta-row { display: flex; gap: 18px; font-size: 12px; color: var(--text-mute); }
  .meta-item .v { color: var(--text); font-weight: 600; font-variant-numeric: tabular-nums; }
  .participants-row { padding-top: 10px; border-top: 1px solid var(--border); }
  .participants-line { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 13px; color: var(--text-dim); font-variant-numeric: tabular-nums; }
  .participants-icon { font-size: 14px; }
  .participants-current { color: var(--green); font-weight: 700; font-size: 15px; letter-spacing: -0.01em; }
  .participants-live-label { color: var(--text-mute); font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; margin-right: 4px; }
  .participants-sep { color: var(--border); margin: 0 2px; }
  .participants-peak-label { color: var(--text-mute); font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; }
  .participants-peak { color: var(--text); font-weight: 600; }
  .participants-pct { color: var(--accent); font-weight: 500; font-size: 12px; }
  .participants-peakat { color: var(--text-mute); font-size: 11px; }
  .origin { font-size: 11px; color: var(--text-mute); font-family: 'SF Mono', Menlo, monospace; }
  .arrow { position: absolute; right: 22px; bottom: 18px; color: var(--text-mute); font-size: 16px; transition: transform 0.15s, color 0.15s; }
  .meeting:hover .arrow { color: var(--accent); transform: translate(3px, -3px); }
  .empty-instance {
    background: var(--bg-card); border: 1px dashed var(--border); border-radius: 12px;
    padding: 22px 24px; color: var(--text-mute); font-size: 14px;
  }
</style></head><body>
<div class="wrap">
  <h1>Om Asnani AI · live meetings</h1>
  <div class="subtitle">${uniq.length} bridge${uniq.length === 1 ? '' : 's'} reachable. Click a meeting to open its live dashboard.</div>
  <div class="grid" id="grid">
    ${uniq.map(o => `<div class="empty-instance" data-origin="${o}">Loading ${o}…</div>`).join('')}
  </div>
</div>
<script>
const origins = ${JSON.stringify(uniq)};
const grid = document.getElementById('grid');
function initials(name) {
  return (name || '?').trim().split(/\\s+/).slice(0, 2).map(w => w[0] || '').join('').toUpperCase() || '?';
}
function escape(s) { return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
function fmtCount(n) {
  if (n == null) return '—';
  if (n >= 1000) return (n / 1000).toFixed(n >= 10000 ? 0 : 1).replace(/\\.0$/, '') + 'K';
  return String(n);
}
function peakPct(cur, peak) {
  if (!peak || peak <= 0) return '—';
  return Math.round((cur / peak) * 100) + '%';
}
function fmtOffset(ms) {
  // Compact human offset: "2m", "1h12m", "+3h"
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  if (h > 0 && m > 0) return h + 'h' + m + 'm';
  if (h > 0) return h + 'h';
  return m + 'm';
}
async function fetchInfo(origin) {
  try {
    const r = await fetch(origin + '/info', { cache: 'no-store' });
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; }
}
function renderCard(origin, info) {
  const live = info && info.in_meeting;
  const title = info && info.meeting_title;
  const bot = (info && info.bot_name) || 'Om Asnani AI';
  return \`<a class="meeting \${live ? 'live' : 'offline'}" href="\${origin}/dashboard">
    <div class="meeting-head">
      <div class="meeting-title \${title ? '' : 'empty'}">\${title ? escape(title) : 'No meeting joined'}</div>
      <div class="status-pill \${live ? 'live' : 'offline'}"><span class="live-dot"></span>\${live ? 'Live' : 'Offline'}</div>
    </div>
    <div class="bot-row">
      <div class="bot-avatar">\${escape(initials(bot))}</div>
      <div class="bot-name">\${escape(bot)}</div>
    </div>
    <div class="participants-row">
      <div class="participants-line">
        <span class="participants-icon">👥</span>
        <span class="participants-current">\${fmtCount(info ? info.participants_current : null)}</span>
        <span class="participants-live-label">live</span>
        \${info && info.participants_peak ? \`
          <span class="participants-sep">·</span>
          <span class="participants-peak-label">peak</span>
          <span class="participants-peak">\${fmtCount(info.participants_peak)}</span>
          \${info.participants_current ? \`<span class="participants-pct">(\${peakPct(info.participants_current, info.participants_peak)})</span>\` : ''}
          \${info.participants_peak_at_offset_ms != null ? \`<span class="participants-peakat">@ +\${fmtOffset(info.participants_peak_at_offset_ms)}</span>\` : ''}
        \` : ''}
      </div>
    </div>
    <div class="meta-row">
      <div class="meta-item">transcript: <span class="v">\${info ? info.transcript_entries : '—'}</span></div>
      <div class="meta-item">rtms streams: <span class="v">\${info ? info.active_rtms_streams : '—'}</span></div>
    </div>
    <div class="origin">\${escape(origin)}</div>
    <div class="arrow">→</div>
  </a>\`;
}
function renderOffline(origin) {
  return \`<div class="meeting offline">
    <div class="meeting-head">
      <div class="meeting-title empty">Bridge unreachable</div>
      <div class="status-pill offline"><span class="live-dot"></span>Offline</div>
    </div>
    <div class="origin">\${escape(origin)}</div>
  </div>\`;
}
async function refresh() {
  const cards = await Promise.all(origins.map(async (o) => {
    const info = await fetchInfo(o);
    return info ? renderCard(o, info) : renderOffline(o);
  }));
  grid.innerHTML = cards.join('');
}
refresh();
setInterval(refresh, 3000);
</script></body></html>`);
});

app.get('/dashboard', (req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  // Always serve a fresh page — we iterate on the HTML often and stale
  // cached copies hide status badges + the Force button from view.
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Om Asnani AI · live</title>
<link rel="preconnect" href="https://rsms.me/"><link rel="stylesheet" href="https://rsms.me/inter/inter.css">
<style>
  :root {
    --bg: #0a0d12;
    --bg-elev: #11151c;
    --bg-card: #161b24;
    --border: #1f2733;
    --text: #e6edf3;
    --text-dim: #8b949e;
    --text-mute: #6e7681;
    --accent: #58a6ff;
    --green: #3fb950;
    --green-bg: rgba(63, 185, 80, 0.12);
    --green-border: rgba(63, 185, 80, 0.3);
    --blue: #58a6ff;
    --blue-bg: rgba(88, 166, 255, 0.12);
    --blue-border: rgba(88, 166, 255, 0.3);
    --red: #f85149;
    --red-bg: rgba(248, 81, 73, 0.12);
    --red-border: rgba(248, 81, 73, 0.3);
    --amber: #d29922;
    --amber-bg: rgba(210, 153, 34, 0.12);
    --gray-bg: rgba(139, 148, 158, 0.12);
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: var(--bg); color: var(--text); font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; font-feature-settings: 'cv11', 'ss01', 'ss03'; -webkit-font-smoothing: antialiased; }
  body { min-height: 100vh; }

  /* Header */
  .header {
    background: linear-gradient(180deg, var(--bg-elev) 0%, var(--bg) 100%);
    border-bottom: 1px solid var(--border);
    padding: 18px 28px 0;
    position: sticky; top: 0; z-index: 10;
    backdrop-filter: blur(8px);
  }
  .header-inner { max-width: 1200px; margin: 0 auto; display: flex; align-items: center; gap: 18px; padding-bottom: 16px; }
  .back-link {
    color: var(--text-mute); text-decoration: none; font-size: 13px;
    padding: 6px 10px; border-radius: 6px; transition: background 0.15s, color 0.15s;
    display: inline-flex; align-items: center; gap: 4px; flex-shrink: 0;
  }
  .back-link:hover { background: var(--bg-card); color: var(--text); }
  .bot-id { display: flex; align-items: center; gap: 12px; min-width: 0; }
  .bot-avatar {
    width: 36px; height: 36px; border-radius: 50%;
    background: linear-gradient(135deg, #5e7bff 0%, #a855f7 100%);
    display: flex; align-items: center; justify-content: center;
    font-size: 14px; font-weight: 600; color: white;
    flex-shrink: 0;
  }
  .bot-text { display: flex; flex-direction: column; min-width: 0; }
  .bot-name { font-size: 14px; font-weight: 600; letter-spacing: -0.01em; }
  .bot-sub { font-size: 12px; color: var(--text-mute); display: flex; align-items: center; gap: 6px; margin-top: 1px; }
  .live-dot { width: 7px; height: 7px; border-radius: 50%; display: inline-block; flex-shrink: 0; }
  .live-dot.on { background: var(--green); box-shadow: 0 0 0 0 var(--green); animation: pulse 2s infinite; }
  .live-dot.off { background: var(--red); }
  @keyframes pulse {
    0% { box-shadow: 0 0 0 0 rgba(63, 185, 80, 0.5); }
    70% { box-shadow: 0 0 0 8px rgba(63, 185, 80, 0); }
    100% { box-shadow: 0 0 0 0 rgba(63, 185, 80, 0); }
  }
  .meeting-info { flex: 1; text-align: center; min-width: 0; }
  .meeting-label { font-size: 10px; color: var(--text-mute); text-transform: uppercase; letter-spacing: 0.08em; font-weight: 500; margin-bottom: 2px; }
  .meeting-title { font-size: 15px; font-weight: 500; letter-spacing: -0.01em; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .meeting-title.none { color: var(--text-mute); font-weight: 400; font-style: italic; }
  .meeting-participants {
    margin-top: 6px; display: flex; align-items: center; justify-content: center;
    gap: 6px; font-size: 12px; color: var(--text-mute); font-variant-numeric: tabular-nums;
    flex-wrap: wrap;
  }
  .meeting-participants .pp-cur { color: var(--green); font-weight: 700; font-size: 14px; }
  .meeting-participants .pp-peak { color: var(--text); font-weight: 600; }
  .meeting-participants .pp-pct { color: var(--accent); }
  .meeting-participants .pp-sep { color: var(--border); }
  .stats { display: flex; gap: 18px; flex-shrink: 0; }
  .stat { text-align: right; cursor: pointer; padding: 6px 12px; border-radius: 8px; border: 1px solid transparent; transition: border-color 0.15s, background 0.15s; user-select: none; }
  .stat:hover { background: var(--bg-card); }
  .stat-value { font-size: 16px; font-weight: 600; line-height: 1; font-variant-numeric: tabular-nums; }
  .stat-label { font-size: 10px; color: var(--text-mute); text-transform: uppercase; letter-spacing: 0.06em; margin-top: 3px; }
  .stat.answered .stat-value { color: var(--green); }
  .stat.skipped .stat-value { color: var(--red); }
  .stat.forced .stat-value { color: var(--blue); }
  /* Active filter highlight — colored border + faint bg of the same hue */
  .stat.active.answered { background: rgba(63,185,80,0.12); border-color: rgba(63,185,80,0.4); }
  .stat.active.answered .stat-label { color: var(--green); }
  .stat.active.skipped { background: rgba(248,81,73,0.12); border-color: rgba(248,81,73,0.4); }
  .stat.active.skipped .stat-label { color: var(--red); }
  .stat.active.forced { background: rgba(88,166,255,0.12); border-color: rgba(88,166,255,0.4); }
  .stat.active.forced .stat-label { color: var(--blue); }
  .filter-hint { font-size: 11px; color: var(--text-mute); padding: 4px 12px; display: none; }
  .filter-hint.visible { display: inline-flex; align-items: center; gap: 6px; }
  .filter-hint a { color: var(--accent); cursor: pointer; text-decoration: underline; }

  .tabs { max-width: 1200px; margin: 0 auto; display: flex; gap: 6px; }
  .tab {
    appearance: none; border: 0; background: transparent; color: var(--text-mute);
    padding: 10px 14px; font: inherit; font-size: 13px; font-weight: 600;
    border-bottom: 2px solid transparent; cursor: pointer;
  }
  .tab.active { color: var(--text); border-bottom-color: var(--accent); }
  .view { display: none; max-width: 1200px; margin: 0 auto; padding: 16px 28px 60px; }
  .view.active { display: block; }

  /* Live audience pulse */
  .pulse-grid {
    display: grid; grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 10px; margin-bottom: 14px;
  }
  .pulse-card {
    background: var(--bg-card); border: 1px solid var(--border);
    border-radius: 8px; padding: 10px 12px; min-height: 64px;
  }
  .pulse-label {
    font-size: 10px; color: var(--text-mute); text-transform: uppercase;
    letter-spacing: 0.06em; margin-bottom: 6px;
  }
  .pulse-value {
    font-size: 18px; font-weight: 650; font-variant-numeric: tabular-nums;
    letter-spacing: -0.01em;
  }
  .pulse-sub { margin-top: 3px; font-size: 11px; color: var(--text-mute); line-height: 1.35; }
  .pulse-value.good { color: var(--green); }
  .pulse-value.bad { color: var(--red); }
  .pulse-value.watch { color: var(--amber); }
  .pulse-panels { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
  .pulse-panel {
    background: var(--bg-card); border: 1px solid var(--border);
    border-radius: 8px; padding: 14px 16px;
  }
  .pulse-panel-title { font-size: 14px; font-weight: 600; margin-bottom: 12px; }
  .pulse-list { display: grid; gap: 10px; }
  .pulse-row {
    display: flex; justify-content: space-between; gap: 12px;
    font-size: 13px; line-height: 1.35; border-top: 1px solid var(--border);
    padding-top: 9px;
  }
  .pulse-row:first-child { border-top: 0; padding-top: 0; }
  .pulse-count { color: var(--text-mute); font-variant-numeric: tabular-nums; white-space: nowrap; }
  .pulse-pill {
    display: inline-flex; padding: 3px 7px; border-radius: 5px;
    font-size: 11px; font-weight: 600; margin-right: 6px;
    background: var(--amber-bg); color: #e3b341;
  }
  .pulse-empty { color: var(--text-mute); font-size: 13px; }

  /* Filter bar */
  .toolbar {
    display: flex; align-items: center; gap: 12px; margin-bottom: 14px;
  }
  .filter-input {
    background: var(--bg-card); color: var(--text);
    border: 1px solid var(--border); border-radius: 8px;
    padding: 8px 12px; font: inherit; font-size: 13px;
    width: 320px; outline: none; transition: border-color 0.15s;
  }
  .filter-input:focus { border-color: var(--accent); }
  .filter-input::placeholder { color: var(--text-mute); }
  .conn-status { font-size: 11px; color: var(--text-mute); margin-left: auto; display: flex; align-items: center; gap: 6px; }

  /* Feed */
  .feed { margin: 0; padding: 0; }
  .card {
    background: var(--bg-card);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 14px 16px;
    margin-bottom: 8px;
    display: grid;
    grid-template-columns: 36px 1fr auto;
    gap: 12px;
    align-items: start;
    transition: border-color 0.15s, transform 0.15s;
  }
  .card:hover { border-color: #2a3441; }
  .card:hover .delete-btn { opacity: 0.6; }
  .delete-btn {
    position: absolute; top: 8px; right: 10px;
    background: transparent; border: none; color: var(--text-mute);
    font-size: 16px; line-height: 1; cursor: pointer;
    padding: 4px 6px; border-radius: 4px;
    opacity: 0; transition: opacity 0.15s, background 0.15s, color 0.15s;
  }
  .delete-btn:hover { opacity: 1 !important; background: var(--red-bg); color: var(--red); }
  .card { position: relative; }
  .card.event-join { border-left: 3px solid var(--green); }
  .card.event-leave { border-left: 3px solid var(--red); }
  .card.event-ended { border-left: 3px solid var(--amber); }
  .card.forced-rerun { border-color: var(--blue-border); background: linear-gradient(180deg, var(--bg-card) 0%, rgba(88, 166, 255, 0.04) 100%); }
  .sender-avatar {
    width: 36px; height: 36px; border-radius: 50%;
    background: var(--gray-bg);
    display: flex; align-items: center; justify-content: center;
    font-size: 13px; font-weight: 600; color: var(--text-dim);
    flex-shrink: 0;
  }
  .sender-avatar.host { background: rgba(168, 85, 247, 0.15); color: #c084fc; }
  .body { min-width: 0; }
  .body-head { display: flex; align-items: baseline; gap: 8px; margin-bottom: 4px; flex-wrap: wrap; }
  .sender-name { font-size: 14px; font-weight: 600; color: var(--text); letter-spacing: -0.01em; }
  .timestamp { font-size: 11px; color: var(--text-mute); font-variant-numeric: tabular-nums; }
  .dm-tag, .force-tag { font-size: 10px; padding: 1px 6px; border-radius: 3px; text-transform: uppercase; letter-spacing: 0.05em; font-weight: 600; }
  .dm-tag { background: var(--amber-bg); color: var(--amber); }
  .force-tag { background: var(--blue-bg); color: var(--blue); }
  .message { font-size: 14px; line-height: 1.5; color: var(--text); word-break: break-word; }
  .event-text { font-size: 13px; color: var(--text-dim); }

  /* Status cell */
  .status-cell {
    display: flex; flex-direction: column; align-items: flex-end; gap: 6px;
    min-width: 140px;
  }
  .tag {
    display: inline-flex; align-items: center; gap: 5px;
    padding: 4px 10px; border-radius: 6px;
    font-size: 11px; font-weight: 600;
    text-transform: uppercase; letter-spacing: 0.04em;
    border: 1px solid transparent;
    white-space: nowrap;
  }
  .tag::before {
    content: ''; width: 6px; height: 6px; border-radius: 50%;
    background: currentColor;
  }
  .tag.pending { background: var(--gray-bg); color: var(--text-dim); border-color: var(--border); }
  .tag.answered { background: var(--green-bg); color: var(--green); border-color: var(--green-border); }
  .tag.cached { background: var(--green-bg); color: var(--green); border-color: var(--green-border); }
  .tag.forced { background: var(--blue-bg); color: var(--blue); border-color: var(--blue-border); }
  .tag.skipped { background: var(--red-bg); color: var(--red); border-color: var(--red-border); }
  .tag.failed { background: var(--red-bg); color: var(--red); border-color: var(--red-border); }
  .reason { font-size: 11px; color: var(--text-mute); text-align: right; max-width: 220px; }
  .force-btn {
    background: var(--blue-bg); color: var(--blue);
    border: 1px solid var(--blue-border);
    padding: 6px 12px; font: inherit; font-size: 12px; font-weight: 500;
    border-radius: 6px; cursor: pointer;
    transition: all 0.15s;
    display: inline-flex; align-items: center; gap: 5px;
  }
  .force-btn:hover { background: var(--blue); color: white; border-color: var(--blue); transform: translateY(-1px); }
  .force-btn:disabled { opacity: 0.5; cursor: default; transform: none; }
  .force-btn .arrow { display: inline-block; transition: transform 0.15s; }
  .force-btn:hover .arrow { transform: translate(2px, -2px); }

  /* Empty state */
  .empty {
    padding: 60px 28px; text-align: center;
    color: var(--text-mute); font-size: 14px;
  }
  .empty-icon { font-size: 32px; margin-bottom: 12px; opacity: 0.4; }

  @media (max-width: 900px) {
    .header-inner { flex-wrap: wrap; }
    .meeting-info { order: 3; flex-basis: 100%; text-align: left; margin-top: 8px; }
    .stats { gap: 12px; }
    .pulse-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .pulse-panels { grid-template-columns: 1fr; }
    .card { grid-template-columns: 28px 1fr; }
    .status-cell { grid-column: 2; align-items: flex-start; flex-direction: row; flex-wrap: wrap; }
    .reason { text-align: left; }
  }
</style></head><body>
<div class="header">
  <div class="header-inner">
    <a class="back-link" href="/" title="All meetings">← all meetings</a>
    <div class="bot-id">
      <div class="bot-avatar" id="botAvatar">OM</div>
      <div class="bot-text">
        <div class="bot-name" id="botName">loading…</div>
        <div class="bot-sub"><span class="live-dot" id="liveDot"></span><span id="liveStatus">checking</span></div>
      </div>
    </div>
    <div class="meeting-info">
      <div class="meeting-label">Meeting</div>
      <div class="meeting-title none" id="meetingTitle">no meeting joined</div>
      <div class="meeting-participants" id="meetingParticipants"></div>
    </div>
    <div class="stats">
      <div class="stat answered" data-filter="answered" onclick="toggleStatFilter('answered')"><div class="stat-value" id="stAnswered">0</div><div class="stat-label">answered</div></div>
      <div class="stat forced" data-filter="forced" onclick="toggleStatFilter('forced')"><div class="stat-value" id="stForced">0</div><div class="stat-label">forced</div></div>
      <div class="stat skipped" data-filter="skipped" onclick="toggleStatFilter('skipped')"><div class="stat-value" id="stSkipped">0</div><div class="stat-label">skipped</div></div>
    </div>
  </div>
  <div class="tabs">
    <button class="tab active" data-view="chatView">Chat</button>
    <button class="tab" data-view="pulseView">Live Pulse</button>
  </div>
</div>

<main class="view active" id="chatView">
  <div class="toolbar">
    <input class="filter-input" id="filter" placeholder="Filter by sender or message…">
    <span class="filter-hint" id="filterHint"></span>
    <div class="conn-status" id="connStatus"><span class="live-dot off"></span><span>connecting</span></div>
  </div>

  <div class="feed" id="feed">
    <div class="empty" id="emptyState">
      <div class="empty-icon">◌</div>
      Waiting for chat events… messages will appear here as the bot's DOM observer captures them.
    </div>
  </div>
</main>

<main class="view" id="pulseView">
  <div class="pulse-grid">
    <div class="pulse-card">
      <div class="pulse-label">Messages / min</div>
      <div class="pulse-value" id="pulseMsgRate">0.0</div>
      <div class="pulse-sub" id="pulseMsgSub">last 5 minutes</div>
    </div>
    <div class="pulse-card">
      <div class="pulse-label">Questions / min</div>
      <div class="pulse-value" id="pulseQRate">0.0</div>
      <div class="pulse-sub" id="pulseQSub">last 5 minutes</div>
    </div>
    <div class="pulse-card">
      <div class="pulse-label">Sentiment</div>
      <div class="pulse-value" id="pulseSentiment">neutral</div>
      <div class="pulse-sub" id="pulseSentimentSub">watching chat tone</div>
    </div>
    <div class="pulse-card">
      <div class="pulse-label">Top themes</div>
      <div class="pulse-value" id="pulseThemes">none yet</div>
      <div class="pulse-sub" id="pulseThemesSub">repeated topics live</div>
    </div>
  </div>
  <div class="pulse-panels">
    <section class="pulse-panel">
      <div class="pulse-panel-title">Repeated confusion</div>
      <div class="pulse-list" id="pulseConfusionList">
        <div class="pulse-empty">No repeated confusion yet.</div>
      </div>
    </section>
    <section class="pulse-panel">
      <div class="pulse-panel-title">Needs host answer</div>
      <div class="pulse-list" id="pulseHostList">
        <div class="pulse-empty">No host-only questions yet.</div>
      </div>
    </section>
  </div>
</main>

<script>
const feed = document.getElementById('feed');
const emptyState = document.getElementById('emptyState');
const filter = document.getElementById('filter');
const connStatus = document.getElementById('connStatus');
const stAnswered = document.getElementById('stAnswered');
const stForced = document.getElementById('stForced');
const stSkipped = document.getElementById('stSkipped');
const pulseMsgRate = document.getElementById('pulseMsgRate');
const pulseQRate = document.getElementById('pulseQRate');
const pulseSentiment = document.getElementById('pulseSentiment');
const pulseSentimentSub = document.getElementById('pulseSentimentSub');
const pulseThemes = document.getElementById('pulseThemes');
const pulseThemesSub = document.getElementById('pulseThemesSub');
const pulseConfusionList = document.getElementById('pulseConfusionList');
const pulseHostList = document.getElementById('pulseHostList');
const stats = { answered: 0, forced: 0, skipped: 0 };
let currentFilter = '';
// Decision filter: '' = all, 'answered' / 'forced' / 'skipped' = only that
// category. Toggled by clicking the header stat tiles.
let currentDecisionFilter = '';
const chatRowById = new Map(); // message_id -> card element
const chatRowIndex = new Map(); // "sender|text" -> card element
const pulseEvents = [];
const PULSE_WINDOW_MS = 5 * 60 * 1000;
const POSITIVE_WORDS = ['great', 'amazing', 'awesome', 'helpful', 'clear', 'understood', 'thanks', 'thank you', 'love', 'nice', 'good', 'excellent', 'perfect', 'wow'];
const NEGATIVE_WORDS = ['confused', 'confusing', 'not clear', 'unclear', 'lost', 'too fast', 'too slow', 'boring', 'stuck', "can't see", 'cant see', 'no audio', 'no sound', 'not working', 'issue', 'problem'];
const CONFUSION_WORDS = ['confused', 'confusing', 'not clear', 'unclear', 'lost', 'did not understand', "don't understand", 'dont understand', 'too fast', 'repeat', 'again', 'explain again'];
const HOST_ATTENTION_RULES = [
  { label: 'pricing', words: ['price', 'pricing', 'fee', 'fees', 'cost', 'pay', 'payment', 'discount', 'refund'] },
  { label: 'course', words: ['course', 'curriculum', 'syllabus', 'module', 'sprint', 'access', 'cohort'] },
  { label: 'logistics', words: ['recording', 'certificate', 'slides', 'link', 'email', 'when will', 'timing'] },
  { label: 'relevance', words: ['relevant for me', 'useful for me', 'for my business', 'for students', 'for beginners', 'non technical'] },
];
const STOPWORDS = new Set('the a an and or for to of in on at is are am was were be been being do does did can could would should will with without this that these those it its i me my we you your sir maam please how what why when where who which tell give show explain about from into'.split(' '));

function includesAny(text, words) {
  return words.some(w => text.includes(w));
}

function looksLikeQuestionText(text) {
  const low = text.trim().toLowerCase();
  if (!low) return false;
  if (low.includes('?')) return true;
  const first = low.split(/\\s+/)[0] || '';
  return ['how','what','why','when','where','who','which','is','are','do','does','did','can','could','will','would','should','explain'].includes(first);
}

function themeKey(text) {
  return text.toLowerCase()
    .replace(/https?:\\/\\/\\S+/g, ' ')
    .replace(/[^a-z0-9\\s]/g, ' ')
    .split(/\\s+/)
    .filter(w => w.length > 2 && !STOPWORDS.has(w))
    .slice(0, 6)
    .join(' ');
}

function hostAttentionLabel(text) {
  const low = text.toLowerCase();
  const rule = HOST_ATTENTION_RULES.find(r => r.words.some(w => low.includes(w)));
  return rule ? rule.label : '';
}

function renderRows(container, rows, emptyText, hostMode = false) {
  if (!rows.length) {
    container.innerHTML = '<div class="pulse-empty">' + escape(emptyText) + '</div>';
    return;
  }
  container.innerHTML = rows.map(r => {
    const label = hostMode ? '<span class="pulse-pill">' + escape(r.label) + '</span>' : '';
    return '<div class="pulse-row"><span>' + label + escape(r.text) + '</span><span class="pulse-count">' + r.count + '</span></div>';
  }).join('');
}

function recordPulse(evt) {
  if (evt.type !== 'chat_message' || evt.force_answer) return;
  const text = String(evt.text || '');
  const low = text.toLowerCase();
  const sentiment = includesAny(low, NEGATIVE_WORDS) ? -1 : (includesAny(low, POSITIVE_WORDS) ? 1 : 0);
  pulseEvents.push({
    ts: evt._ts || Date.now(),
    text,
    question: looksLikeQuestionText(text),
    sentiment,
    confusion: includesAny(low, CONFUSION_WORDS),
    hostLabel: hostAttentionLabel(text),
    theme: themeKey(text),
  });
  const cutoff = Date.now() - 60 * 60 * 1000;
  while (pulseEvents.length && pulseEvents[0].ts < cutoff) pulseEvents.shift();
  updatePulse();
}

function updatePulse() {
  const now = Date.now();
  const recent = pulseEvents.filter(e => e.ts >= now - PULSE_WINDOW_MS);
  const prev = pulseEvents.filter(e => e.ts < now - PULSE_WINDOW_MS && e.ts >= now - 2 * PULSE_WINDOW_MS);
  const msgRate = recent.length / 5;
  const qRate = recent.filter(e => e.question).length / 5;
  pulseMsgRate.textContent = msgRate.toFixed(1);
  pulseQRate.textContent = qRate.toFixed(1);

  const score = recent.reduce((s, e) => s + e.sentiment, 0);
  const prevScore = prev.reduce((s, e) => s + e.sentiment, 0);
  pulseSentiment.className = 'pulse-value';
  if (score <= -3) { pulseSentiment.textContent = 'negative'; pulseSentiment.classList.add('bad'); }
  else if (score >= 3) { pulseSentiment.textContent = 'positive'; pulseSentiment.classList.add('good'); }
  else { pulseSentiment.textContent = 'neutral'; }
  pulseSentimentSub.textContent = recent.length ? (score + ' net tone, last 5 min') : 'watching chat tone';

  const themeCounts = new Map();
  const confusionCounts = new Map();
  const hostCounts = new Map();
  for (const e of recent) {
    if (!e.theme || e.theme.length < 4) continue;
    themeCounts.set(e.theme, (themeCounts.get(e.theme) || 0) + 1);
    if (e.confusion || e.question) confusionCounts.set(e.theme, (confusionCounts.get(e.theme) || 0) + 1);
    if (e.hostLabel) {
      const key = e.hostLabel + '|' + e.theme;
      hostCounts.set(key, (hostCounts.get(key) || 0) + 1);
    }
  }
  const topThemes = [...themeCounts.entries()].filter(([, c]) => c >= 2).sort((a, b) => b[1] - a[1]).slice(0, 3);
  pulseThemes.textContent = topThemes.length ? topThemes.map(([t]) => t.split(' ').slice(0, 3).join(' ')).join(', ') : 'none yet';
  pulseThemesSub.textContent = topThemes.length ? topThemes.map(([, c]) => c + 'x').join(' · ') : 'repeated topics live';

  const topConfusion = [...confusionCounts.entries()].filter(([, c]) => c >= 3).sort((a, b) => b[1] - a[1])[0];
  if (topConfusion && topThemes.length === 0) {
    pulseThemes.textContent = topConfusion[0].split(' ').slice(0, 3).join(' ');
    pulseThemesSub.textContent = topConfusion[1] + ' confusion mentions';
  }
  renderRows(
    pulseConfusionList,
    [...confusionCounts.entries()]
      .filter(([, c]) => c >= 2)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([text, count]) => ({ text: text.split(' ').slice(0, 6).join(' '), count: count + ' mentions' })),
    'No repeated confusion yet.'
  );
  renderRows(
    pulseHostList,
    [...hostCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([key, count]) => {
        const [label, text] = key.split('|');
        return { label, text: text.split(' ').slice(0, 6).join(' '), count };
      }),
    'No host-only questions yet.',
    true
  );
}
setInterval(updatePulse, 15000);

document.querySelectorAll('.tab').forEach(tab => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
    document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
    tab.classList.add('active');
    document.getElementById(tab.dataset.view).classList.add('active');
  });
});

// Map a card's stored decision to a filter category (or null if uncategorized)
function decisionCategory(decision) {
  if (!decision) return null;
  if (decision === 'answered' || decision === 'answered_cached') return 'answered';
  if (decision === 'answered_forced') return 'forced';
  if (decision.startsWith('skipped')) return 'skipped';
  if (decision === 'send_failed') return 'skipped';
  return null;
}

// Single source of truth for card visibility: text filter AND decision
// filter both must pass for chat cards. Non-chat events (joins/leaves)
// always show — they don't have decisions.
function cardVisible(card) {
  if (currentFilter && !(card.dataset.text || '').includes(currentFilter)) return false;
  if (currentDecisionFilter) {
    const isChat = !!card.dataset.sender;
    if (!isChat) return false; // only chat cards have decisions; hide others when filtering
    const cat = decisionCategory(card.dataset.decision);
    if (cat !== currentDecisionFilter) return false;
  }
  return true;
}
function applyFilters() {
  for (const card of feed.children) {
    if (card === emptyState) continue;
    card.style.display = cardVisible(card) ? '' : 'none';
  }
  // Update the "showing only X" hint
  const hint = document.getElementById('filterHint');
  if (currentDecisionFilter) {
    hint.innerHTML = 'Showing only <b>' + currentDecisionFilter + '</b> · <a onclick="clearStatFilter()">show all</a>';
    hint.classList.add('visible');
  } else {
    hint.classList.remove('visible');
    hint.innerHTML = '';
  }
  // Update active stat highlights
  document.querySelectorAll('.stat').forEach(el => {
    el.classList.toggle('active', el.dataset.filter === currentDecisionFilter);
  });
}
function toggleStatFilter(name) {
  currentDecisionFilter = (currentDecisionFilter === name) ? '' : name;
  applyFilters();
}
function clearStatFilter() {
  currentDecisionFilter = '';
  applyFilters();
}

function rowKey(sender, text) {
  return (sender || '').toLowerCase().trim() + '|' + (text || '').trim();
}
function initials(name) {
  return (name || '?').trim().split(/\\s+/).slice(0, 2).map(w => w[0] || '').join('').toUpperCase() || '?';
}
function escape(s) { return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }

function tagInfo(decision) {
  if (!decision) return { cls: 'pending', label: 'pending' };
  if (decision === 'answered') return { cls: 'answered', label: 'Answered' };
  if (decision === 'answered_cached') return { cls: 'cached', label: 'Cache hit' };
  if (decision === 'answered_forced') return { cls: 'forced', label: 'Forced answer' };
  if (decision === 'skipped_self_echo') return { cls: 'skipped', label: 'Self-echo' };
  if (decision === 'skipped_quiet') return { cls: 'skipped', label: 'Paused' };
  if (decision === 'skipped_not_question') return { cls: 'skipped', label: 'Not a question' };
  if (decision === 'skipped_rate') return { cls: 'skipped', label: 'Rate limited' };
  if (decision === 'skipped_preflight') return { cls: 'skipped', label: 'Pre-flight blocked' };
  if (decision === 'skipped_brain' || decision === 'skipped_brain_forced') return { cls: 'skipped', label: 'LLM skipped' };
  if (decision === 'send_failed') return { cls: 'failed', label: 'Send failed' };
  if (decision.startsWith('skipped')) return { cls: 'skipped', label: decision.replace(/^skipped_/, '').replace(/_/g, ' ') };
  return { cls: 'pending', label: decision };
}

function statCategory(decision) {
  if (decision === 'answered' || decision === 'answered_cached') return 'answered';
  if (decision === 'answered_forced') return 'forced';
  if (decision && decision.startsWith('skipped') && decision !== 'skipped_self_echo') return 'skipped';
  return null;
}

function updateStats() {
  stAnswered.textContent = stats.answered;
  stForced.textContent = stats.forced;
  stSkipped.textContent = stats.skipped;
}

function setStatus(card, decision, reason) {
  const cell = card.querySelector('.status-cell');
  if (!cell) return;
  // Adjust running totals: subtract previous category if changing
  const prev = card.dataset.decision;
  if (prev) {
    const prevCat = statCategory(prev);
    if (prevCat) stats[prevCat] = Math.max(0, stats[prevCat] - 1);
  }
  card.dataset.decision = decision || '';
  const cat = statCategory(decision);
  if (cat) stats[cat]++;
  updateStats();
  // Re-apply filters in case a decision-filter is active — this card's
  // visibility might need to change now that its decision is known.
  if (currentDecisionFilter) card.style.display = cardVisible(card) ? '' : 'none';

  const info = tagInfo(decision);
  cell.innerHTML = '';
  const tag = document.createElement('span');
  tag.className = 'tag ' + info.cls;
  tag.textContent = info.label;
  cell.appendChild(tag);
  if (reason) {
    const r = document.createElement('div');
    r.className = 'reason';
    r.textContent = reason;
    cell.appendChild(r);
  }
  if (decision && decision.startsWith('skipped') && decision !== 'skipped_self_echo') {
    const btn = document.createElement('button');
    btn.className = 'force-btn';
    btn.innerHTML = 'Force answer <span class="arrow">↗</span>';
    btn.onclick = async () => {
      btn.disabled = true; btn.innerHTML = 'sending…';
      try {
        const r = await fetch('/force-answer', {
          method: 'POST',
          headers: {'Content-Type':'application/json'},
          body: JSON.stringify({
            message_id: card.dataset.messageId || null,
            sender_name: card.dataset.sender,
            text: card.dataset.msgtext,
          }),
        });
        if (!r.ok) throw new Error(await r.text());
        btn.innerHTML = 'awaiting reply…';
      } catch (e) {
        btn.disabled = false; btn.innerHTML = 'Retry <span class="arrow">↗</span>';
      }
    };
    cell.appendChild(btn);
  }
}

filter.addEventListener('input', () => {
  currentFilter = filter.value.toLowerCase();
  applyFilters();
});

function fmtTime(ts) {
  // Format the event's emit timestamp (passed from the bridge). Falls back
  // to "now" only if the event predates the _ts enrichment (shouldn't
  // happen after the buffered-history change).
  const d = ts ? new Date(ts) : new Date();
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

function deleteCard(card) {
  // Reverse-stat-counting: if this card had a tracked decision, decrement
  // the matching counter so the header stays accurate.
  const prev = card.dataset.decision;
  if (prev) {
    const cat = statCategory(prev);
    if (cat) { stats[cat] = Math.max(0, stats[cat] - 1); updateStats(); }
  }
  if (card.dataset.sender) chatRowIndex.delete(rowKey(card.dataset.sender, card.dataset.msgtext));
  if (card.dataset.messageId) chatRowById.delete(card.dataset.messageId);
  card.remove();
  // Restore empty state if feed is empty
  if (!feed.querySelector('.card')) feed.appendChild(emptyState);
}

function appendCard(evt) {
  // Remove empty state on first event
  if (emptyState && emptyState.parentNode) emptyState.remove();

  const card = document.createElement('div');
  card.className = 'card';
  // Use the bridge's enriched _ts so replayed history cards show their
  // ACTUAL emit time rather than the render time (which makes a batch
  // of replayed events all look like they happened at the same second).
  const ts = fmtTime(evt._ts);
  let html = '';

  if (evt.type === 'chat_message') {
    const sender = evt.sender_name || '(anonymous)';
    const senderInitials = initials(sender);
    const isForcedRerun = !!evt.force_answer;
    if (isForcedRerun) card.classList.add('forced-rerun');
    html = \`
      <div class="sender-avatar">\${escape(senderInitials)}</div>
      <div class="body">
        <div class="body-head">
          <span class="sender-name">\${escape(sender)}</span>
          \${evt.is_private ? '<span class="dm-tag">DM</span>' : ''}
          \${isForcedRerun ? '<span class="force-tag">Forced re-run</span>' : ''}
          <span class="timestamp">\${ts}</span>
        </div>
        <div class="message">\${escape(evt.text || '')}</div>
      </div>
      <div class="status-cell"><span class="tag pending">pending</span></div>
    \`;
    card.dataset.sender = sender;
    card.dataset.msgtext = evt.text || '';
    if (evt.message_id) {
      card.dataset.messageId = evt.message_id;
      chatRowById.set(evt.message_id, card);
    }
    card.dataset.text = (sender + ' ' + (evt.text || '')).toLowerCase();
    chatRowIndex.set(rowKey(sender, evt.text), card);
  } else if (evt.type === 'participant_joined') {
    card.classList.add('event-join');
    const name = evt.name || '';
    html = \`
      <div class="sender-avatar">\${escape(initials(name))}</div>
      <div class="body">
        <div class="body-head"><span class="sender-name">\${escape(name)}</span><span class="timestamp">\${ts}</span></div>
        <div class="event-text">joined as \${escape(evt.role || 'attendee')}</div>
      </div>
      <div></div>
    \`;
    card.dataset.text = (name + ' joined').toLowerCase();
  } else if (evt.type === 'participant_left') {
    card.classList.add('event-leave');
    const name = evt.name || '';
    html = \`
      <div class="sender-avatar">\${escape(initials(name))}</div>
      <div class="body">
        <div class="body-head"><span class="sender-name">\${escape(name)}</span><span class="timestamp">\${ts}</span></div>
        <div class="event-text">left</div>
      </div>
      <div></div>
    \`;
    card.dataset.text = (name + ' left').toLowerCase();
  } else if (evt.type === 'meeting_ended') {
    card.classList.add('event-ended');
    html = \`
      <div class="sender-avatar">⚑</div>
      <div class="body">
        <div class="body-head"><span class="sender-name">Meeting ended</span><span class="timestamp">\${ts}</span></div>
        <div class="event-text">bot left or page closed</div>
      </div>
      <div></div>
    \`;
    card.dataset.text = 'meeting ended';
  } else {
    return; // chat_status handled separately
  }
  card.innerHTML = html;
  // Delete button — top-right of every card, hidden until hover.
  // Removes the card from the dashboard only (doesn't affect Zoom or bot state).
  const delBtn = document.createElement('button');
  delBtn.className = 'delete-btn';
  delBtn.title = 'Remove from dashboard';
  delBtn.textContent = '×';
  delBtn.onclick = (e) => { e.stopPropagation(); deleteCard(card); };
  card.appendChild(delBtn);
  // Decision starts as null on a fresh chat_message — only becomes non-null
  // when its chat_status arrives. applyFilters() re-evaluates on every
  // status update via setStatus, so pending cards correctly reappear /
  // disappear when their decision lands.
  if (!cardVisible(card)) card.style.display = 'none';
  feed.insertBefore(card, feed.firstChild);
  // Cap at 500 cards
  while (feed.children.length > 500) {
    const removed = feed.removeChild(feed.lastChild);
    if (removed.dataset.sender) chatRowIndex.delete(rowKey(removed.dataset.sender, removed.dataset.msgtext));
    if (removed.dataset.messageId) chatRowById.delete(removed.dataset.messageId);
  }
}

// Track which event sequences we've already rendered (whether from
// /history replay or live SSE). Prevents the small race window where an
// event arrives via SSE during the /history fetch from double-appending.
const seenSeq = new Set();
function handleEvent(evt) {
  if (evt._seq != null) {
    if (seenSeq.has(evt._seq)) return;
    seenSeq.add(evt._seq);
  }
  if (evt.type === 'chat_status') {
    const key = rowKey(evt.sender_name, evt.text);
    const card = (evt.message_id && chatRowById.get(evt.message_id)) || chatRowIndex.get(key);
    if (card) setStatus(card, evt.decision, evt.reason);
    return;
  }
  // Extra guard against duplicates on chat_message: if the (sender, text)
  // key already exists in our index and the bridge did not provide a stable
  // message_id, skip — chat_status will update it.
  if (evt.type === 'chat_message') {
    const key = rowKey(evt.sender_name, evt.text);
    if (!evt.message_id && chatRowIndex.has(key)) return;
    recordPulse(evt);
  }
  appendCard(evt);
}

// Step 1: replay /history. Renders all past events in order so the
// dashboard reflects everything from the moment the bot joined.
let es = null;
async function bootstrap() {
  connStatus.innerHTML = '<span class="live-dot off"></span><span>loading history…</span>';
  try {
    const r = await fetch('/history', { cache: 'no-store' });
    if (r.ok) {
      const data = await r.json();
      // Replay oldest → newest. appendCard inserts each at the top, so
      // the LAST iteration ends up visually on top (correct).
      for (const evt of (data.events || [])) handleEvent(evt);
      connStatus.innerHTML = '<span class="live-dot on"></span><span>history loaded · ' + (data.events?.length || 0) + ' events</span>';
    }
  } catch {
    // Non-fatal — proceed to live stream
  }
  // Step 2: attach SSE for live events. Past sequences are already in
  // seenSeq so duplicates land safely.
  es = new EventSource('/events');
  es.onopen = () => { connStatus.innerHTML = '<span class="live-dot on"></span><span>connected · live</span>'; };
  es.onerror = () => { connStatus.innerHTML = '<span class="live-dot off"></span><span>disconnected · refresh</span>'; };
  es.onmessage = (e) => {
    let evt; try { evt = JSON.parse(e.data); } catch { return; }
    handleEvent(evt);
  };
}
bootstrap();

// Poll /info every 5s to keep header live
async function refreshInfo() {
  try {
    const r = await fetch('/info');
    if (!r.ok) return;
    const j = await r.json();
    document.getElementById('botName').textContent = j.bot_name || 'Om Asnani AI';
    document.getElementById('botAvatar').textContent = initials(j.bot_name || 'Om Asnani AI');
    const dot = document.getElementById('liveDot');
    const txt = document.getElementById('liveStatus');
    if (j.in_meeting) {
      dot.className = 'live-dot on';
      txt.textContent = 'LIVE · monitoring chat';
    } else {
      dot.className = 'live-dot off';
      txt.textContent = 'not in meeting';
    }
    const titleEl = document.getElementById('meetingTitle');
    if (j.meeting_title) {
      titleEl.textContent = j.meeting_title;
      titleEl.classList.remove('none');
    } else {
      titleEl.textContent = 'no meeting joined';
      titleEl.classList.add('none');
    }
    // Participants strip beneath the meeting title
    const pp = document.getElementById('meetingParticipants');
    if (pp) {
      const cur = j.participants_current;
      const peak = j.participants_peak;
      const peakOff = j.participants_peak_at_offset_ms;
      if (cur == null && !peak) {
        pp.innerHTML = '<span style="opacity:.5">👥 waiting for participant data…</span>';
      } else {
        const pctStr = (cur != null && peak) ? '<span class="pp-pct">(' + Math.round(cur / peak * 100) + '%)</span>' : '';
        const peakAtStr = peakOff != null ? '<span class="pp-sep">·</span> peak @ +' + fmtOffsetDash(peakOff) : '';
        pp.innerHTML =
          '👥 <span class="pp-cur">' + (cur != null ? fmtCountDash(cur) : '—') + '</span> live' +
          (peak ? ' <span class="pp-sep">·</span> peak <span class="pp-peak">' + fmtCountDash(peak) + '</span> ' + pctStr + ' ' + peakAtStr : '');
      }
    }
  } catch {}
}
function fmtCountDash(n) {
  if (n == null) return '—';
  if (n >= 1000) return (n / 1000).toFixed(n >= 10000 ? 0 : 1).replace(/\\.0$/, '') + 'K';
  return String(n);
}
function fmtOffsetDash(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  if (h > 0 && m > 0) return h + 'h' + m + 'm';
  if (h > 0) return h + 'h';
  return m + 'm';
}
refreshInfo();
setInterval(refreshInfo, 5000);
</script></body></html>`);
});

// GET /info — header data for the dashboard. Polled every few seconds.
app.get('/info', async (req, res) => {
  let liveTitle = meetingTitle;
  if (page) {
    try {
      const t = await page.title();
      if (t && t !== 'Zoom') liveTitle = t;
      meetingTitle = liveTitle;
    } catch {}
  }
  // T=0 for "minutes since meeting started": prefer RTMS host-Start ts,
  // fall back to bot's join ts. peak_at_offset_ms is null if we don't
  // have an anchor.
  const t0 = meetingStartedTs || joinedAt;
  const peakOffsetMs = (peakAt && t0) ? Math.max(0, peakAt - t0) : null;
  res.json({
    bot_name: botDisplayName || 'Om Asnani AI',
    meeting_title: liveTitle || null,
    in_meeting: !!page,
    join_state: joinState,
    join_error: joinError,
    joined_at: joinedAt,
    transcript_entries: transcriptBuffer.length,
    active_rtms_streams: rtmsConnections.size,
    participants_current: currentParticipants,
    participants_peak: peakParticipants || null,
    participants_peak_at: peakAt,
    participants_peak_at_offset_ms: peakOffsetMs,
  });
});

// POST /status — Python orchestrator reports the outcome of a chat message
// (answered, cache-hit, skipped-because-X). Bridge re-emits as a chat_status
// SSE event so the dashboard can tag the original row.
app.post('/status', (req, res) => {
  const { message_id, sender_name, text, decision, reason } = req.body || {};
  if (!sender_name || !text || !decision) {
    return res.status(400).json({ error: 'missing sender_name/text/decision' });
  }
  emit({
    type: 'chat_status',
    message_id: message_id || null,
    sender_name,
    text,
    decision,
    reason: reason || null,
  });
  res.json({ ok: true });
});

// POST /force-answer — dashboard "Force answer" button calls this. We
// re-emit the chat_message event with force_answer:true so the orchestrator
// re-runs its pipeline, bypassing handler-level filters (rate limit,
// question-shape, cache, self-echo, even the LLM's SKIP_REPLY rules).
app.post('/force-answer', (req, res) => {
  const { message_id, sender_name, text, sender_id } = req.body || {};
  if (!sender_name || !text) {
    return res.status(400).json({ error: 'missing sender_name/text' });
  }
  emit({
    type: 'chat_message',
    message_id: message_id ? `force_${message_id}_${Date.now()}` : undefined,
    sender_name,
    sender_id: sender_id || sender_name,
    sender_email: null,
    text,
    is_private: false,
    force_answer: true,
  });
  res.json({ ok: true });
});

app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    in_meeting: !!page,
    join_state: joinState,
    join_error: joinError,
    transcript_entries: transcriptBuffer.length,
    active_rtms_streams: rtmsConnections.size,
    rtms_configured: !!(
      process.env.ZOOM_CLIENT_ID &&
      process.env.ZOOM_CLIENT_SECRET &&
      process.env.ZOOM_WEBHOOK_SECRET_TOKEN
    ),
    meeting_started_ts: meetingStartedTs,
    meeting_started_iso: meetingStartedTs ? new Date(meetingStartedTs).toISOString() : null,
  });
});

// ---- Meeting state endpoint ----------------------------------------------
// Returns the moment the host clicked Start (set when meeting.rtms_started
// fires). Used by the Python orchestrator as the anchor for webinar-relative
// scheduled messages. null if RTMS hasn't fired yet for the current session.

app.get('/meeting-state', (req, res) => {
  res.json({
    meeting_started_ts: meetingStartedTs,
    meeting_started_iso: meetingStartedTs ? new Date(meetingStartedTs).toISOString() : null,
    meeting_uuid: meetingStartedUuid,
    rtms_connected: rtmsConnections.size > 0,
  });
});

// ---- Transcript -----------------------------------------------------------
// Returns the recent caption stream, joined as plain text.
// GET /transcript?seconds=180  → last 3 minutes (default).

function formatElapsed(ms) {
  // Prefix like "[1:23:45]" — hours:minutes:seconds elapsed since the
  // first entry in the requested window. Lets the LLM see absolute timing
  // and decide which mention is "most recent" by reading the bracket.
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `[${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}]`;
}

app.get('/transcript', (req, res) => {
  // Default 1 hour; allow up to 12 hours so the orchestrator can ask for
  // the full meeting context regardless of meeting length.
  const seconds = Math.max(10, Math.min(parseInt(req.query.seconds || '3600'), 43200));
  const cutoff = Date.now() - seconds * 1000;
  const entries = transcriptBuffer.filter(e => e.ts >= cutoff);
  const t0 = entries.length ? entries[0].ts : Date.now();
  // Each line: "[H:MM:SS] Speaker: text" — chronological, oldest first.
  // Format with elapsed timestamps relative to the start of the window so
  // the LLM can reason about recency directly.
  const text = entries.map(e => {
    const elapsed = formatElapsed(e.ts - t0);
    return e.speaker ? `${elapsed} ${e.speaker}: ${e.text}` : `${elapsed} ${e.text}`;
  }).join('\n');
  res.json({
    seconds,
    entry_count: entries.length,
    sources: Array.from(new Set(entries.map(e => e.source).filter(Boolean))),
    from: entries[0] ? new Date(entries[0].ts).toISOString() : null,
    to: entries.length ? new Date(entries[entries.length - 1].ts).toISOString() : null,
    transcript: text,
  });
});

// ---- Zoom RTMS webhook ---------------------------------------------------
// Receives meeting.rtms_started / meeting.rtms_stopped events from Zoom and
// opens an RTMS WebSocket whose transcript chunks merge into transcriptBuffer.
//
// Required env vars (in repo root .env, exported when this process runs):
//   ZOOM_CLIENT_ID
//   ZOOM_CLIENT_SECRET
//   ZOOM_WEBHOOK_SECRET_TOKEN

app.post('/zoom-webhook', (req, res) => {
  const secretToken = process.env.ZOOM_WEBHOOK_SECRET_TOKEN;
  const clientId = process.env.ZOOM_CLIENT_ID;
  const clientSecret = process.env.ZOOM_CLIENT_SECRET;

  if (!secretToken || !clientId || !clientSecret) {
    console.log('[rtms-webhook] missing env vars; rejecting');
    return res.status(500).json({ error: 'rtms env vars not configured' });
  }

  // Verify origin (skip strict verify for the validation challenge to keep
  // first-time setup easy; Zoom retries with proper signature on the real
  // events anyway).
  const isValidation = req.body && req.body.event === 'endpoint.url_validation';
  const sigOk = verifyWebhookSignature(req, secretToken);

  if (!sigOk && !isValidation) {
    console.log('[rtms-webhook] bad signature, rejecting');
    return res.status(401).json({ error: 'invalid signature' });
  }

  const event = req.body && req.body.event;
  const payload = (req.body && req.body.payload) || {};
  // RTMS webhook samples put fields directly under payload; some older
  // variants nest them under payload.object. Support both.
  const obj = payload.object && Object.keys(payload.object).length ? payload.object : payload;

  // 1. URL validation challenge — Zoom sends this when you save the webhook
  if (event === 'endpoint.url_validation') {
    const reply = buildUrlValidationResponse(payload.plainToken, secretToken);
    console.log('[rtms-webhook] url_validation challenge → replying');
    return res.status(200).json(reply);
  }

  // 2. Meeting started streaming
  if (event === 'meeting.rtms_started' || event === 'webinar.rtms_started') {
    const meetingUuid = obj.meeting_uuid || obj.webinar_uuid;
    const webinarUuid = event.startsWith('webinar.') ? meetingUuid : null;
    const streamId = obj.rtms_stream_id;
    const signalingUrl = obj.server_urls;
    if (!meetingUuid || !streamId || !signalingUrl) {
      console.log('[rtms-webhook] rtms_started missing fields', obj);
      return res.status(400).json({ error: 'missing fields' });
    }
    if (rtmsConnections.has(meetingUuid)) {
      console.log('[rtms-webhook] already connected for', meetingUuid);
      return res.json({ ok: true, note: 'already connected' });
    }
    // Record the moment the host actually started the meeting; this is the
    // authoritative T=0 for webinar-relative scheduled messages.
    meetingStartedTs = Date.now();
    meetingStartedUuid = meetingUuid;
    console.log('[rtms-webhook] rtms_started → connecting', { meetingUuid, signalingUrl });
    const conn = new RtmsConnection({
      clientId,
      clientSecret,
      meetingUuid: webinarUuid ? null : meetingUuid,
      webinarUuid,
      streamId,
      signalingUrl,
      onTranscript: (item) => appendTranscript(item, 'rtms'),
    });
    try {
      conn.start();
      rtmsConnections.set(meetingUuid, conn);
      return res.json({ ok: true });
    } catch (err) {
      conn.stop();
      console.error('[rtms-webhook] SDK join failed:', err.message);
      return res.status(502).json({ error: err.message });
    }
  }

  // 3. Meeting stopped streaming
  if (event === 'meeting.rtms_stopped' || event === 'webinar.rtms_stopped') {
    const meetingUuid = obj.meeting_uuid || obj.webinar_uuid;
    const conn = rtmsConnections.get(meetingUuid);
    if (conn) {
      conn.stop();
      rtmsConnections.delete(meetingUuid);
      console.log('[rtms-webhook] rtms_stopped → closed', meetingUuid);
    }
    // Clear the anchor so the next meeting starts fresh.
    if (meetingStartedUuid === meetingUuid) {
      meetingStartedTs = null;
      meetingStartedUuid = null;
    }
    return res.json({ ok: true });
  }

  // Other events: log + ack so Zoom doesn't retry
  console.log('[rtms-webhook] unhandled event', event);
  res.json({ ok: true });
});

// ---- Dismiss disclosure / simulive modals ---------------------------------
// Zoom occasionally overlays modals that block the chat UI:
//   - Simulive transition notice ("Transition simulive webinar to live...")
//   - Recording disclosure ("This meeting is being recorded...")
//   - "AI Companion is on" disclosure
//   - Browser-acceleration suggestion banner
// Each has a "Got it" / "OK" / "Continue" button. We click them so the
// chat panel + recipient picker become reachable. Safe to call repeatedly:
// no buttons matching → no clicks. Called both on join and as a recovery
// step before /can-send and /send_chat.
async function dismissBlockingModals(pg) {
  try {
    const clicked = await pg.evaluate(() => {
      const visible = (el) => el && el.offsetParent !== null;
      const buttons = Array.from(document.querySelectorAll('button')).filter(visible);
      const labels = [];
      const acceptRe = /^(got it|ok|okay|continue|i agree|accept|dismiss|close|i understand)$/i;
      for (const b of buttons) {
        const txt = (b.innerText || '').trim();
        if (acceptRe.test(txt)) { b.click(); labels.push(txt); }
      }
      // Also click any modal "X" close icon
      const xs = Array.from(document.querySelectorAll(
        'button.window-close, button[aria-label="Close"], i.zmicon-acc-no-outline'
      )).filter(visible);
      for (const x of xs) { x.click(); labels.push('×'); }
      return labels;
    });
    if (clicked && clicked.length) {
      console.log('[bridge] dismissed modals:', clicked.join(', '));
      await pg.waitForTimeout(400);
    }
  } catch (e) {
    // Non-fatal — modals may simply not exist
  }
}

// ---- Enable captions ----------------------------------------------------
// Best-effort click on "Show Captions" / "CC" toolbar button so the live
// caption stream renders into the DOM where our monitor can scrape it.

async function enableCaptions(pg) {
  // Quick check: if any caption text is already visible, captions are on
  const alreadyOn = await pg.$('[class*="live-transcription"], [class*="cc-content"], [class*="caption-container"]');
  if (alreadyOn) {
    console.log('[bridge] captions already on');
    return true;
  }

  const ccSelectors = [
    'button[aria-label="Show Captions"]',
    'button[aria-label*="caption" i]:not([aria-label*="setting" i])',
    'button[aria-label*="subtitle" i]',
    '.footer-button__cc',
  ];
  for (const sel of ccSelectors) {
    try {
      const el = await pg.$(sel);
      if (el) {
        await el.click();
        console.log('[bridge] clicked captions button via:', sel);
        await pg.waitForTimeout(800);
        // If a language picker dialog appears, dismiss with Escape;
        // captions usually start streaming regardless.
        try { await pg.keyboard.press('Escape'); } catch {}
        return true;
      }
    } catch {}
  }
  console.log('[bridge] could not find captions button — transcript will stay empty');
  return false;
}

// ---- Open chat panel ----------------------------------------------------

async function openChatPanel(pg) {
  // If chat panel is already open (textarea visible), do nothing
  const alreadyOpen = await pg.$('textarea.chat-box__chat-textarea, [class*="chat-box__chat-textarea"]');
  if (alreadyOpen) {
    console.log('[bridge] chat panel already open');
    return true;
  }

  const chatSelectors = [
    'button.footer-button__button[aria-label*="chat" i]',
    'button.footer-button__button',
    '.footer-chat-button button:not([class*="toggle"]):not([class*="settings"])',
    '[class*="footer-chat-button"] button:first-child',
    'button[aria-label="open the chat pane"]',
    'button[aria-label="Chat"]',
  ];
  for (const sel of chatSelectors) {
    try {
      const el = await pg.$(sel);
      if (el) {
        await el.click();
        console.log('[bridge] opened chat panel via:', sel);
        await pg.waitForTimeout(1500);
        return true;
      }
    } catch {}
  }
  console.log('[bridge] could not find chat button — will rely on tip monitor');
  return false;
}

// ---- Inject monitors into page ------------------------------------------

async function injectMonitors(pg) {
  // Shared dedup across BOTH monitors (tip + panel scan).
  // Each monitor has its own per-element 'seen' set, but the SAME message
  // is observed by both monitors AND can re-appear in DOM after virtualization.
  // Map<"sender|text", timestamp> — drop if seen within DEDUP_WINDOW_MS.
  // 30 min window: Zoom re-renders old chat rows when the user scrolls or
  // the panel virtualizes, and the DOM observer treats them as fresh. We
  // dedup the SAME (sender, text) pair for half an hour so virtualization
  // re-mounts don't produce duplicate emits to the orchestrator.
  // Map gets a periodic sweep below so it doesn't grow unbounded.
  const recent = new Map();
  const DEDUP_WINDOW_MS = 30 * 60 * 1000;

  // ---- Caption stream → transcriptBuffer ------------------------------
  try {
    await pg.exposeFunction('__bridgeOnTranscript', (speaker, text) => {
      if (!text || !text.trim()) return;
      const t = text.trim();
      if (t.length < 2) return;
      // Drop the obvious junk lines that appear in caption containers
      if (/^(captions|live transcript|cc|subtitle)$/i.test(t)) return;
      appendTranscript(
        { speaker: speaker || '', text: t, ts: Date.now() },
        'captions'
      );
    });
  } catch (e) {
    console.log('[bridge] __bridgeOnTranscript already exposed or error:', e.message);
  }

  // Expose callback for incoming chat
  try {
    await pg.exposeFunction('__bridgeOnChat', (sender, senderId, text) => {
      if (!text || !text.trim()) return;
      const t = text.trim();
      // Filter garbage: skip if text is just the sender name, a timestamp, or very short
      if (t === sender.trim()) return;
      if (/^\d{1,2}:\d{2}\s*(AM|PM)$/i.test(t)) return;
      if (t.length < 3) return;

      // Cross-monitor dedup
      const key = `${sender.trim()}|${t}`;
      const now = Date.now();
      const prev = recent.get(key);
      if (prev && now - prev < DEDUP_WINDOW_MS) {
        return; // duplicate within window
      }
      recent.set(key, now);
      // Sweep old entries occasionally so the map doesn't grow forever
      if (recent.size > 500) {
        for (const [k, ts] of recent) {
          if (now - ts > DEDUP_WINDOW_MS) recent.delete(k);
        }
      }

      console.log(`[bridge] chat from ${sender}: ${t}`);
      emit({
        type: 'chat_message',
        sender_name: sender,
        sender_id: senderId || sender,
        text: t,
        is_private: false,
      });
    });
  } catch (e) {
    // May already be exposed from a previous inject — that's fine
    console.log('[bridge] __bridgeOnChat already exposed or error:', e.message);
  }

  // Debug: dump chat-related DOM elements
  pg.on('console', msg => {
    const t = msg.text();
    if (t.startsWith('[ZOOM-DOM]') || t.startsWith('[bridge]')) console.log('[bridge-page]', t);
  });

  await pg.evaluate(() => {
    // ---- Debug dump (runs once after 3s) --------------------------------
    setTimeout(() => {
      const els = document.querySelectorAll(
        '[class*="chat"], [role="log"], [role="list"], [aria-label*="chat" i], .last-chat-message-tip__container'
      );
      els.forEach((el, i) => {
        if (i < 15) console.log(
          `[ZOOM-DOM] ${i} ${el.tagName}.${[...el.classList].join('.')} ` +
          `text="${(el.innerText || '').slice(0, 80).replace(/\n/g, ' ')}"`
        );
      });
    }, 3000);

    // ---- Strategy 1: floating "last message" tip -------------------------
    // This element appears whenever someone sends a message — no panel needed.
    // Structure: .last-chat-message-tip__container
    //              .last-chat-message-tip__from-to  → "From: Alice To: Everyone"
    //              .last-chat-message-tip__content  → message text
    {
      const seen = new Set();

      function checkTip() {
        const tip = document.querySelector(
          '.last-chat-message-tip__container, [class*="last-chat-message-tip"]'
        );
        if (!tip) return;

        // sender
        const fromEl = tip.querySelector(
          '.last-chat-message-tip__from-to, [class*="from-to"], [class*="sender"]'
        );
        // text
        const contentEl = tip.querySelector(
          '.last-chat-message-tip__content, [class*="tip__content"], [class*="message-content"]'
        );

        if (!fromEl || !contentEl) {
          // Fallback: try to parse the whole tip text
          const full = tip.innerText || '';
          const lines = full.split('\n').map(s => s.trim()).filter(Boolean);
          if (lines.length >= 2) {
            const sender = lines[0].replace(/^from:?\s*/i, '').replace(/\s+to\s+.*$/i, '').trim();
            const text = lines.slice(1).join(' ').trim();
            const key = `tip:${sender}:${text}`;
            if (!seen.has(key) && text.length >= 3 && text !== sender) {
              seen.add(key);
              setTimeout(() => seen.delete(key), 30000); // expire after 30s
              window.__bridgeOnChat(sender, sender, text);
            }
          }
          return;
        }

        const sender = fromEl.innerText
          .replace(/^from:?\s*/i, '')
          .replace(/\s+to\s+.*$/i, '')
          .trim();
        const text = contentEl.innerText.trim();
        const key = `tip:${sender}:${text}`;

        if (!seen.has(key) && text.length >= 3 && text !== sender) {
          seen.add(key);
          setTimeout(() => seen.delete(key), 30000);
          window.__bridgeOnChat(sender, sender, text);
        }
      }

      const tipObserver = new MutationObserver(checkTip);
      tipObserver.observe(document.body, { childList: true, subtree: true, characterData: true });
      setInterval(checkTip, 500);
      console.log('[bridge] tip monitor active');
    }

    // ---- Strategy 2: full chat panel messages (if panel opens) ----------
    {
      const seen2 = new Set();

      function getMessages() {
        const strategies = [
          () => document.querySelectorAll('[class*="chat-message--"]'),
          () => document.querySelectorAll('[class*="chatMessage"]'),
          () => document.querySelectorAll('[class*="chat-item"]'),
          () => document.querySelectorAll('[class*="chat-record"]'),
          () => {
            const c = document.querySelector(
              '[class*="chat-list"], [class*="chatList"], [class*="chat-container"], [class*="chat-panel"]'
            );
            return c ? c.querySelectorAll('li, [class*="message"]') : [];
          },
        ];
        for (const fn of strategies) {
          const els = fn();
          if (els && els.length > 0) return els;
        }
        return [];
      }

      function extractMessage(el) {
        const senderEl = el.querySelector(
          '[class*="sender"], [class*="name"], [class*="author"], [class*="display-name"]'
        );
        const textEl = el.querySelector(
          '[class*="text"], [class*="body"], [class*="content"], [class*="message-body"], p'
        );
        if (!senderEl || !textEl) {
          const full = el.innerText || '';
          const colon = full.indexOf(':');
          if (colon > 0 && colon < 50) {
            return {
              sender: full.slice(0, colon).trim(),
              text: full.slice(colon + 1).trim(),
            };
          }
          return null;
        }
        return {
          sender: senderEl.innerText.trim().replace(/:$/, ''),
          text: textEl.innerText.trim(),
        };
      }

      function scanPanel() {
        const msgs = getMessages();
        msgs.forEach((el) => {
          // Parse BEFORE dedup. Old code keyed on el.innerText, which
          // includes Zoom's volatile chunks (relative timestamps, focus
          // styles, etc) — virtualization re-mounts changed the text and
          // re-emitted the same message minutes apart. Keying on parsed
          // (sender, text) is content-only and immune to DOM jitter.
          const parsed = extractMessage(el);
          if (!parsed || !parsed.sender || !parsed.text) return;
          if (parsed.text.length < 3 || parsed.text === parsed.sender) return;
          const key = parsed.sender + '|' + parsed.text;
          if (seen2.has(key)) return;
          seen2.add(key);
          window.__bridgeOnChat(parsed.sender, parsed.sender, parsed.text);
        });
      }

      setInterval(scanPanel, 500);
      const panelObserver = new MutationObserver(scanPanel);
      panelObserver.observe(document.body, { childList: true, subtree: true });
      console.log('[bridge] panel monitor active');
    }

    // ---- Strategy 3: live captions / transcript -------------------------
    // Zoom web client renders captions inside containers like
    // .live-transcription-container, .cc-content, .caption-container,
    // or anything with class~="caption"/"transcription"/"subtitle".
    // Each caption "row" typically has a speaker name and a text portion.
    // Strategy: poll every 500ms, and for each row, extract speaker+text;
    // dedupe within the page (so we don't re-emit the same partial caption);
    // call window.__bridgeOnTranscript(speaker, text) on new ones.
    {
      const seenCap = new Map(); // key -> ts
      const CAP_DEDUP_MS = 60_000;

      function findCaptionRows() {
        const rootSelectors = [
          '[class*="live-transcription"]',
          '[class*="cc-content"]',
          '[class*="caption-container"]',
          '[class*="captions-container"]',
          '[class*="closed-caption"]',
          '[class*="caption-list"]',
          '[class*="transcript-container"]',
        ];
        let root = null;
        for (const sel of rootSelectors) {
          const el = document.querySelector(sel);
          if (el) { root = el; break; }
        }
        if (!root) return [];
        // Each caption "row" — try a few patterns
        const rowSelectors = [
          '[class*="caption-item"]',
          '[class*="transcript-item"]',
          '[class*="cc-item"]',
          'li',
          '[role="listitem"]',
        ];
        for (const rs of rowSelectors) {
          const rows = root.querySelectorAll(rs);
          if (rows && rows.length) return Array.from(rows);
        }
        // Fallback: lines split by newline within the root
        const txt = (root.innerText || '').split('\n').map(s => s.trim()).filter(Boolean);
        return txt.map(t => ({ __fakeFromText: t, innerText: t }));
      }

      function parseCaption(row) {
        // Real DOM element path
        if (row && row.querySelector) {
          const speakerEl =
            row.querySelector('[class*="speaker"]') ||
            row.querySelector('[class*="name"]') ||
            row.querySelector('[class*="user"]');
          const textEl =
            row.querySelector('[class*="text"]') ||
            row.querySelector('[class*="content"]') ||
            row.querySelector('[class*="message"]');
          if (speakerEl && textEl) {
            return {
              speaker: (speakerEl.innerText || '').trim().replace(/:$/, ''),
              text: (textEl.innerText || '').trim(),
            };
          }
          const full = (row.innerText || '').trim();
          // Heuristic: "Speaker Name: text"
          const m = full.match(/^([^:]{1,40}):\s*(.+)$/s);
          if (m) return { speaker: m[1].trim(), text: m[2].trim() };
          if (full) return { speaker: '', text: full };
        }
        // Fallback fake-from-text path
        if (row && row.__fakeFromText) {
          const full = row.__fakeFromText;
          const m = full.match(/^([^:]{1,40}):\s*(.+)$/s);
          if (m) return { speaker: m[1].trim(), text: m[2].trim() };
          return { speaker: '', text: full };
        }
        return null;
      }

      function scanCaptions() {
        const rows = findCaptionRows();
        const now = Date.now();
        for (const row of rows) {
          const parsed = parseCaption(row);
          if (!parsed || !parsed.text || parsed.text.length < 2) continue;
          const key = `${parsed.speaker}|${parsed.text}`;
          const prev = seenCap.get(key);
          if (prev && now - prev < CAP_DEDUP_MS) continue;
          seenCap.set(key, now);
          // Sweep
          if (seenCap.size > 1000) {
            for (const [k, ts] of seenCap) {
              if (now - ts > CAP_DEDUP_MS) seenCap.delete(k);
            }
          }
          if (typeof window.__bridgeOnTranscript === 'function') {
            window.__bridgeOnTranscript(parsed.speaker, parsed.text);
          }
        }
      }

      setInterval(scanCaptions, 500);
      const capObserver = new MutationObserver(scanCaptions);
      capObserver.observe(document.body, { childList: true, subtree: true });
      console.log('[bridge] caption monitor active');
    }
  });
}

// ---- Join ---------------------------------------------------------------

app.post('/join', async (req, res) => {
  const {
    meeting_id,
    password = '',
    display_name = 'Om Asnani AI',
    webinar_token = '',
  } = req.body;

  if (!meeting_id) return res.status(400).json({ error: 'meeting_id required' });

  // Surface to the dashboard header
  botDisplayName = display_name || botDisplayName;
  meetingTitle = '';
  joinState = 'joining';
  joinError = null;
  // CSAT scheduler picks the state up from disk next tick
  csatState = { loaded: false, launched: false, ended: false, shared: false };
  // Decide: continuation of same meeting (keep history) or fresh meeting
  // (start clean). If we have on-disk events for this meeting_id, this
  // is a rejoin — load them and resume the seq counter.
  const isRejoin = currentMeetingId === String(meeting_id);
  currentMeetingId = String(meeting_id);
  ensureMeetingDir(currentMeetingId);
  // Close prior write stream cleanly before swapping
  if (eventsFileStream) { try { eventsFileStream.end(); } catch {} eventsFileStream = null; }

  if (!isRejoin) {
    // Different meeting (or first join) — clear in-memory log and load
    // whatever's already on disk for this meeting_id (resumes a prior
    // session of the same meeting after a bridge restart).
    eventLog.length = 0;
    eventSeq = 0;
    const loaded = loadEventsFromDisk(currentMeetingId);
    if (loaded > 0) {
      console.log(`[persist] resumed meeting ${currentMeetingId}: ${loaded} prior events loaded`);
    }
    // joinedAt only resets on a brand-new meeting; rejoin preserves the
    // original meeting start so peak-time offsets stay meaningful.
    const existingState = readStateIfAny(currentMeetingId);
    joinedAt = (existingState && existingState.joined_at) || Date.now();
    admittedAt = (existingState && existingState.admitted_at) || null;
    // Restore peak from prior state so rejoin doesn't reset it
    if (existingState && existingState.participants_peak) {
      peakParticipants = existingState.participants_peak;
      peakAt = existingState.participants_peak_at || null;
    } else {
      peakParticipants = 0;
      peakAt = null;
    }
    currentParticipants = null;
  } else {
    // Same meeting being rejoined within the same bridge process —
    // history stays in memory, just resume the page session.
    console.log(`[persist] same-meeting rejoin: keeping ${eventLog.length} in-memory events`);
  }
  // Open the events.jsonl append stream for this meeting
  eventsFileStream = fs.createWriteStream(eventsFilePath(currentMeetingId), { flags: 'a' });
  snapshotState();

  // Respond immediately — join happens in background
  res.json({ ok: true });
  console.log('[bridge] starting background join for meeting', meeting_id);

  try {
    const launched = await botBrowser.launch(String(meeting_id));
    browser = launched.browser;
    page = launched.page;

    // Build join URL
    let url;
    if (webinar_token) {
      url = `https://app.zoom.us/wc/${meeting_id}/join?tk=${encodeURIComponent(webinar_token)}`;
    } else {
      url = `https://app.zoom.us/wc/join/${meeting_id}`;
      if (password) url += `?pwd=${encodeURIComponent(password)}`;
    }

    console.log('[bridge] navigating to Zoom webinar', meeting_id);
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });

    await botBrowser.join(page, display_name);
    admittedAt = admittedAt || Date.now();
    await botBrowser.saveEvidence(page, meeting_id, 'admitted');

    // Dismiss any disclosure / simulive / recording modals blocking the UI
    await dismissBlockingModals(page);

    // Open chat panel (best effort — tip monitor works without it)
    await openChatPanel(page);

    // Enable live captions (best effort — required for transcript context)
    await enableCaptions(page);

    // One more pass after chat/captions click — those interactions sometimes
    // surface fresh disclosure modals (e.g., "captions privacy" notice).
    await dismissBlockingModals(page);

    // Inject all monitors
    await injectMonitors(page);

    page.on('close', () => {
      // NOTE: page.on('close') is unreliable as a "session ended" signal.
      // Chromium/Zoom occasionally closes the page mid-meeting (web-client
      // navigation glitches, memory hiccups, headless detection). We emit
      // the SSE event so the orchestrator knows, but do NOT exit the bridge
      // process — that decision belongs to /leave (called explicitly during
      // orchestrator shutdown).
      emit({ type: 'meeting_ended' });
      // Mark this meeting as ended on disk immediately so the directory
      // doesn't show it as "live" for the next 60 seconds while the
      // manager's staleness check waits.
      page = null;
      snapshotState();
      console.log('[bridge] page closed — staying alive, waiting for next /join or /leave');
    });

    const port = process.env.BRIDGE_PORT || '8765';
    const dashUrl = `http://127.0.0.1:${port}/dashboard`;
    console.log('[bridge] joined and monitoring chat');
    joinState = 'joined';
    joinError = null;
    snapshotState();
    console.log('');
    console.log('  ╭──────────────────────────────────────────────────────────────╮');
    console.log('  │  Live dashboard for this meeting:                            │');
    console.log(`  │  ${dashUrl.padEnd(60)}│`);
    console.log('  │  (chat events, status tags, force-answer buttons)            │');
    console.log('  ╰──────────────────────────────────────────────────────────────╯');
    console.log('');
  } catch (err) {
    console.error('[bridge] join error:', err.message);
    if (page) await botBrowser.saveEvidence(page, meeting_id, 'failed').catch(() => {});
    joinState = 'failed';
    joinError = err.message;
    try { if (page) await page.close(); } catch {}
    page = null;
    try { if (browser) await browser.close(); } catch {}
    browser = null;
    snapshotState();
    emit({ type: 'meeting_ended' });
  }
});

// ---- Select recipient in chat dropdown ----------------------------------

async function selectRecipient(pg, to) {
  // "to" is either a person's display name OR a channel name like
  // "hosts and panelists" / "everyone".
  const toggle = await pg.$('.chat-receiver-list__receiver, [class*="chat-receiver-list__receiver"]');
  if (!toggle) {
    console.log('[bridge] no recipient dropdown found');
    return false;
  }

  await toggle.click();
  await pg.waitForTimeout(500);

  const items = await pg.$$('a.chat-receiver-list__menu-item, [class*="chat-receiver-list__menu-item"]');
  const target = to.toLowerCase().trim();
  const wantChannel = target === 'hosts and panelists' || target === 'everyone';

  for (const item of items) {
    const txt = ((await item.innerText()) || '').toLowerCase().trim();
    let matched;
    if (wantChannel) {
      // Channel mode: match exact text only, no fuzzy / truncation matching
      matched = txt === target;
    } else {
      // Person mode: fuzzy match by name, but exclude channel rows
      matched =
        (txt === target ||
         txt.startsWith(target.slice(0, 12)) ||
         target.startsWith(txt.slice(0, 12))) &&
        txt !== 'hosts and panelists' &&
        txt !== 'everyone';
    }
    if (matched) {
      await item.click();
      console.log('[bridge] selected recipient:', txt);
      await pg.waitForTimeout(300);
      return true;
    }
  }

  // Zoom webinar chat often lists only channels in the receiver dropdown.
  // A direct recipient is selected by clicking that person's sender name on
  // one of their chat rows. Try that path before reporting failure.
  await pg.keyboard.press('Escape');
  await pg.waitForTimeout(200);
  if (!wantChannel) {
    const selectedFromMessage = await pg.evaluate((requestedName) => {
      const normalize = (value) => String(value || '').trim().toLowerCase();
      const requested = normalize(requestedName);
      const senders = Array.from(document.querySelectorAll(
        '.chat-item__sender[data-name], [class*="chat-item__sender"][data-name]'
      )).reverse();
      const sender = senders.find((el) => {
        const name = normalize(el.getAttribute('data-name') || el.getAttribute('title') || el.innerText);
        return name === requested;
      });
      if (!sender) return false;
      sender.click();
      return true;
    }, to);

    if (selectedFromMessage) {
      await pg.waitForTimeout(400);
      const confirmed = await pg.evaluate((requestedName) => {
        const recv = document.querySelector(
          '.chat-receiver-list__receiver, [class*="chat-receiver-list__receiver"]'
        );
        return !!recv && (recv.innerText || '').trim().toLowerCase() === requestedName.trim().toLowerCase();
      }, to);
      if (confirmed) {
        console.log('[bridge] selected direct recipient from chat row:', to);
        return true;
      }
    }
  }

  console.log('[bridge] recipient not in dropdown:', to);
  return false;
}

// ---- Pre-flight delivery check ------------------------------------------
// Cheap probe: can we currently send a chat? Used by the orchestrator to
// avoid paying for an LLM call when the bridge can't deliver (modals
// blocking, page disconnected, recipient picker missing). Does NOT click
// the dropdown — only checks DOM presence so it's safe to call frequently.
app.get('/can-send', async (req, res) => {
  if (!page) return res.json({ ok: false, reason: 'not in meeting' });
  try {
    await dismissBlockingModals(page);
    await openChatPanel(page);
    await page.waitForTimeout(200);
    const requestedTo = String(req.query.to || 'everyone').trim();
    const state = await page.evaluate((requestedName) => {
      const normalize = (value) => String(value || '').trim().toLowerCase();
      const target = normalize(requestedName);
      const ta = document.querySelector(
        'textarea.chat-box__chat-textarea, textarea[class*="chat-box__chat-textarea"]'
      );
      const recv = document.querySelector(
        '.chat-receiver-list__receiver, [class*="chat-receiver-list__receiver"]'
      );
      const currentTo = recv ? (recv.innerText || '').trim() : null;
      const menuItems = Array.from(document.querySelectorAll(
        'a.chat-receiver-list__menu-item, [class*="chat-receiver-list__menu-item"]'
      ));
      const targetInMenu = menuItems.some((el) => normalize(el.innerText) === target);
      const targetInMessages = Array.from(document.querySelectorAll(
        '.chat-item__sender[data-name], [class*="chat-item__sender"][data-name]'
      )).some((el) => normalize(
        el.getAttribute('data-name') || el.getAttribute('title') || el.innerText
      ) === target);
      const targetAvailable = normalize(currentTo) === target || targetInMenu || targetInMessages;
      return {
        hasTextarea: !!(ta && ta.offsetParent !== null),
        hasReceiver: !!(recv && recv.offsetParent !== null),
        currentTo: currentTo ? currentTo.slice(0, 60) : null,
        targetAvailable,
      };
    }, requestedTo);
    const ok = state.hasTextarea && state.hasReceiver && state.targetAvailable;
    let reason = null;
    if (!state.hasTextarea) reason = 'chat textarea not visible';
    else if (!state.hasReceiver) reason = 'recipient picker not visible';
    else if (!state.targetAvailable) reason = `recipient '${requestedTo}' is not available`;
    res.json({
      ok,
      reason,
      current_to: state.currentTo,
    });
  } catch (err) {
    res.json({ ok: false, reason: err.message });
  }
});

// ---- Send chat ----------------------------------------------------------

app.post('/send_chat', async (req, res) => {
  if (!page) return res.status(400).json({ error: 'not in meeting' });

  const { text, to = 'everyone' } = req.body;
  if (!text) return res.status(400).json({ error: 'text required' });

  try {
    // Defensive: dismiss any modals that may have surfaced since we joined
    await dismissBlockingModals(page);
    // Make sure chat panel is open
    await openChatPanel(page);
    await page.waitForTimeout(800);

    // Always select and confirm the requested recipient. The previous chat
    // leaves Zoom's receiver sticky, so even "everyone" must be selected
    // explicitly. Never fall back to another person or channel: that leaks a
    // directed answer to the wrong audience while falsely reporting success.
    const toLow = (to || 'everyone').toLowerCase();
    const ok = await selectRecipient(page, toLow === 'everyone' ? 'everyone' : to);
    if (!ok) {
      const err = `recipient '${to}' could not be selected and confirmed — refusing to send`;
      console.log('[bridge] send_chat refused:', err);
      return res.status(400).json({ error: err });
    }

    // Type and send: use execCommand (React-friendly) then real Playwright Enter
    const focused = await page.evaluate((msg) => {
      // Try real <textarea> first — scope every selector to textarea so we
      // don't accidentally match the wrapper div .chat-box__chat-textarea-wrapper
      const ta = document.querySelector(
        'textarea.chat-box__chat-textarea, textarea[class*="chat-box__chat-textarea"], textarea[placeholder*="message" i], textarea[placeholder*="Type" i]'
      );
      if (ta && typeof ta.select === 'function') {
        ta.focus();
        ta.select();
        document.execCommand('insertText', false, msg);
        return true;
      }
      // Fallback: any visible contenteditable in a chat-box-like container
      const ce = document.querySelector('[class*="chat-box"] [contenteditable="true"], [contenteditable="true"][class*="chat"]');
      if (ce && ce.getBoundingClientRect().width > 50) {
        ce.focus();
        document.execCommand('selectAll');
        document.execCommand('insertText', false, msg);
        return true;
      }
      return false;
    }, text);

    if (focused) {
      await page.waitForTimeout(200);
      // Press Enter on the input itself. Zoom can show a misleading
      // "You cannot chat with <person>" notice even after it has accepted
      // that person as the receiver. That notice can steal page-level focus,
      // so page.keyboard.press() may do nothing while still returning OK.
      const input = page.locator(
        'textarea.chat-box__chat-textarea, textarea[class*="chat-box__chat-textarea"], textarea[placeholder*="message" i], textarea[placeholder*="Type" i]'
      ).first();
      await input.press('Enter');
      await page.waitForTimeout(350);

      let remaining = await input.inputValue().catch(() => '');
      if (remaining.trim()) {
        // One focused retry handles the warning animation/focus transition.
        await input.focus();
        await input.press('Enter');
        await page.waitForTimeout(350);
        remaining = await input.inputValue().catch(() => '');
      }
      if (remaining.trim()) {
        throw new Error(
          `Zoom did not accept the message for '${to}'; text remained in the compose box`
        );
      }
      console.log('[bridge] sent and compose cleared for confirmed recipient:', to);
    } else {
      throw new Error('Could not find chat input');
    }

    res.json({ ok: true, delivered_to: to });
  } catch (err) {
    console.error('[bridge] send_chat error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ---- Leave --------------------------------------------------------------

app.post('/leave', async (req, res) => {
  try {
    if (page) {
      try {
        await page.click('[aria-label*="leave" i], button:has-text("Leave")', {
          timeout: 3000,
        });
        await page.waitForTimeout(1000);
      } catch {}
      await page.close();
      page = null;
    }
    if (browser) {
      await browser.close();
      browser = null;
    }
    joinState = 'idle';
    joinError = null;
    emit({ type: 'meeting_ended' });
    // Mark this meeting as ended on disk so the directory shows it
    // greyed-out / archived. Close the events stream cleanly.
    snapshotState();
    if (eventsFileStream) { try { eventsFileStream.end(); } catch {} eventsFileStream = null; }
  } catch {}
  res.json({ ok: true });
});

// ---- Polls + host actions -----------------------------------------------
// All of these require the bot to be a co-host (or alternative_host) in the
// meeting. As a plain panelist Zoom hides the host toolbar entries these
// functions click on. See README "Co-host setup" section.
//
// Each endpoint returns 200 on success, 400 if not in meeting / not co-host,
// 500 if the DOM click sequence failed (selector mismatch, panel didn't open,
// etc.). On 500 we also dump a screenshot to /tmp for selector debugging.

async function dumpDiag(page, label) {
  try {
    const path = `/tmp/zoom-bridge-action-${label}-${Date.now()}.png`;
    await page.screenshot({ path, fullPage: true });
    console.log(`[bridge-diag] screenshot for failed ${label}: ${path}`);
  } catch {}
}

async function clickFirstMatching(page, selectors, opts = {}) {
  for (const sel of selectors) {
    try {
      const el = await page.$(sel);
      if (el) {
        await el.click(opts);
        return sel;
      }
    } catch {}
  }
  return null;
}

async function openPollsPanel(page) {
  const alreadyOpen = await page.$(
    '[class*="polls-list"], [class*="poll-card"], [class*="poll-item"], [aria-label="Polls and Quizzes"]'
  );
  if (alreadyOpen) return true;
  const sel = await clickFirstMatching(page, [
    'button[aria-label="Polls" i]',
    'button[aria-label*="poll" i]:not([aria-label*="setting" i])',
    '.footer-button-base__button[aria-label*="poll" i]',
  ]);
  if (!sel) return false;
  await page.waitForTimeout(800);
  return true;
}

async function hasCohostControls(page) {
  return page.evaluate(() => {
    const polls = document.querySelector(
      'button[aria-label="Polls" i], button[aria-label*="poll" i]:not([aria-label*="setting" i])'
    );
    const muteAll = document.querySelector('button[aria-label*="mute all" i]');
    return Boolean(polls || muteAll);
  });
}

async function requireCohostForPolls(page, res) {
  if (await hasCohostControls(page)) return true;
  res.status(403).json({
    error: 'Zoom requires the bot to be host or co-host before it can control polls',
    code: 'COHOST_REQUIRED',
  });
  return false;
}

async function getPollList(page) {
  const opened = await openPollsPanel(page);
  if (!opened) return [];
  return await page.evaluate(() => {
    const rootSelectors = [
      '[class*="polls-list"]',
      '[class*="poll-list"]',
      '[class*="polls-container"]',
      '[class*="poll-card-list"]',
    ];
    let root = null;
    for (const s of rootSelectors) {
      const el = document.querySelector(s);
      if (el) { root = el; break; }
    }
    const scope = root || document.body;
    const items = scope.querySelectorAll('[class*="poll-card"], [class*="poll-item"], li[class*="poll"]');
    const out = [];
    items.forEach((it) => {
      const titleEl =
        it.querySelector('[class*="poll-title"], [class*="poll-name"], h3, h4, [class*="title"]') ||
        it;
      const title = (titleEl.innerText || '').trim().split('\n')[0];
      const status = (() => {
        const s = (it.innerText || '').toLowerCase();
        if (s.includes('in progress') || s.includes('launched')) return 'active';
        if (s.includes('ended') || s.includes('share results')) return 'ended';
        return 'idle';
      })();
      if (title) out.push({ title, status });
    });
    return out;
  });
}

async function clickPollRowButton(page, pollTitle, buttonText) {
  // Resolve a unique full title in this bot's own meeting. Never act on a
  // substring or the first of two identically named polls.
  const opened = await openPollsPanel(page);
  if (!opened) return false;
  return await page.evaluate(({ title, btnText }) => {
    const normalize = value => String(value || '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
    const titleLow = normalize(title);
    const btnLow = btnText.trim().toLowerCase();
    const items = document.querySelectorAll(
      '[class*="poll-card"], [class*="poll-item"], li[class*="poll"]'
    );
    const matches = [...items].filter(it => {
      const titleEl = it.querySelector('[class*="poll-title"], [class*="poll-name"], h3, h4, [class*="title"]') || it;
      return normalize((titleEl.innerText || '').trim().split('\n')[0]) === titleLow;
    });
    if (matches.length !== 1) return false;
    const buttons = [...matches[0].querySelectorAll('button')].filter(b => {
      const bt = (b.innerText || b.getAttribute('aria-label') || '').toLowerCase();
      return bt.includes(btnLow);
    });
    if (buttons.length !== 1) return false;
    buttons[0].click();
    return true;
  }, { title: pollTitle, btnText: buttonText });
}

app.get('/polls', async (req, res) => {
  if (!page) return res.status(400).json({ error: 'not in meeting' });
  try {
    if (!await requireCohostForPolls(page, res)) return;
    const polls = await getPollList(page);
    res.json({ polls, count: polls.length });
  } catch (err) {
    console.error('[bridge] /polls error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post('/polls/launch', async (req, res) => {
  if (!page) return res.status(400).json({ error: 'not in meeting' });
  const { title } = req.body || {};
  if (!title) return res.status(400).json({ error: 'title required' });
  try {
    if (!await requireCohostForPolls(page, res)) return;
    const ok = await clickPollRowButton(page, title, 'launch');
    if (!ok) {
      await dumpDiag(page, 'poll-launch');
      return res.status(409).json({ error: `poll title must match exactly one poll in this webinar with a launch button: ${title}` });
    }
    console.log('[bridge] launched poll:', title);
    // A confirmation modal may appear in some Zoom versions; press Enter to confirm
    try { await page.keyboard.press('Enter'); } catch {}
    res.json({ ok: true });
  } catch (err) {
    console.error('[bridge] launch_poll error:', err.message);
    await dumpDiag(page, 'poll-launch');
    res.status(500).json({ error: err.message });
  }
});

app.post('/polls/end', async (req, res) => {
  if (!page) return res.status(400).json({ error: 'not in meeting' });
  const { title } = req.body || {};
  if (!title) return res.status(400).json({ error: 'title required' });
  try {
    if (!await requireCohostForPolls(page, res)) return;
    const ok = await clickPollRowButton(page, title, 'end poll')
            || await clickPollRowButton(page, title, 'end');
    if (!ok) {
      await dumpDiag(page, 'poll-end');
      return res.status(409).json({ error: `poll title must match exactly one active poll in this webinar: ${title}` });
    }
    console.log('[bridge] ended poll:', title);
    try { await page.keyboard.press('Enter'); } catch {}
    res.json({ ok: true });
  } catch (err) {
    console.error('[bridge] end_poll error:', err.message);
    await dumpDiag(page, 'poll-end');
    res.status(500).json({ error: err.message });
  }
});

app.post('/polls/share-results', async (req, res) => {
  if (!page) return res.status(400).json({ error: 'not in meeting' });
  const { title } = req.body || {};
  if (!title) return res.status(400).json({ error: 'title required' });
  try {
    if (!await requireCohostForPolls(page, res)) return;
    const ok = await clickPollRowButton(page, title, 'share results')
            || await clickPollRowButton(page, title, 'share');
    if (!ok) {
      await dumpDiag(page, 'poll-share');
      return res.status(409).json({ error: `poll title must match exactly one ended poll in this webinar: ${title}` });
    }
    console.log('[bridge] shared poll results:', title);
    res.json({ ok: true });
  } catch (err) {
    console.error('[bridge] share_results error:', err.message);
    await dumpDiag(page, 'poll-share');
    res.status(500).json({ error: err.message });
  }
});

// ---- Host action helpers -------------------------------------------------

async function openMoreMenu(page) {
  const sel = await clickFirstMatching(page, [
    'button[aria-label="More"]',
    'button[aria-label*="more" i]',
    'button.footer-button-more',
    '.footer-button-base__button[aria-label*="more" i]',
  ]);
  if (!sel) return false;
  await page.waitForTimeout(400);
  return true;
}

async function clickMenuItemByText(page, text) {
  return await page.evaluate((wantedLow) => {
    const wanted = wantedLow.toLowerCase();
    const items = document.querySelectorAll(
      '[role="menuitem"], [class*="menu-item"], [class*="dropdown"] a, [class*="dropdown"] button, .zm-modal__row, li[role="menuitem"]'
    );
    for (const el of items) {
      const t = (el.innerText || el.getAttribute('aria-label') || '').toLowerCase();
      if (t.includes(wanted)) {
        el.click();
        return true;
      }
    }
    return false;
  }, text.toLowerCase());
}

async function openParticipantsPanel(page) {
  const alreadyOpen = await page.$(
    '[class*="participants-section-container"], [class*="participants-list"], [aria-label="Participants"]'
  );
  if (alreadyOpen) return true;
  const sel = await clickFirstMatching(page, [
    'button[aria-label="Participants"]',
    'button[aria-label*="participant" i]',
    '.footer-button-base__button[aria-label*="participant" i]',
  ]);
  if (!sel) return false;
  await page.waitForTimeout(500);
  return true;
}

app.post('/actions/disable-reactions', async (req, res) => {
  if (!page) return res.status(400).json({ error: 'not in meeting' });
  try {
    const opened = await openMoreMenu(page);
    if (!opened) throw new Error('More menu not found');
    const ok = await clickMenuItemByText(page, 'disable reactions') ||
               await clickMenuItemByText(page, 'turn off reactions');
    try { await page.keyboard.press('Escape'); } catch {}
    if (!ok) { await dumpDiag(page, 'disable-reactions'); throw new Error('Disable Reactions menu item not found'); }
    res.json({ ok: true });
  } catch (err) {
    console.error('[bridge] disable_reactions error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post('/actions/enable-reactions', async (req, res) => {
  if (!page) return res.status(400).json({ error: 'not in meeting' });
  try {
    const opened = await openMoreMenu(page);
    if (!opened) throw new Error('More menu not found');
    const ok = await clickMenuItemByText(page, 'enable reactions') ||
               await clickMenuItemByText(page, 'turn on reactions');
    try { await page.keyboard.press('Escape'); } catch {}
    if (!ok) { await dumpDiag(page, 'enable-reactions'); throw new Error('Enable Reactions menu item not found'); }
    res.json({ ok: true });
  } catch (err) {
    console.error('[bridge] enable_reactions error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post('/actions/lower-all-hands', async (req, res) => {
  if (!page) return res.status(400).json({ error: 'not in meeting' });
  try {
    const opened = await openParticipantsPanel(page);
    if (!opened) throw new Error('Participants panel not found');
    // Some versions: there's a "..." kebab on participants; others have direct buttons
    const direct = await clickMenuItemByText(page, 'lower all hands');
    if (direct) return res.json({ ok: true });
    // Try opening kebab/More within Participants panel
    await clickFirstMatching(page, [
      '[class*="participants-section-container"] [aria-label*="more" i]',
      '[class*="participants"] button[aria-label*="more" i]',
      '[class*="participants"] [class*="more"]',
    ]);
    await page.waitForTimeout(300);
    const ok = await clickMenuItemByText(page, 'lower all hands');
    if (!ok) { await dumpDiag(page, 'lower-hands'); throw new Error('Lower All Hands not found'); }
    res.json({ ok: true });
  } catch (err) {
    console.error('[bridge] lower_all_hands error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post('/actions/mute-all', async (req, res) => {
  if (!page) return res.status(400).json({ error: 'not in meeting' });
  try {
    const opened = await openParticipantsPanel(page);
    if (!opened) throw new Error('Participants panel not found');
    let ok = await clickMenuItemByText(page, 'mute all');
    if (!ok) {
      // Try the "..." kebab path
      await clickFirstMatching(page, [
        '[class*="participants-section-container"] [aria-label*="more" i]',
        '[class*="participants"] button[aria-label*="more" i]',
      ]);
      await page.waitForTimeout(300);
      ok = await clickMenuItemByText(page, 'mute all');
    }
    if (!ok) { await dumpDiag(page, 'mute-all'); throw new Error('Mute All not found'); }
    // Confirmation modal in many Zoom versions
    try { await page.keyboard.press('Enter'); } catch {}
    res.json({ ok: true });
  } catch (err) {
    console.error('[bridge] mute_all error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Co-host privilege detection — checks if the toolbar exposes host-only
// controls (Polls button is the simplest tell). Used by the orchestrator
// at startup to warn loudly if the bot lacks co-host.
app.get('/actions/cohost-status', async (req, res) => {
  if (!page) return res.status(400).json({ error: 'not in meeting' });
  try {
    const isCoHost = await hasCohostControls(page);
    res.json({ is_cohost: isCoHost });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---- Runtime eval (debug) -----------------------------------------------

app.post('/eval', async (req, res) => {
  if (!page) return res.status(400).json({ error: 'not in meeting' });
  const { code } = req.body;
  if (!code) return res.status(400).json({ error: 'code required' });
  try {
    const result = await page.evaluate(new Function(code));
    res.json({ ok: true, result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---- Participant scraper ------------------------------------------------
// Reads the participant count shown in the Zoom web client toolbar
// (e.g., "2.6K Participants") every PARTICIPANT_SCRAPE_INTERVAL_MS.
// Updates current/peak/peakAt module state. /info exposes the values.
async function scrapeParticipants() {
  if (!page) return;
  try {
    const n = await page.evaluate(() => {
      // Try a few selectors. The toolbar button rendering changes between
      // Zoom versions, so we scan candidates and parse the first number.
      const candidates = [
        ...document.querySelectorAll('button[aria-label*="participant" i]'),
        ...document.querySelectorAll('[class*="footer-button-participants"]'),
        ...document.querySelectorAll('[class*="participants-button"]'),
      ];
      for (const el of candidates) {
        const txt = (el.innerText || el.getAttribute('aria-label') || '').trim();
        // Match "2.6K" / "2,400" / "1234"
        const m = txt.match(/(\d+(?:[.,]\d+)?)\s*(K|k)?/);
        if (m) {
          let v = parseFloat(m[1].replace(/,/g, ''));
          if (m[2]) v *= 1000;
          if (v > 0) return Math.round(v);
        }
      }
      return null;
    });
    if (n != null && n > 0) {
      currentParticipants = n;
      if (n > peakParticipants) {
        peakParticipants = n;
        peakAt = Date.now();
      }
    }
  } catch {
    // Page may be navigating or torn down; ignore.
  }
}
setInterval(scrapeParticipants, PARTICIPANT_SCRAPE_INTERVAL_MS);

// ---- Start --------------------------------------------------------------

const PORT = parseInt(process.env.BRIDGE_PORT || '8765');
const HOST = process.env.BRIDGE_HOST || '127.0.0.1';
const rtmsHost = process.env.BRIDGE_PUBLIC_HOST || `127.0.0.1:${PORT}`;
app.listen(PORT, HOST, () => {
  console.log(`[node-bridge] listening on ${HOST}:${PORT}`);
  const haveRtms =
    !!process.env.ZOOM_CLIENT_ID &&
    !!process.env.ZOOM_CLIENT_SECRET &&
    !!process.env.ZOOM_WEBHOOK_SECRET_TOKEN;
  if (haveRtms) {
    console.log(`[node-bridge] RTMS configured. Webhook endpoint: POST http://${rtmsHost}/zoom-webhook`);
    console.log('[node-bridge] Expose this URL via ngrok/HTTPS and register it in your Zoom Marketplace app.');
  } else {
    console.log('[node-bridge] RTMS not configured (missing ZOOM_CLIENT_ID/SECRET/WEBHOOK_SECRET_TOKEN in .env)');
  }
});
