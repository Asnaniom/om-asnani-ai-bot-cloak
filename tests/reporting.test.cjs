const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  buildMeetingReport,
  formatSlackReport,
  SlackLifecycleReporter,
} = require('../bridge/manager/reporting');

test('meeting report summarizes attendance, response outcomes, and questions', () => {
  const report = buildMeetingReport({
    meeting_id: '123', meeting_title: 'Cloud Workshop', status: 'ended',
    joined_at: 1_000, ended_at: 121_000, participants_peak: 42,
  }, [
    {type:'chat_message', sender_name:'Asha', text:'What is RAG?', _ts:10_000},
    {type:'chat_message', sender_name:'Me', text:'RAG is retrieval augmented generation.', _ts:11_000},
  ], {chat_messages:1, answered_total:1, skipped:0, failed:0, forced:0, pending:0});
  assert.equal(report.duration_seconds, 120);
  assert.equal(report.participants.peak, 42);
  assert.equal(report.chat.response_rate, 100);
  assert.deepEqual(report.chat.recent_questions.map(q => q.text), ['What is RAG?']);
  assert.match(formatSlackReport(report, 'ended'), /Cloud Workshop ended/);
});

test('Slack lifecycle sends start, attendance, and end once', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'om-slack-report-'));
  t.after(() => fs.rm(dir, {recursive:true, force:true}));
  const sent = [];
  const reporter = new SlackLifecycleReporter({
    webhookUrl: 'https://example.invalid/hook',
    stateFile: path.join(dir, 'state.json'),
    intervalMinutes: 1,
    post: async text => sent.push(text),
  });
  const live = {meeting_id:'1', meeting_title:'Office Hours', status:'live'};
  const ended = {...live, status:'ended'};
  const make = meeting => buildMeetingReport(meeting, [], {});
  await reporter.tick([live], make);
  assert.equal(sent.length, 1);
  reporter.state.by_meeting['1'].last_attendance_at = Date.now() - 61_000;
  await reporter.tick([live], make);
  assert.equal(sent.length, 2);
  await reporter.tick([ended], make);
  await reporter.tick([ended], make);
  assert.equal(sent.length, 3);
  assert.match(sent[0], /started/);
  assert.match(sent[1], /live/);
  assert.match(sent[2], /ended/);
});
