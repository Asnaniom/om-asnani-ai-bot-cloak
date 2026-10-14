const fs = require('fs');
const path = require('path');

function readEvents(meetingsDir, meetingId) {
  const fp = path.join(meetingsDir, String(meetingId), 'events.jsonl');
  if (!fs.existsSync(fp)) return [];
  return fs.readFileSync(fp, 'utf8').split('\n').filter(Boolean).map(line => {
    try { return JSON.parse(line); } catch { return null; }
  }).filter(Boolean);
}

function buildMeetingReport(state, events, stats = {}) {
  const startedAt = Number(state.joined_at || 0) || null;
  const endedAt = Number(state.ended_at || state.last_seen_at || 0) || null;
  const durationSeconds = startedAt && endedAt
    ? Math.max(0, Math.round((endedAt - startedAt) / 1000))
    : null;
  const questions = events
    .filter(e => e.type === 'chat_message' && String(e.sender_name || '').toLowerCase() !== 'me')
    .filter(e => /\?|\b(?:what|why|how|when|where|which|who|can|could|would|should|is|are|do|does|will)\b/i.test(String(e.text || '')))
    .slice(-20)
    .map(e => ({ sender: e.sender_name || '', text: e.text || '', at: e._ts || null }));
  const report = {
    version: 1,
    generated_at: Date.now(),
    meeting_id: String(state.meeting_id || ''),
    meeting_title: state.meeting_title || null,
    status: state.status || null,
    joined_at: startedAt,
    ended_at: endedAt,
    duration_seconds: durationSeconds,
    participants: {
      current: state.webhook_participants_current ?? state.participants_current ?? null,
      peak: state.webhook_participants_peak ?? state.participants_peak ?? null,
      peak_at: state.webhook_participants_peak_at ?? state.participants_peak_at ?? null,
    },
    chat: {
      messages: stats.chat_messages || 0,
      answered: stats.answered_total || 0,
      skipped: stats.skipped || 0,
      failed: stats.failed || 0,
      forced: stats.forced || 0,
      pending: stats.pending || 0,
      response_rate: stats.chat_messages
        ? Math.round(((stats.answered_total || 0) / stats.chat_messages) * 1000) / 10
        : 0,
      repeat_questions: stats.repeat_questions || [],
      recent_questions: questions,
    },
  };
  return report;
}

function formatSlackReport(report, phase) {
  const title = report.meeting_title || `Meeting ${report.meeting_id}`;
  const peak = report.participants.peak ?? '—';
  if (phase === 'started') return `🟢 ${title} started. Bot joined successfully.`;
  if (phase === 'attendance') {
    const current = report.participants.current ?? '—';
    return `📊 ${title}: ${current} live, peak ${peak}, ${report.chat.messages} chat messages, ${report.chat.answered} answered.`;
  }
  const mins = report.duration_seconds == null ? '—' : Math.round(report.duration_seconds / 60);
  return `✅ ${title} ended. Duration ${mins} min · peak ${peak} · ${report.chat.messages} chat messages · ${report.chat.answered} answered · ${report.chat.failed} failed.`;
}

class SlackLifecycleReporter {
  constructor({ webhookUrl, stateFile, intervalMinutes = 30, post }) {
    this.webhookUrl = String(webhookUrl || '').trim();
    this.stateFile = stateFile;
    this.intervalMs = Math.max(1, Number(intervalMinutes) || 30) * 60_000;
    this.post = post || this._post.bind(this);
    this.state = this._load();
  }

  get configured() { return Boolean(this.webhookUrl); }

  _load() {
    try { return JSON.parse(fs.readFileSync(this.stateFile, 'utf8')); }
    catch { return { by_meeting: {} }; }
  }

  _save() {
    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
    const tmp = `${this.stateFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2));
    fs.renameSync(tmp, this.stateFile);
  }

  async _post(text) {
    const response = await fetch(this.webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    });
    if (!response.ok) throw new Error(`Slack webhook HTTP ${response.status}`);
  }

  async tick(meetings, reportFor) {
    if (!this.configured) return;
    const now = Date.now();
    for (const meeting of meetings) {
      const id = String(meeting.meeting_id);
      const entry = this.state.by_meeting[id] || (this.state.by_meeting[id] = {});
      const report = reportFor(meeting);
      if (meeting.status === 'live') {
        if (!entry.started_at) {
          await this.post(formatSlackReport(report, 'started'));
          entry.started_at = now;
          entry.last_attendance_at = now;
        } else if (now - Number(entry.last_attendance_at || 0) >= this.intervalMs) {
          await this.post(formatSlackReport(report, 'attendance'));
          entry.last_attendance_at = now;
        }
      } else if (entry.started_at && !entry.ended_at) {
        await this.post(formatSlackReport(report, 'ended'));
        entry.ended_at = now;
      } else if (!entry.started_at && !entry.ended_at) {
        // Historical meeting first seen after manager startup: do not spam Slack.
        entry.ended_at = now;
        entry.suppressed_historical = true;
      }
    }
    this._save();
  }
}

module.exports = {
  SlackLifecycleReporter,
  buildMeetingReport,
  formatSlackReport,
  readEvents,
};
