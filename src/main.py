"""
Entry point. Wires the client, brain, and handlers together,
joins a meeting, and runs until the meeting ends.

Usage:
  ZOOM_BACKEND=dry_run python -m src.main
  ZOOM_BACKEND=bridge MEETING_ID=123 MEETING_PASSWORD=xxx python -m src.main
"""
from __future__ import annotations

import asyncio
import logging
import signal
import sys
from urllib.parse import parse_qs, urlparse

from .config import settings
from .handlers import ChatHandler, Greeter, MessageScheduler, SlashCommands, WebinarMessageRunner
from .zoom_api import ZoomAPI
from .zoom_client import make_client


def _setup_logging() -> None:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)-7s %(name)s | %(message)s",
        datefmt="%H:%M:%S",
    )


async def main() -> int:
    _setup_logging()
    log = logging.getLogger("main")

    if not settings.openrouter_api_key:
        log.warning(
            "OPENROUTER_API_KEY not set; joining meeting with attendee answering disabled"
        )
        settings.answer_questions = False

    client = make_client()
    zoom_api = ZoomAPI()
    scheduler = MessageScheduler(client)
    slash = SlashCommands(client, scheduler)
    chat = ChatHandler(client, slash, zoom_api=zoom_api)
    slash.register_chat_handler(chat)
    greeter = Greeter(client)

    # Wire callbacks
    client.on_chat_message(chat.on_message)

    async def on_join(p):
        slash.remember_participant(p)
        await greeter.on_join(p)

    async def on_leave(p):
        slash.forget_participant(p)

    client.on_participant_joined(on_join)
    client.on_participant_left(on_leave)

    # Graceful shutdown
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()

    def _signal_handler() -> None:
        stop.set()

    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, _signal_handler)
        except NotImplementedError:
            pass  # Windows

    # Auto-register as panelist via Zoom REST API if configured. Yields a
    # fresh tk= token each run, eliminating the manual MEETING_WEBINAR_TOKEN
    # rotation. Falls back silently to the static token if any prereq is
    # missing (no BOT_EMAIL, OAuth not configured, scope not granted, etc).
    if (
        settings.auto_register_panelist
        and settings.bot_email
        and zoom_api.is_configured()
        and settings.meeting_id
    ):
        join_url = await zoom_api.ensure_bot_panelist(
            settings.meeting_id, settings.bot_email, settings.bot_display_name
        )
        if join_url:
            tk = parse_qs(urlparse(join_url).query).get("tk", [""])[0]
            if tk:
                settings.meeting_webinar_token = tk
                log.info(
                    "auto-registered panelist via REST API; using fresh tk= (last 8: ...%s)",
                    tk[-8:],
                )
            else:
                log.warning("panelist join_url returned without tk= param: %s", join_url[:120])
        else:
            log.warning(
                "auto-register failed; falling back to static MEETING_WEBINAR_TOKEN. "
                "Check BOT_EMAIL, OAuth scopes (need webinar:write:admin), and meeting_id."
            )

    try:
        await client.join(settings.meeting_id, settings.meeting_password)
        wait_until_joined = getattr(client, "wait_until_joined", None)
        if wait_until_joined:
            await wait_until_joined()
    except Exception as e:
        log.exception("failed to join meeting: %s", e)
        return 2

    log.info("bot is live as '%s'", settings.bot_display_name)
    # Surface the dashboard URL prominently so the host can verify chat
    # capture + force-answer skipped questions in real time.
    dash_url = f"{settings.bridge_url.rstrip('/')}/dashboard"
    log.info("")
    log.info("  ╭──────────────────────────────────────────────────────────────╮")
    log.info("  │  Live dashboard for this meeting:                            │")
    log.info("  │  %s│", dash_url.ljust(60))
    log.info("  │  (chat events, status tags, force-answer buttons)            │")
    log.info("  ╰──────────────────────────────────────────────────────────────╯")
    log.info("")

    # Co-host privilege check — warn loudly if missing. Polls and host
    # actions silently fail without it. After a brief settle wait so the
    # in-meeting toolbar has rendered.
    await asyncio.sleep(3)
    try:
        is_cohost = await client.is_cohost()
        if is_cohost:
            log.info("✓ bot has co-host privileges")
        else:
            log.warning(
                "⚠ bot is NOT a co-host — polls and host actions will fail. "
                "Add bot's email to the webinar's 'Alternative Hosts' in Zoom Web Portal, "
                "or have host right-click the bot and 'Make Co-Host' once joined."
            )
    except Exception:
        # DryRunClient and similar will raise; that's fine
        pass

    # Webinar-relative scheduled messages (loaded from webinar_messages.yaml).
    # Tries to resolve T=0 via WEBINAR_START_TIME env, then bridge RTMS event,
    # then Zoom REST API. Defaults to bot start time if all fail.
    webinar_runner = WebinarMessageRunner(client, zoom_api=zoom_api)
    await webinar_runner.start()

    sched_task = asyncio.create_task(scheduler.run())
    run_task = asyncio.create_task(client.run())

    try:
        # Run until either the client exits or we get a signal
        done, pending = await asyncio.wait(
            [run_task, asyncio.create_task(stop.wait())],
            return_when=asyncio.FIRST_COMPLETED,
        )
    finally:
        sched_task.cancel()
        run_task.cancel()
        await webinar_runner.stop()
        try:
            await client.leave()
        except Exception:
            pass
        log.info("shutdown complete")

    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
