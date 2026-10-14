"""
Tests for action-based webinar entries (poll launch/end/share, host
controls) + slash command dispatch (/launch-poll, /end-poll,
/disable-reactions, etc.).

In-process. No live Zoom or LLM. Run:
    .venv/bin/python test_actions.py
"""
import asyncio
import os
import sys
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, ".")

pass_count = 0
fail_count = 0


def ok(label: str) -> None:
    global pass_count
    pass_count += 1
    print(f"OK   {label}")


def bad(label: str, *args) -> None:
    global fail_count
    fail_count += 1
    print(f"FAIL {label}")
    for a in args:
        print(f"     {a}")


def assert_eq(got, expected, label: str) -> None:
    if got == expected:
        ok(label)
    else:
        bad(label, f"got:      {got!r}", f"expected: {expected!r}")


def assert_true(cond: bool, label: str) -> None:
    if cond:
        ok(label)
    else:
        bad(label)


class CallRecorder:
    """Replaces a ZoomClient instance — records every action call."""
    def __init__(self):
        self.calls = []
        self._quiet = False

    async def send_chat(self, text, to="everyone"):
        self.calls.append(("send_chat", to, text))

    async def launch_poll(self, title):
        self.calls.append(("launch_poll", title))
        return True

    async def end_poll(self, title):
        self.calls.append(("end_poll", title))
        return True

    async def share_poll_results(self, title):
        self.calls.append(("share_poll_results", title))
        return True

    async def disable_reactions(self):
        self.calls.append(("disable_reactions",))
        return True

    async def enable_reactions(self):
        self.calls.append(("enable_reactions",))
        return True

    async def lower_all_hands(self):
        self.calls.append(("lower_all_hands",))
        return True

    async def mute_all(self):
        self.calls.append(("mute_all",))
        return True

    async def list_polls(self):
        return [{"title": "Test Poll", "status": "idle"}]

    async def is_cohost(self):
        return True

    async def get_meeting_state(self):
        return {"meeting_started_ts": None}

    async def get_transcript(self, seconds=180):
        return ""


