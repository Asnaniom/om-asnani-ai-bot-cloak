"""
Test for WebinarMessageRunner: offset parsing, stable IDs, anchor resolution,
catch-up behavior, persistence across "restarts".

Runs in-process, no live Zoom or LLM calls.
    .venv/bin/python test_webinar_messages.py
"""
import asyncio
import json
import os
import sys
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, ".")


def setup_env(tmp_dir: Path) -> Path:
    """Configure settings to point at a fresh tmp dir for state + YAML."""
    yaml_path = tmp_dir / "messages.yaml"
    state_path = tmp_dir / "state.json"
    os.environ["WEBINAR_MESSAGES_PATH"] = str(yaml_path)
    os.environ["WEBINAR_STATE_PATH"] = str(state_path)
    os.environ["MEETING_ID"] = "test-meeting-001"
    return yaml_path


pass_count = 0
fail_count = 0


def assert_eq(got, expected, label: str) -> None:
    global pass_count, fail_count
    if got == expected:
        pass_count += 1
        print(f"OK   {label}")
    else:
        fail_count += 1
        print(f"FAIL {label}")
        print(f"     got:      {got!r}")
        print(f"     expected: {expected!r}")


def assert_true(cond: bool, label: str) -> None:
    global pass_count, fail_count
    if cond:
        pass_count += 1
        print(f"OK   {label}")
    else:
        fail_count += 1
        print(f"FAIL {label}")


def reload_settings() -> None:
    """Force a re-import of src.config so settings pick up new env vars."""
    for mod in [m for m in sys.modules if m.startswith("src.")]:
        del sys.modules[mod]


async def main() -> None:
    with tempfile.TemporaryDirectory() as tmp:
        tmp_dir = Path(tmp)
        yaml_path = setup_env(tmp_dir)
        reload_settings()

        # Now import after env is set so settings pick it up
        from src.handlers import (  # noqa: E402
            WebinarMessageRunner, _parse_offset, _stable_id,
        )
        from src.zoom_client import DryRunClient  # noqa: E402

        # ---- offset parsing ----
        assert_eq(_parse_offset("0:05:00"), timedelta(minutes=5),     "_parse_offset 0:05:00")
        assert_eq(_parse_offset("2:50:00"), timedelta(hours=2, minutes=50), "_parse_offset 2:50:00")
        assert_eq(_parse_offset("9:00:00"), timedelta(hours=9),       "_parse_offset 9:00:00")
        assert_eq(_parse_offset("05:30"),   timedelta(minutes=5, seconds=30), "_parse_offset MM:SS")
        assert_eq(_parse_offset("5m"),      timedelta(minutes=5),     "_parse_offset 5m")
        assert_eq(_parse_offset("90s"),     timedelta(seconds=90),    "_parse_offset 90s")
        assert_eq(_parse_offset("2h"),      timedelta(hours=2),       "_parse_offset 2h")
        try:
            _parse_offset("garbage")
            assert_true(False, "_parse_offset rejects garbage")
        except ValueError:
            assert_true(True, "_parse_offset rejects garbage")

        # ---- stable IDs ----
        a = _stable_id("m1", "0:05:00", "Welcome")
        b = _stable_id("m1", "0:05:00", "Welcome")
        c = _stable_id("m1", "0:05:00", "Different")
        d = _stable_id("m2", "0:05:00", "Welcome")
        assert_eq(a, b,        "_stable_id deterministic for same input")
        assert_true(a != c,    "_stable_id changes when text changes")
        assert_true(a != d,    "_stable_id changes when meeting_id changes")

        # ---- WebinarMessageRunner: catch-up + persistence ----
        # Anchor: 30 min ago. Three messages: at 0:05 (past), 0:25 (past),
        # and 0:45 (future). With catch_up=true (default), the past ones
        # should fire immediately. With catch_up=false on one, it skips.
        anchor = datetime.now(timezone.utc) - timedelta(minutes=30)
        os.environ["WEBINAR_START_TIME"] = anchor.isoformat()

        yaml_text = (
            "- at: '0:05:00'\n"
            "  text: 'msg-A past catch_up=true (default)'\n"
            "- at: '0:25:00'\n"
            "  text: 'msg-B past catch_up=false'\n"
            "  catch_up: false\n"
            "- at: '0:45:00'\n"
            "  text: 'msg-C future'\n"
        )
        yaml_path.write_text(yaml_text)

        # Reload modules so settings pick up the WEBINAR_START_TIME we just set
        for m in [k for k in sys.modules if k.startswith("src.")]:
            del sys.modules[m]
        from src.handlers import WebinarMessageRunner  # noqa: E402,F811
        from src.zoom_client import DryRunClient  # noqa: E402,F811

        sent = []

        async def fake_send(text, to="everyone"):
            sent.append((to, text))

        client = DryRunClient()
        client.send_chat = fake_send  # type: ignore

        runner = WebinarMessageRunner(client, zoom_api=None)
        await runner.start()
        # Let the loop run briefly so catch-up messages can fire
        await asyncio.sleep(2.5)
        await runner.stop()

        msg_a_fired = any("msg-A" in t for _, t in sent)
        msg_b_fired = any("msg-B" in t for _, t in sent)
        msg_c_fired = any("msg-C" in t for _, t in sent)
        assert_true(msg_a_fired,      "past message with catch_up=true fired")
        assert_true(not msg_b_fired,  "past message with catch_up=false skipped")
        assert_true(not msg_c_fired,  "future message did NOT fire yet")

        # State file should have msg-A and msg-B both recorded as fired
        # (msg-B was marked fired without sending so it doesn't re-evaluate
        # on next restart).
        from src.config import settings  # noqa: E402
        state_path = Path(settings.webinar_state_path)
        assert_true(state_path.exists(), "state file exists after run")
        data = json.loads(state_path.read_text())
        bucket = data["by_meeting"][settings.meeting_id]
        assert_true(len(bucket["fired_ids"]) >= 2,
                    "state has at least 2 fired_ids (msg-A + msg-B-skipped)")

        # ---- Persistence: simulate orchestrator restart ----
        # Re-instantiate the runner with the same state file. msg-A should
        # NOT re-fire, even though it's still in YAML and catch_up=true.
        sent.clear()
        for m in [k for k in sys.modules if k.startswith("src.")]:
            del sys.modules[m]
        from src.handlers import WebinarMessageRunner  # noqa: E402,F811
        from src.zoom_client import DryRunClient  # noqa: E402,F811

        client2 = DryRunClient()
        client2.send_chat = fake_send  # type: ignore
        runner2 = WebinarMessageRunner(client2, zoom_api=None)
        await runner2.start()
        await asyncio.sleep(2.5)
        await runner2.stop()

        msg_a_refired = any("msg-A" in t for _, t in sent)
        assert_true(not msg_a_refired,
                    "after restart, msg-A does NOT re-fire (persisted state)")

        print(f"\n{pass_count} passed, {fail_count} failed")
        sys.exit(0 if fail_count == 0 else 1)


if __name__ == "__main__":
    asyncio.run(main())
