const fs = require('fs');
const path = require('path');
const crypto = require('node:crypto');

const VERSION = 3;
const BACKOFF_MS = 10 * 60 * 1000;

function createZoomReports({ meetingsDir, getToken, fetchImpl = fetch, now = Date.now }) {
  const metaPath = id => /^\d{8,15}$/.test(String(id)) ? path.join(meetingsDir, String(id), 'report_meta.json') : path.join(meetingsDir, '_occurrence_reports', crypto.createHash('sha256').update(String(id)).digest('hex') + '.json');
  const readMeta = id => { try { return JSON.parse(fs.readFileSync(metaPath(id), 'utf8')); } catch { return null; } };
  const saveMeta = (id, meta) => { fs.mkdirSync(path.dirname(metaPath(id)), { recursive: true }); fs.writeFileSync(metaPath(id), JSON.stringify(meta, null, 2)); };
  const encoded = id => {const value=String(id);return encodeURIComponent(value.startsWith('/')||value.includes('//')?encodeURIComponent(value):value);};
  async function zoomGet(token, url) {
    const response = await fetchImpl('https://api.zoom.us/v2' + url, { headers: { Authorization: `Bearer ${token}` } });
    if (!response.ok) { const error = new Error(`Zoom HTTP ${response.status}: ${(await response.text().catch(() => '')).slice(0, 160)}`); error.status = response.status; throw error; }
    return response.json();
  }
  async function allPages(token, base, key) {
    const rows = []; let next = ''; const seen = new Set();
    do {
      const sep = base.includes('?') ? '&' : '?';
      const result = await zoomGet(token, `${base}${sep}page_size=300${next ? '&next_page_token=' + encodeURIComponent(next) : ''}`);
      rows.push(...(result[key] || []));
      next = result.next_page_token || '';
      if (next && seen.has(next)) throw new Error('Zoom repeated a report page token');
      seen.add(next);
    } while (next);
    return rows;
  }
  function historyLink(start) {
    const date = new Date(start);
    if (!start || Number.isNaN(date.getTime())) return null;
    const from = date.toISOString().slice(0, 10);
    const to = new Date(date.getTime() + 86400000).toISOString().slice(0, 10);
    const domain = process.env.ZOOM_REPORT_DOMAIN || 'zoom.us';
    return `https://${domain}/account/report?isPersonal=true#/usageReports/historyMeeting?dateFrom=${from}&dateTo=${to}&featureForQueryList=&firstSortValue=&lastSortValue=&page=1&showPersonal=true`;
  }
  async function fetchMeta(id, { force = false, type = 'webinar' } = {}) {
    const cached = readMeta(id);
    if (!force && cached?.ok && cached.v === VERSION && cached.type === type) return cached;
    if (!force && cached && !cached.ok && now() - cached.fetched_at < BACKOFF_MS) return cached;
    const token = await getToken();
    if (!token) return { ok: false, reason: 's2s_not_configured', fetched_at: now() };
    const meta = { meeting_id: String(id), type, fetched_at: now() };
    try {
      const resource = type === 'meeting' ? 'meetings' : 'webinars';
      const detail = await zoomGet(token, `/report/${resource}/${encoded(id)}`);
      Object.assign(meta, { topic: detail.topic || null, uuid: detail.uuid || null, host_email: detail.user_email || null, start_time: detail.start_time || null, duration: detail.duration || null, zoom_url: null });
      try { const p = await zoomGet(token, `/report/${resource}/${encoded(id)}/participants?page_size=1`); meta.attendee_sessions = typeof p.total_records === 'number' ? p.total_records : null; } catch { meta.attendee_sessions = null; }
      if (type === 'webinar') { try { const r = await zoomGet(token, `/webinars/${encoded(id)}/registrants?status=approved&page_size=1`); meta.registrants_total = typeof r.total_records === 'number' ? r.total_records : null; } catch { meta.registrants_total = null; } }
      Object.assign(meta, { ok: true, v: VERSION });
    } catch (error) { Object.assign(meta, { ok: false, reason: 'detail: ' + error.message }); }
    saveMeta(id, meta);
    return meta;
  }
  async function ensureEndedMeta(meetings) {
    for (const meeting of meetings) {
      if (meeting.status !== 'ended') continue;
      await fetchMeta(meeting.meeting_id);
    }
  }
  function cell(value) { const text = value == null ? '' : String(value); return /[",\n\r]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text; }
  const row = values => values.map(cell).join(',') + '\r\n';
  async function attendeesCsv(token, id, type = 'webinar') {
    const resource = type === 'meeting' ? 'meetings' : 'webinars';
    const sessions = await allPages(token, `/report/${resource}/${encoded(id)}/participants`, 'participants');
    const people = new Map();
    for (const [index, item] of sessions.entries()) {
      const email = (item.user_email || '').trim().toLowerCase();
      const userId = item.user_id || item.participant_user_id || item.id;
      const key = email ? 'email:' + email : userId ? 'uid:' + userId : 'session:' + index;
      const person = people.get(key) || { name: item.name || '', email: item.user_email || '', sessions: 0, duration: 0, first: null, last: null };
      person.sessions++; person.duration += Number(item.duration) || 0;
      if (!person.name) person.name = item.name || '';
      const join = Date.parse(item.join_time), leave = Date.parse(item.leave_time);
      if (Number.isFinite(join)) person.first = person.first == null ? join : Math.min(person.first, join);
      if (Number.isFinite(leave)) person.last = person.last == null ? leave : Math.max(person.last, leave);
      people.set(key, person);
    }
    let csv = row(['Name', 'Email', 'Sessions', 'Total Minutes', 'First Join (UTC)', 'Last Leave (UTC)']);
    for (const person of [...people.values()].sort((a, b) => b.duration - a.duration)) csv += row([person.name, person.email, person.sessions, Math.round(person.duration / 60), person.first == null ? '' : new Date(person.first).toISOString(), person.last == null ? '' : new Date(person.last).toISOString()]);
    return csv;
  }
  async function registrantsCsv(token, id) {
    let csv = row(['First Name', 'Last Name', 'Email', 'Status', 'Registered (UTC)', 'City', 'Country', 'Job Title', 'Org']);
    for (const status of ['approved', 'pending', 'denied']) {
      let registrants;
      try { registrants = await allPages(token, `/webinars/${encoded(id)}/registrants?status=${status}`, 'registrants'); }
      catch (error) { if (status === 'approved') throw error; else continue; }
      for (const person of registrants) csv += row([person.first_name, person.last_name, person.email, status, person.create_time, person.city, person.country, person.job_title, person.org]);
    }
    return csv;
  }
  return { readMeta, fetchMeta, ensureEndedMeta, attendeesCsv, registrantsCsv };
}

module.exports = { createZoomReports };
