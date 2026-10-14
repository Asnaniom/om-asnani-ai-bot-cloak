"""Unit checks for live-role slash-command authorization.

No Zoom meeting or network call is made. Run with:
    .venv/bin/python test_command_roles.py
"""
import asyncio

from src.config import settings
from src.handlers import ChatHandler, MessageScheduler, SlashCommands
from src.zoom_client import ChatMessage, DryRunClient


class FakeZoomAPI:
    def __init__(self, participants):
        self.participants = participants
        self.calls = 0

    def is_configured(self) -> bool:
        return True

    async def get_live_privileged_participants(self, meeting_id: str):
        self.calls += 1
        return self.participants


async def main() -> None:
    original_meeting_id = settings.meeting_id
    original_host_name = settings.host_display_name
    settings.meeting_id = "test-webinar"
    settings.host_display_name = "Configured Host"

    try:
        client = DryRunClient()
        sent = []

        async def fake_send(text: str, to: str = "everyone") -> None:
            sent.append((to, text))

        client.send_chat = fake_send  # type: ignore[method-assign]
        api = FakeZoomAPI({
            "Webinar Host": "host",
            "Workshop Co-host": "cohost",
            "Expert Panelist": "panelist",
        })
        scheduler = MessageScheduler(client)
        slash = SlashCommands(client, scheduler)
        chat = ChatHandler(client, slash, zoom_api=api)  # type: ignore[arg-type]
        slash.register_chat_handler(chat)

        async def command(sender: str, text: str) -> None:
            await chat.on_message(ChatMessage(
                sender_name=sender,
                sender_id=f"id-{sender}",
                sender_email=None,
                text=text,
            ))

        await command("Webinar Host", "/pause")
        assert chat._quiet is True

        await command("Workshop Co-host", "/start")
        assert chat._quiet is False

        await command("Expert Panelist (Panelist)", "/pause")
        assert chat._quiet is True

        await command("Ordinary Attendee", "/start")
        assert chat._quiet is True, "attendee must not execute slash commands"

        await command("Configured Host", "/start")
        assert chat._quiet is True, (
            "configured-name fallback must not override a successful live-role lookup"
        )
        assert api.calls == 1, "role lookup should be cached for the command burst"

        # When Zoom role data is unavailable, preserve the existing configured
        # host behavior so an API outage does not remove the control path.
        fallback_api = FakeZoomAPI(None)
        fallback_slash = SlashCommands(client, scheduler)
        fallback_chat = ChatHandler(
            client, fallback_slash, zoom_api=fallback_api  # type: ignore[arg-type]
        )
        fallback_slash.register_chat_handler(fallback_chat)
        await fallback_chat.on_message(ChatMessage(
            sender_name="Configured Host",
            sender_id="configured-host",
            sender_email=None,
            text="/pause",
        ))
        assert fallback_chat._quiet is True

        print("OK: host, co-host, and panelist commands authorized")
        print("OK: attendee and configured-name spoof rejected")
        print("OK: configured host fallback works during Zoom API outage")
        print("OK: live role lookup cached")
    finally:
        settings.meeting_id = original_meeting_id
        settings.host_display_name = original_host_name


if __name__ == "__main__":
    asyncio.run(main())
