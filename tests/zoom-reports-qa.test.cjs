const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createZoomReports } = require('../bridge/manager/zoom-reports');

function fixture(t, fetchImpl, now = () => 1_000_000) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zoom-reports-qa-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return createZoomReports({ meetingsDir: dir, getToken: async () => 'test-token', fetchImpl, now });
}
function json(data, status = 200) {
  return { ok: status < 400, status, json: async () => data, text: async () => JSON.stringify(data) };
}

test('attendee CSV combines sessions across pages and escapes names', async t => {
  const urls = [];
  const reports = fixture(t, async (url, options) => {
    urls.push(url);
    assert.equal(options.headers.Authorization, 'Bearer test-token');
    const query = new URL(url).searchParams;
    return query.has('next_page_token')
      ? json({ participants: [{ user_email: 'ALICE@example.com', name: 'Alice', duration: 121, join_time: '2026-09-19T10:20:00Z', leave_time: '2026-09-19T10:22:01Z' }] })
      : json({ participants: [{ user_email: 'alice@example.com', name: 'Alice, "A"', duration: 60, join_time: '2026-09-19T10:00:00Z', leave_time: '2026-09-19T10:01:00Z' }], next_page_token: 'second page' });
  });
  const csv = await reports.attendeesCsv('test-token', '123');
  assert.match(urls[1], /next_page_token=second%20page/);
  assert.equal(csv.split('\r\n').filter(Boolean).length, 2);
  assert.match(csv, /"Alice, ""A""",alice@example.com,2,3,2026-09-19T10:00:00.000Z,2026-09-19T10:22:01.000Z/);
});

test('meeting occurrence report and CSV use meeting endpoints with its UUID', async t => {
  const urls = [];
  const reports = fixture(t, async url => { urls.push(String(url)); return String(url).includes('/participants') ? json({ participants: [], total_records: 2 }) : json({ topic: 'Meeting run', start_time: '2026-09-18T10:00:00Z' }); });
  const meta = await reports.fetchMeta('/meeting//run', { type: 'meeting' });
  assert.equal(meta.ok, true);
  assert.equal(meta.type, 'meeting');
  await reports.attendeesCsv('test-token', '/meeting//run', 'meeting');
  assert.ok(urls.every(url => url.includes('/report/meetings/%252Fmeeting%252F%252Frun')));
  assert.equal(urls.some(url => url.includes('/registrants')), false);
});

test('registrant CSV includes all statuses and pages', async t => {
  const urls = [];
  const reports = fixture(t, async url => {
    urls.push(url);
    const query = new URL(url).searchParams;
    const status = query.get('status');
    const page = query.get('next_page_token');
    if (status === 'approved' && !page) return json({ registrants: [{ first_name: 'A', email: 'a@example.com' }], next_page_token: 'p2' });
    if (status === 'approved' && page) return json({ registrants: [{ first_name: 'B', email: 'b@example.com' }] });
    if (status === 'pending') return json({ registrants: [{ first_name: 'C', email: 'c@example.com' }] });
    return json({ registrants: [{ first_name: 'D', email: 'd@example.com' }] });
  });
  const csv = await reports.registrantsCsv('test-token', '123');
  assert.equal(csv.split('\r\n').filter(Boolean).length, 5);
  assert.match(csv, /A,,a@example.com,approved/);
  assert.match(csv, /B,,b@example.com,approved/);
  assert.match(csv, /C,,c@example.com,pending/);
  assert.match(csv, /D,,d@example.com,denied/);
  assert.equal(urls.length, 4);
});

test('metadata caches successful counts and retries failed detail after backoff', async t => {
  let time = 1_000_000;
  let fail = true;
  const urls = [];
  const reports = fixture(t, async url => {
    urls.push(url);
    if (url.endsWith('/report/webinars/123')) return fail ? json({ message: 'processing' }, 404) : json({ topic: 'Workshop', start_time: '2026-09-19T12:00:00Z' });
    if (url.includes('/participants')) return json({ total_records: 7 });
    return json({ total_records: 10 });
  }, () => time);
  const failure = await reports.fetchMeta('123');
  assert.equal(failure.ok, false);
  fail = false;
  await reports.fetchMeta('123');
  assert.equal(urls.length, 1);
  time += 600_001;
  const success = await reports.fetchMeta('123');
  assert.equal(success.attendee_sessions, 7);
  assert.equal(success.registrants_total, 10);
  assert.equal(success.zoom_url, null);
  await reports.fetchMeta('123');
  assert.equal(urls.length, 4);
});

test('report HTTP failure propagates and repeated page tokens stop pagination', async t => {
  const reports = fixture(t, async url => {
    if (url.includes('/participants')) return json({ participants: [], next_page_token: 'same' });
    return json({ message: 'forbidden' }, 403);
  });
  await assert.rejects(reports.attendeesCsv('test-token', '123'), /repeated a report page token/);
  await assert.rejects(reports.registrantsCsv('test-token', '123'), /Zoom HTTP 403/);
});
