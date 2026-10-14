"""
One-off test for /pause + /start + /status host control.
Runs against an in-process ChatHandler with a mocked send_chat —
no real Zoom, no LLM calls.
Run: .venv/bin/python test_pause.py
"""
import asyncio
import os
import sys
from typing import List, Tuple

os.environ.setdefault("HOST_DISPLAY_NAME", "Outskill")

sys.path.insert(0, ".")

from src.handlers import ChatHandler, SlashCommands, MessageScheduler  # noqa: E402
from src.zoom_client import ChatMessage, DryRunClient  # noqa: E402
from src.config import settings  # noqa: E402


async def run_tests() -> None:
    print(f"settings.host_display_name = {settings.host_display_name!r}")
    print(f"settings.bot_display_name  = {settings.bot_display_name!r}")
    print()

    client = DryRunClient()
    sent: List[Tuple[str, str]] = []

    async def fake_send(text: str, to: str = "everyone") -> None:
        sent.append((to, text))

    client.send_chat = fake_send  # type: ignore

    scheduler = MessageScheduler(client)
    slash = SlashCommands(client, scheduler)
    chat = ChatHandler(client, slash)
    slash.register_chat_handler(chat)
    seq = 0

    async def trigger(name: str, text: str, email: str | None = None) -> None:
        nonlocal seq
        seq += 1
        msg = ChatMessage(
            sender_name=name,
            sender_id=f"user_{name}",
            sender_email=email,
            text=text,
            message_id=f"test-{seq}",
        )
        await chat.on_message(msg)

    def show(label: str, expect_quiet: bool, expect_replies_min: int = 0):
        print(f"  → quiet={chat._quiet}  replies={len(sent)}")
        for to, t in sent:
            print(f"    bot → {to!r}: {t!r}")
        ok = chat._quiet == expect_quiet and len(sent) >= expect_replies_min
        print(f"  {'OK' if ok else 'BAD'}: {label}")
        print()

    # 1. Host /pause
    sent.clear()
    print("Test 1 — host /pause")
    await trigger("Outskill", "/pause")
    show("/pause should set quiet=True and DM the host", True, 1)

    # 2. Attendee question while paused — should be ignored
    sent.clear()
    print("Test 2 — attendee question while paused")
    await trigger("Random Attendee", "what is RAG?")
    show("question should be ignored while paused, no LLM call, no reply", True, 0)

    # 3. Host /status
    sent.clear()
    print("Test 3 — host /status while paused")
    await trigger("Outskill", "/status")
    show("/status should DM PAUSED, quiet stays True", True, 1)

    # 4. Host /start
    sent.clear()
    print("Test 4 — host /start")
    await trigger("Outskill", "/start")
    show("/start should set quiet=False and DM the host", False, 1)

    # 5. Non-host tries /pause — should be ignored, no state change
    sent.clear()
    print("Test 5 — non-host /pause is ignored")
    await trigger("Some Attendee", "/pause")
    show("non-host /pause should be silently dropped", False, 0)

    # 6. Truncated host name /pause — should still pause
    sent.clear()
    print("Test 6 — truncated host name /pause")
    await trigger("Outskil...", "/pause")
    show("truncated 'Outskil...' should still match host", True, 1)

    # 7. /start and check status active
    sent.clear()
    print("Test 7 — /start then /status (active)")
    await trigger("Outskill", "/start")
    await trigger("Outskill", "/status")
    show("/status should DM ACTIVE, two replies total", False, 2)


if __name__ == "__main__":
    asyncio.run(run_tests())
