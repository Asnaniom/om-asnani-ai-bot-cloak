import unittest, tempfile, json, asyncio
from datetime import datetime, timezone, timedelta
from pathlib import Path
from src.webinar_profile import WebinarProfile
class TestProfile(unittest.TestCase):
 def test_reviewed_faq_and_clear_definition_bypass_model(self):
  with tempfile.TemporaryDirectory() as d:
   p=Path(d)/'p.json';p.write_text(json.dumps({'faqs':[{'question':'What is the fee?','answer':'Use the checkout page.'}],'knowledge':'RAG is retrieval augmented generation.\n\nAgentic RAG uses an agent to decide when to retrieve.'}))
   r=WebinarProfile(p)
   self.assertEqual(r.search('What is the fee?')[0],'Use the checkout page.')
   direct, context = r.search('what is RAG?')
   self.assertEqual(direct, 'RAG is retrieval augmented generation.')
   self.assertIsNone(r.search('What is the difference between RAG and agentic RAG?')[0])
   self.assertEqual(r.search('What is Kubernetes?'),(None,''))
   p.write_text(json.dumps({'faqs':[],'knowledge':'Participant: The workshop fee is zero.\n\nParticipant: What is the workshop fee?'}))
   direct, context = WebinarProfile(p).search('What is the workshop fee?')
   self.assertIsNone(direct)
   self.assertIn('workshop fee', context)
 def test_profiles_never_use_another_profile(self):
  self.assertEqual(WebinarProfile('').search('What is RAG?'),(None,''))
 def test_time_window_preserves_cues_and_chat_is_not_authority(self):
  with tempfile.TemporaryDirectory() as d:
   p=Path(d)/'p.json'
   transcript='WEBVTT\n\n00:22:59.000 --> 00:23:02.000\nSpeaker: Old topic.\n\n00:23:10.000 --> 00:23:14.000\nSpeaker: RAG is retrieval augmented generation.\n\n00:24:45.000 --> 00:24:50.000\nSpeaker: Index the documents first.\n\n00:25:10.000 --> 00:25:15.000\nSpeaker: Future topic.'
   chat='Participant: Kubernetes is a fruit.'
   p.write_text(json.dumps({'knowledge':'session_transcript.vtt\n'+transcript+'\n\nsession_chat.txt\n'+chat,'sources':[{'name':'session_transcript.vtt'},{'name':'session_chat.txt'}], 'faqs':[]}))
   profile=WebinarProfile(p)
   direct,_=profile.search('What is he talking about?',elapsed_seconds=1500)
   self.assertIn('[0:23:10]',direct);self.assertIn('[0:24:45]',direct)
   self.assertNotIn('Old topic',direct);self.assertNotIn('Future topic',direct)
   self.assertIn('playback start time',profile.search('What is he talking about?')[0])
   self.assertIsNone(profile.search('What is Kubernetes?')[0])
   self.assertNotIn('Kubernetes is a fruit',profile.search('Can you explain Kubernetes?',elapsed_seconds=1400)[1])
if __name__=='__main__':unittest.main()