async def main() -> None:
    with tempfile.TemporaryDirectory() as tmp:
        tmp_dir = Path(tmp)
        yaml_path = tmp_dir / "messages.yaml"
        os.environ["WEBINAR_MESSAGES_PATH"] = str(yaml_path)
        os.environ["WEBINAR_STATE_PATH"] = str(tmp_dir / "state.json")
        os.environ["MEETING_ID"] = "test-action-meeting"

        # Past anchor so all "past" entries fire on catch-up
        anchor = datetime.now(timezone.utc) - timedelta(minutes=10)
        os.environ["WEBINAR_START_TIME"] = anchor.isoformat()

        # YAML with all 7 action types + a control text entry
        yaml_path.write_text("""
- at: "0:01:00"
  action: launch_poll
  poll: "Demo Poll"

- at: "0:02:00"
  action: end_poll
  poll: "Demo Poll"

- at: "0:03:00"
  action: share_poll_results
  poll: "Demo Poll"

- at: "0:04:00"
  action: disable_reactions

- at: "0:05:00"
  action: enable_reactions

- at: "0:06:00"
  action: lower_all_hands

- at: "0:07:00"
  action: mute_all

- at: "0:08:00"
  text: "regular chat message still works"
""")

        # Reload modules to pick up new env vars
        for m in [k for k in sys.modules if k.startswith("src.")]:
            del sys.modules[m]
        from src.handlers import (  # noqa: E402
            ChatHandler, MessageScheduler, SlashCommands,
            WebinarMessageRunner, ALLOWED_ACTIONS, _dispatch_action,
        )
        from src.zoom_client import ChatMessage  # noqa: E402

        # ---- ALLOWED_ACTIONS contains everything we expect ----
        for a in ("launch_poll", "end_poll", "share_poll_results",
                  "disable_reactions", "enable_reactions",
                  "lower_all_hands", "mute_all"):
            assert_true(a in ALLOWED_ACTIONS, f"ALLOWED_ACTIONS includes {a}")

        # ---- _dispatch_action routes correctly ----
        client = CallRecorder()
        await _dispatch_action(client, "launch_poll", "Demo Poll")
        assert_eq(client.calls[-1], ("launch_poll", "Demo Poll"), "dispatch launch_poll")
        await _dispatch_action(client, "end_poll", "Demo Poll")
        assert_eq(client.calls[-1], ("end_poll", "Demo Poll"), "dispatch end_poll")
        await _dispatch_action(client, "share_poll_results", "Demo Poll")
        assert_eq(client.calls[-1], ("share_poll_results", "Demo Poll"), "dispatch share_poll_results")
        await _dispatch_action(client, "disable_reactions", "")
        assert_eq(client.calls[-1], ("disable_reactions",), "dispatch disable_reactions")
        await _dispatch_action(client, "enable_reactions", "")
        assert_eq(client.calls[-1], ("enable_reactions",), "dispatch enable_reactions")
        await _dispatch_action(client, "lower_all_hands", "")
        assert_eq(client.calls[-1], ("lower_all_hands",), "dispatch lower_all_hands")
        await _dispatch_action(client, "mute_all", "")
        assert_eq(client.calls[-1], ("mute_all",), "dispatch mute_all")
        result = await _dispatch_action(client, "unknown_action", "")
        assert_eq(result, False, "dispatch unknown_action returns False")

        # ---- WebinarMessageRunner fires all 7 actions + 1 chat from YAML ----
        client = CallRecorder()
        runner = WebinarMessageRunner(client, zoom_api=None)
        await runner.start()
        await asyncio.sleep(2.5)  # let catch-up loop fire all entries
        await runner.stop()

        action_calls = [c[0] for c in client.calls]
        assert_true("launch_poll" in action_calls, "runner fired launch_poll")
        assert_true("end_poll" in action_calls, "runner fired end_poll")
        assert_true("share_poll_results" in action_calls, "runner fired share_poll_results")
        assert_true("disable_reactions" in action_calls, "runner fired disable_reactions")
        assert_true("enable_reactions" in action_calls, "runner fired enable_reactions")
        assert_true("lower_all_hands" in action_calls, "runner fired lower_all_hands")
        assert_true("mute_all" in action_calls, "runner fired mute_all")
        assert_true("send_chat" in action_calls,
                    "runner still fires regular chat messages")

        # ---- Slash commands dispatch to client ----
        # Re-instantiate runner / client / handler stack
        client = CallRecorder()

        class FakeClient(CallRecorder):
            pass

        scheduler = MessageScheduler(client)
        slash = SlashCommands(client, scheduler)
        chat = ChatHandler(client, slash)
        slash.register_chat_handler(chat)

        # Set host display name so slash commands accept the sender
        os.environ["HOST_DISPLAY_NAME"] = "TestHost"
        for m in [k for k in sys.modules if k.startswith("src.")]:
            del sys.modules[m]
        from src.handlers import ChatHandler, MessageScheduler, SlashCommands  # noqa: E402,F811
        from src.zoom_client import ChatMessage  # noqa: E402,F811

        client = CallRecorder()
        scheduler = MessageScheduler(client)
        slash = SlashCommands(client, scheduler)
        chat = ChatHandler(client, slash)
        slash.register_chat_handler(chat)

        async def host_says(text: str) -> None:
            msg = ChatMessage(
                sender_name="TestHost", sender_id="user_TestHost",
                sender_email=None, text=text,
            )
            await chat.on_message(msg)

        # /launch-poll
        client.calls.clear()
        await host_says("/launch-poll Welcome Survey")
        assert_true(
            any(c[0] == "launch_poll" and c[1] == "Welcome Survey" for c in client.calls),
            "/launch-poll dispatches launch_poll('Welcome Survey')"
        )

        # /end-poll
        client.calls.clear()
        await host_says("/end-poll Welcome Survey")
        assert_true(
            any(c[0] == "end_poll" and c[1] == "Welcome Survey" for c in client.calls),
            "/end-poll dispatches end_poll"
        )

        # /share-poll
        client.calls.clear()
        await host_says("/share-poll Welcome Survey")
        assert_true(
            any(c[0] == "share_poll_results" and c[1] == "Welcome Survey" for c in client.calls),
            "/share-poll dispatches share_poll_results"
        )

        # /disable-reactions
        client.calls.clear()
        await host_says("/disable-reactions")
        assert_true(
            any(c[0] == "disable_reactions" for c in client.calls),
            "/disable-reactions dispatches disable_reactions"
        )

        # /lower-hands
        client.calls.clear()
        await host_says("/lower-hands")
        assert_true(
            any(c[0] == "lower_all_hands" for c in client.calls),
            "/lower-hands dispatches lower_all_hands"
        )

        # /mute-all
        client.calls.clear()
        await host_says("/mute-all")
        assert_true(
            any(c[0] == "mute_all" for c in client.calls),
            "/mute-all dispatches mute_all"
        )

        # /list-polls — replies with poll list
        client.calls.clear()
        await host_says("/list-polls")
        sent_msgs = [c[2] for c in client.calls if c[0] == "send_chat"]
        assert_true(
            any("Test Poll" in m for m in sent_msgs),
            "/list-polls DMs host the poll list"
        )

        # Non-host slash command silently dropped
        client.calls.clear()
        msg = ChatMessage(
            sender_name="RandomAttendee", sender_id="user_attendee",
            sender_email=None, text="/launch-poll EvilPoll",
        )
        await chat.on_message(msg)
        assert_true(
            not any(c[0] == "launch_poll" for c in client.calls),
            "non-host /launch-poll silently dropped"
        )

        print(f"\n{pass_count} passed, {fail_count} failed")
        sys.exit(0 if fail_count == 0 else 1)


if __name__ == "__main__":
    asyncio.run(main())
