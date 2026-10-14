"""Independent, offline smoke checks for a timestamped webinar profile."""
import json
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import AsyncMock

from src.config import settings
from src.handlers import ChatHandler, MessageScheduler, SlashCommands
from src.webinar_profile import WebinarProfile
from src.zoom_client import ChatMessage, DryRunClient


VTT = """WEBVTT

00:22:59.000 --> 00:23:10.000
The speaker concludes the setup checklist.

00:23:30.000 --> 00:23:50.000
The speaker explains cloud storage as a shared filing cabinet.

00:24:25.000 --> 00:24:48.000
The speaker demonstrates creating a storage bucket.

00:25:01.000 --> 00:25:20.000
The speaker starts a separate pricing topic.
"""


class TestWorkshopQASearch(unittest.TestCase):
    def profile(self, directory):
        path = Path(directory) / "profile.json"
        path.write_text(json.dumps({
            "name": "Cloud Workshop 101 India QA fixture",
            "knowledge": VTT + "\n\nCloud storage is a way to save files on remote computers.",
            "faqs": [],
        }))
        return WebinarProfile(path)

    def test_recent_question_uses_explicit_two_minute_window(self):
        with tempfile.TemporaryDirectory() as directory:
            profile = self.profile(directory)
            direct, context = profile.search("What is he talking about?", elapsed_seconds=1500)
            self.assertIn("shared filing cabinet", direct)
            self.assertIn("storage bucket", direct)
            self.assertNotIn("setup checklist", direct)
            self.assertNotIn("pricing topic", direct)
            self.assertEqual(context, "")
            self.assertIn("playback start time", profile.search("What is he talking about?")[0])

    def test_definition_can_be_direct_but_related_question_falls_back(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "profile.json"
            path.write_text(json.dumps({"knowledge": "WEBVTT\n\n00:01:00.000 --> 00:01:10.000\nCloud storage is a way to save files on remote computers.", "faqs": []}))
            profile = WebinarProfile(path)
            self.assertIn("remote computers", profile.search("What is cloud storage?")[0])
            self.assertIsNone(profile.search("When should I avoid cloud storage?")[0])

    def test_uploaded_chat_does_not_become_presenter_speech(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "profile.json"
            chat = "00:24:10.000 --> 00:24:20.000\nA participant asks whether the workshop is free."
            path.write_text(json.dumps({
                "knowledge": "session.vtt\n" + VTT + "\n\nchat.txt\n" + chat,
                "sources": [{"name": "session.vtt"}, {"name": "chat.txt"}],
                "faqs": [],
            }))
            profile = WebinarProfile(path)
            direct, _ = profile.search("What is he talking about?", elapsed_seconds=1500)
            self.assertNotIn("workshop is free", direct)
            self.assertIn("storage bucket", direct)


class TestWorkshopQAHandler(unittest.IsolatedAsyncioTestCase):
    async def test_direct_reply_zero_model_calls_and_missing_anchor_clarifies(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "profile.json"
            path.write_text(json.dumps({"knowledge": VTT, "faqs": []}))
            previous = (settings.webinar_profile_active, settings.webinar_profile_path, settings.webinar_playback_start_time)
            settings.webinar_profile_active = True
            settings.webinar_profile_path = str(path)
            client = DryRunClient()
            client.send_chat = AsyncMock()
            client.post_status = AsyncMock()
            handler = ChatHandler(client, SlashCommands(client, MessageScheduler(client)))
            brain = type("Brain", (), {"reply": AsyncMock(return_value="MODEL_SENTINEL")})()
            handler.brain = brain
            start = datetime(2026, 9, 19, 10, 0, tzinfo=timezone.utc)
            try:
                settings.webinar_playback_start_time = start.isoformat()
                msg = ChatMessage(sender_id="qa", sender_email=None, sender_name="Participant", text="What is he talking about?", timestamp=start + timedelta(minutes=25), force_answer=True)
                await handler.on_message(msg)
                sent = client.send_chat.await_args.args[0]
                self.assertIn("storage bucket", sent)
                self.assertNotIn("pricing topic", sent)
                brain.reply.assert_not_awaited()
                settings.webinar_playback_start_time = ""
                await handler.on_message(msg)
                self.assertIn("playback start time", client.send_chat.await_args.args[0])
                brain.reply.assert_not_awaited()
            finally:
                settings.webinar_profile_active, settings.webinar_profile_path, settings.webinar_playback_start_time = previous

    async def test_related_question_uses_model_with_retrieved_context(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "profile.json"
            path.write_text(json.dumps({"knowledge": "WEBVTT\n\n00:01:00.000 --> 00:01:10.000\nCloud storage is a way to save files on remote computers.", "faqs": []}))
            previous = (settings.webinar_profile_active, settings.webinar_profile_path)
            settings.webinar_profile_active = True
            settings.webinar_profile_path = str(path)
            client = DryRunClient()
            client.send_chat = AsyncMock()
            client.post_status = AsyncMock()
            handler = ChatHandler(client, SlashCommands(client, MessageScheduler(client)))
            brain = type("Brain", (), {"reply": AsyncMock(return_value="MODEL_SENTINEL")})()
            handler.brain = brain
            try:
                await handler.on_message(ChatMessage(sender_id="qa", sender_email=None, sender_name="Participant", text="When should I avoid cloud storage?", force_answer=True))
                brain.reply.assert_awaited_once()
                self.assertIn("Cloud storage", brain.reply.await_args.args[2])
                client.send_chat.assert_awaited_with("MODEL_SENTINEL", to="Participant")
            finally:
                settings.webinar_profile_active, settings.webinar_profile_path = previous


if __name__ == "__main__":
    unittest.main()