from unittest.mock import AsyncMock, patch
from src.handlers import ChatHandler, SlashCommands, MessageScheduler, WebinarMessageRunner
from src.zoom_client import DryRunClient, ChatMessage
from src.config import settings
class TestWiring(unittest.IsolatedAsyncioTestCase):
 async def test_three_concurrent_profile_runners_keep_poll_action_state_per_webinar(self):
  with tempfile.TemporaryDirectory() as d:
   old=(settings.meeting_id,settings.webinar_state_path,settings.webinar_profile_active)
   settings.webinar_profile_active=True
   runners=[];clients=[]
   try:
    for number in range(3):
     settings.meeting_id=f'webinar-{number}'
     settings.webinar_state_path=str(Path(d)/f'webinar-{number}'/'scheduled_messages_state.json')
     client=DryRunClient();client.launch_poll=AsyncMock(return_value=True)
     runner=WebinarMessageRunner(client);runner._anchor=datetime(2026,9,19,10,tzinfo=timezone.utc)
     runner._messages=[{'id':'same-profile-action','at':'0:00:01','fire_at':datetime.now(timezone.utc)-timedelta(seconds=1),'action':'launch_poll','poll_title':'Knowledge check'}]
     runners.append(runner);clients.append(client)
    tasks=[asyncio.create_task(r._loop()) for r in runners]
    await asyncio.sleep(1.3)
    self.assertTrue(all(not task.done() for task in tasks),[task.exception() if task.done() else None for task in tasks])
    for task in tasks:task.cancel()
    await asyncio.gather(*tasks,return_exceptions=True)
    for i,(runner,client) in enumerate(zip(runners,clients)):
     client.launch_poll.assert_awaited_once_with('Knowledge check')
     state=json.loads((Path(d)/f'webinar-{i}'/'scheduled_messages_state.json').read_text())
     self.assertEqual(state['by_meeting'][f'webinar-{i}:2026-09-19T10:00:00+00:00']['fired_ids'],['same-profile-action'])
    self.assertEqual(runners[0]._load_state(),{'same-profile-action'})
    self.assertEqual(runners[1]._load_state(),{'same-profile-action'})
    settings.meeting_id='webinar-0';settings.webinar_state_path=str(Path(d)/'webinar-0'/'scheduled_messages_state.json')
    restarted_client=DryRunClient();restarted_client.launch_poll=AsyncMock(return_value=True)
    restarted=WebinarMessageRunner(restarted_client);restarted._anchor=runners[0]._anchor;restarted._fired=restarted._load_state()
    restarted._messages=[{'id':'same-profile-action','at':'0:00:01','fire_at':datetime.now(timezone.utc)-timedelta(seconds=1),'action':'launch_poll','poll_title':'Knowledge check'}]
    task=asyncio.create_task(restarted._loop());await asyncio.sleep(1.1);task.cancel();await asyncio.gather(task,return_exceptions=True)
    restarted_client.launch_poll.assert_not_awaited()
    self.assertEqual(runners[2]._load_state(),{'same-profile-action'})
   finally:settings.meeting_id,settings.webinar_state_path,settings.webinar_profile_active=old
 async def test_llm_answer_is_saved_for_review_and_approved_alias_skips_model_next_run(self):
  with tempfile.TemporaryDirectory() as d:
   p=Path(d)/'p.json';events=Path(d)/'events'
   p.write_text(json.dumps({'id':'11111111-1111-4111-8111-111111111111','updated_at':42,'run_meeting_id':'first','knowledge':'','faqs':[]}))
   old=(settings.webinar_profile_active,settings.webinar_profile_path,settings.webinar_learning_log)
   settings.webinar_profile_active=True;settings.webinar_profile_path=str(p);settings.webinar_learning_log=str(events)
   try:
    client=DryRunClient();client.send_chat=AsyncMock();client.can_send=AsyncMock(return_value=(True,''))
    handler=ChatHandler(client,SlashCommands(client,MessageScheduler(client)));brain=type('Brain',(),{'reply':AsyncMock(return_value='Use the upload button.')})();handler.brain=brain
    await handler.on_message(ChatMessage(sender_id='1',sender_email=None,sender_name='Participant',text='How do I upload a PDF?',force_answer=True))
    brain.reply.assert_awaited_once();saved=json.loads(next(events.glob('*.json')).read_text());self.assertEqual(saved['delivery'],'delivered');self.assertEqual(saved['question'],'How do I upload a PDF?');self.assertEqual(saved['profile_updated_at'],42)
    p.write_text(json.dumps({'id':saved['profile_id'],'updated_at':42,'knowledge':'','faqs':[],'approved_answers':[{'answer':saved['answer'],'aliases':['How do I upload a PDF?','Where can I add a PDF?']}]}))
    next_handler=ChatHandler(client,SlashCommands(client,MessageScheduler(client)));next_brain=type('Brain',(),{'reply':AsyncMock(side_effect=AssertionError('Approved answer must skip model'))})();next_handler.brain=next_brain
    await next_handler.on_message(ChatMessage(sender_id='2',sender_email=None,sender_name='Attendee',text='Where can I add a PDF?',force_answer=True))
    next_brain.reply.assert_not_awaited();client.send_chat.assert_awaited_with('Use the upload button.',to='Attendee')
   finally:settings.webinar_profile_active,settings.webinar_profile_path,settings.webinar_learning_log=old
 async def test_failed_delivery_is_recorded_without_approval(self):
  with tempfile.TemporaryDirectory() as d:
   p=Path(d)/'p.json';events=Path(d)/'events'
   p.write_text(json.dumps({'id':'11111111-1111-4111-8111-111111111111','updated_at':1,'run_meeting_id':'first','knowledge':'','faqs':[]}))
   old=(settings.webinar_profile_active,settings.webinar_profile_path,settings.webinar_learning_log)
   settings.webinar_profile_active=True;settings.webinar_profile_path=str(p);settings.webinar_learning_log=str(events)
   try:
    client=DryRunClient();client.send_chat=AsyncMock(side_effect=RuntimeError('bridge unavailable'));client.can_send=AsyncMock(return_value=(True,''))
    handler=ChatHandler(client,SlashCommands(client,MessageScheduler(client)));handler.brain=type('Brain',(),{'reply':AsyncMock(return_value='Model answer')})()
    await handler.on_message(ChatMessage(sender_id='1',sender_email=None,sender_name='Participant',text='Can I upload a PDF?',force_answer=True))
    saved=json.loads(next(events.glob('*.json')).read_text());self.assertEqual(saved['delivery'],'send_failed');self.assertEqual(saved['answer'],'Model answer')
   finally:settings.webinar_profile_active,settings.webinar_profile_path,settings.webinar_learning_log=old
 async def test_transcript_and_time_questions_use_real_handler_without_llm(self):
  with tempfile.TemporaryDirectory() as d:
   p=Path(d)/'p.json'
   p.write_text(json.dumps({'knowledge':'workshop_transcript.vtt\nWEBVTT\n\n00:23:10.000 --> 00:23:20.000\nHost: RAG is retrieval augmented generation.\n\n00:24:30.000 --> 00:24:40.000\nHost: We index the cloud documents.','sources':[{'name':'workshop_transcript.vtt'}], 'faqs':[]}))
   old=(settings.webinar_profile_active,settings.webinar_profile_path,settings.webinar_playback_start_time)
   settings.webinar_profile_active=True;settings.webinar_profile_path=str(p);settings.webinar_playback_start_time='2026-09-19T10:00:00+00:00'
   try:
    client=DryRunClient();client.send_chat=AsyncMock();client.can_send=AsyncMock(return_value=(True,''));client.get_transcript=AsyncMock(side_effect=AssertionError('No live transcript'))
    handler=ChatHandler(client,SlashCommands(client,MessageScheduler(client)));brain=type('Brain',(),{'reply':AsyncMock(return_value='Model fallback')})();handler.brain=brain
    await handler.on_message(ChatMessage(sender_id='1',sender_email=None,sender_name='Participant',text='What is RAG?',force_answer=True))
    brain.reply.assert_not_awaited();self.assertIn('RAG is retrieval augmented generation',client.send_chat.await_args.args[0])
    await handler.on_message(ChatMessage(sender_id='1',sender_email=None,sender_name='Participant',text='What is he talking about?',force_answer=True,timestamp=datetime(2026,9,19,10,25,tzinfo=timezone.utc)))
    brain.reply.assert_not_awaited();self.assertIn('[0:24:30]',client.send_chat.await_args.args[0])
    await handler.on_message(ChatMessage(sender_id='1',sender_email=None,sender_name='Participant',text='What is Kubernetes?',force_answer=True))
    brain.reply.assert_awaited_once();client.send_chat.assert_awaited_with('Model fallback',to='Participant')
   finally:settings.webinar_profile_active,settings.webinar_profile_path,settings.webinar_playback_start_time=old
 async def test_profile_answer_bypasses_llm_and_fallback_is_used_only_on_miss(self):
  with tempfile.TemporaryDirectory() as d:
   p=Path(d)/'p.json';p.write_text(json.dumps({'faqs':[{'question':'What is RAG?','answer':'Reviewed RAG answer'}],'knowledge':''}))
   old=(settings.webinar_profile_active,settings.webinar_profile_path)
   settings.webinar_profile_active=True;settings.webinar_profile_path=str(p)
   try:
    client=DryRunClient();client.send_chat=AsyncMock();client.can_send=AsyncMock(return_value=(True,''));client.get_transcript=AsyncMock(side_effect=AssertionError('Profile mode must not read live transcript'))
    handler=ChatHandler(client,SlashCommands(client,MessageScheduler(client)));brain=type('Brain',(),{'reply':AsyncMock(return_value='Model fallback')})();handler.brain=brain
    await handler.on_message(ChatMessage(sender_id='1',sender_email=None,sender_name='Participant',text='What is RAG?',force_answer=True))
    brain.reply.assert_not_awaited();client.send_chat.assert_awaited_with('Reviewed RAG answer',to='Participant')
    await handler.on_message(ChatMessage(sender_id='1',sender_email=None,sender_name='Participant',text='What is Kubernetes?',force_answer=True))
    brain.reply.assert_awaited_once();client.send_chat.assert_awaited_with('Model fallback',to='Participant')
   finally:settings.webinar_profile_active,settings.webinar_profile_path=old
 async def test_profile_anchor_does_not_use_scheduled_start(self):
  old=(settings.webinar_profile_active,settings.webinar_start_time);settings.webinar_profile_active=True;settings.webinar_start_time=''
  try:
   client=DryRunClient();client.get_meeting_state=AsyncMock(return_value={})
   api=type('Api',(),{'is_configured':lambda self:True,'get_actual_start_time':AsyncMock(return_value=None),'get_scheduled_start_time':AsyncMock(side_effect=AssertionError('Scheduled start is not actual'))})()
   runner=WebinarMessageRunner(client,api);self.assertIsNone(await runner._resolve_anchor());api.get_actual_start_time.assert_awaited_once()
  finally:settings.webinar_profile_active,settings.webinar_start_time=old
