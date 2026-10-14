"""
Python-side client. Two implementations:

- DryRunClient: terminal simulation, no bridge. Use for iterating on persona.
- BridgeClient: HTTP/SSE client that talks to the C++ bridge daemon.

The bridge daemon (./bridge/) is what actually touches the Zoom SDK.
This file never imports any Zoom code — it only speaks JSON over HTTP.
"""
from __future__ import annotations

import asyncio
import json
import logging
from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from datetime import datetime
from typing import Awaitable, Callable, Literal, Optional

import httpx

from .config import settings

log = logging.getLogger(__name__)


# ---- Event types --------------------------------------------------------

@dataclass
class ChatMessage:
    sender_name: str
    sender_id: str
    sender_email: Optional[str]
    text: str
    message_id: Optional[str] = None
    is_private: bool = False
    timestamp: datetime = field(default_factory=datetime.utcnow)
    # Set true when this event is a re-run triggered by the dashboard
    # "Force answer" button. The handler bypasses all filters (rate limit,
    # question-shape, cache, self-echo, LLM SKIP_REPLY) and always answers.
    force_answer: bool = False


@dataclass
class Participant:
    name: str
    user_id: str
    email: Optional[str]
    role: Literal["host", "co-host", "panelist", "attendee"] = "attendee"


ChatCallback = Callable[[ChatMessage], Awaitable[None]]
JoinCallback = Callable[[Participant], Awaitable[None]]
LeaveCallback = Callable[[Participant], Awaitable[None]]


# ---- Abstract base ------------------------------------------------------

class ZoomClient(ABC):
    def __init__(self) -> None:
        self._chat_cb: Optional[ChatCallback] = None
        self._join_cb: Optional[JoinCallback] = None
        self._leave_cb: Optional[LeaveCallback] = None

    def on_chat_message(self, cb: ChatCallback) -> None:
        self._chat_cb = cb

    def on_participant_joined(self, cb: JoinCallback) -> None:
        self._join_cb = cb

    def on_participant_left(self, cb: LeaveCallback) -> None:
        self._leave_cb = cb

    @abstractmethod
    async def join(self, meeting_id: str, password: str = "") -> None: ...

    @abstractmethod
    async def send_chat(self, text: str, to: str = "everyone") -> None: ...

    @abstractmethod
    async def leave(self) -> None: ...

    @abstractmethod
    async def run(self) -> None: ...

    async def get_transcript(self, seconds: int = 180) -> str:
        """Return the last N seconds of meeting captions as plain text.
        Default implementation returns empty (used by DryRunClient).
        BridgeClient overrides to fetch from the bridge."""
        return ""

    # -------- Default no-op implementations for action methods ----------
    # DryRunClient inherits these and just logs/returns safely.

    async def list_polls(self) -> list:
        return []

    async def launch_poll(self, title: str) -> bool:
        log.info("[dry-run] launch_poll: %r", title)
        return True

    async def end_poll(self, title: str) -> bool:
        log.info("[dry-run] end_poll: %r", title)
        return True

    async def share_poll_results(self, title: str) -> bool:
        log.info("[dry-run] share_poll_results: %r", title)
        return True

    async def disable_reactions(self) -> bool:
        log.info("[dry-run] disable_reactions")
        return True

    async def enable_reactions(self) -> bool:
        log.info("[dry-run] enable_reactions")
        return True

    async def lower_all_hands(self) -> bool:
        log.info("[dry-run] lower_all_hands")
        return True

    async def mute_all(self) -> bool:
        log.info("[dry-run] mute_all")
        return True

    async def is_cohost(self) -> bool:
        return False

    async def can_send(self, to: str = "everyone") -> tuple[bool, str]:
        """Default: always say yes. DryRunClient never has delivery issues."""
        return True, ""

    async def post_status(
        self, sender_name: str, text: str, decision: str, reason: str = "",
        message_id: Optional[str] = None,
    ) -> None:
        """Default: no dashboard for dry-run, so no-op."""
        return None


# ---- DryRun: local terminal -------------------------------------------

class DryRunClient(ZoomClient):
    """Type chat messages in your terminal as if you were an attendee."""

    def __init__(self) -> None:
        super().__init__()
        self._running = False

    async def join(self, meeting_id: str, password: str = "") -> None:
        print(f"\n[dry-run] {settings.bot_display_name} joined webinar {meeting_id or '(none)'}")
        print(f"[dry-run] Disclosure: {settings.bot_disclosure_line}\n")
        self._running = True
        if self._join_cb:
            await self._join_cb(Participant(
                name="Test Host", user_id="host_001",
                email=settings.host_email, role="host",
            ))

    async def send_chat(self, text: str, to: str = "everyone") -> None:
        prefix = "[bot → all]" if to == "everyone" else f"[bot → {to}]"
        print(f"{prefix} {text}")

    async def leave(self) -> None:
        self._running = False
        print("[dry-run] bot left")

    async def run(self) -> None:
        print("Type chat as an attendee. 'quit' to exit.")
        print("Format: 'name: message' or just 'message'\n")
        loop = asyncio.get_running_loop()
        while self._running:
            line = await loop.run_in_executor(None, input, "> ")
            if line.strip().lower() in {"quit", "exit"}:
                break
            if not line.strip():
                continue
            if ":" in line:
                name, _, text = line.partition(":")
                name, text = name.strip(), text.strip()
            else:
                name, text = "attendee_1", line.strip()
            msg = ChatMessage(
                sender_name=name,
                sender_id=f"user_{name}",
                sender_email=settings.host_email if name.lower() == "host" else None,
                text=text,
            )
            if self._chat_cb:
                await self._chat_cb(msg)
        await self.leave()


# ---- BridgeClient: HTTP + SSE ------------------------------------------

class BridgeClient(ZoomClient):
    """
    Talks to the C++ bridge. Wire protocol:

    Commands (Python → bridge):
      POST /join        {meeting_id, password, zak, display_name, avatar_url}
      POST /send_chat   {text, to}
      POST /leave       {}

    Events (bridge → Python, via SSE on /events):
      data: {"type":"chat_message", "sender_name":..., "sender_id":...,
             "sender_email":..., "text":..., "is_private":bool}
      data: {"type":"participant_joined", "name":..., "user_id":..., "role":...}
      data: {"type":"participant_left", "name":..., "user_id":...}
      data: {"type":"meeting_ended"}
    """

    def __init__(self) -> None:
        super().__init__()
        self._cmd = httpx.AsyncClient(base_url=settings.bridge_url, timeout=60.0)
        self._sse: Optional[httpx.AsyncClient] = None
        self._stop_event = asyncio.Event()

    async def join(self, meeting_id: str, password: str = "") -> None:
        payload = {
            "meeting_id": meeting_id,
            "password": password,
            "zak": settings.meeting_zak,
            "display_name": settings.bot_display_name,
            "avatar_url": settings.bot_avatar_url,
            "webinar_token": settings.meeting_webinar_token,
        }
        r = await self._cmd.post("/join", json=payload)
        if r.status_code != 200:
            log.error("bridge /join error %s: %s", r.status_code, r.text)
        r.raise_for_status()

    async def wait_until_joined(self, timeout_seconds: int = 90) -> None:
        """Wait until the bridge confirms the Zoom web client joined.

        /join returns as soon as the bridge accepts the request because the
        actual browser flow happens in the background. This keeps Python from
        announcing "bot is live" while the bridge is still joining or has
        already failed.
        """
        deadline = asyncio.get_running_loop().time() + timeout_seconds
        last_state = "unknown"
        last_error = ""
        while asyncio.get_running_loop().time() < deadline:
            r = await self._cmd.get("/info")
            r.raise_for_status()
            data = r.json()
            last_state = str(data.get("join_state") or "unknown")
            last_error = str(data.get("join_error") or "")
            if data.get("in_meeting") and last_state == "joined":
                return
            if last_state == "failed":
                raise RuntimeError(last_error or "bridge failed to join")
            await asyncio.sleep(1)
        raise TimeoutError(f"bridge did not confirm join before timeout (state={last_state}, error={last_error})")

    async def send_chat(self, text: str, to: str = "everyone") -> None:
        r = await self._cmd.post("/send_chat", json={"text": text, "to": to})
        if r.is_error:
            try:
                detail = r.json().get("error")
            except Exception:
                detail = None
            raise RuntimeError(
                detail or f"Zoom chat delivery failed with HTTP {r.status_code}"
            )

    async def get_transcript(self, seconds: int = 180) -> str:
        try:
            r = await self._cmd.get("/transcript", params={"seconds": seconds})
            r.raise_for_status()
            data = r.json()
            return data.get("transcript", "") or ""
        except Exception as e:
            log.warning("get_transcript failed: %s", e)
            return ""

    async def can_send(self, to: str = "everyone") -> tuple[bool, str]:
        """Pre-flight delivery probe. Returns (ok, reason). When False, the
        orchestrator should skip the LLM call entirely so we don't pay for
        a reply we can't deliver. Cheap — checks DOM presence only."""
        try:
            r = await self._cmd.get("/can-send", params={"to": to})
            r.raise_for_status()
            data = r.json()
            return bool(data.get("ok")), str(data.get("reason") or "")
        except Exception as e:
            return False, f"bridge unreachable: {e}"

    async def post_status(
        self, sender_name: str, text: str, decision: str, reason: str = "",
        message_id: Optional[str] = None,
    ) -> None:
        """Report the outcome of a chat message to the bridge so the live
        dashboard can tag the row. Best-effort: failures here must never
        affect the bot's actual reply path."""
        try:
            await self._cmd.post("/status", json={
                "sender_name": sender_name,
                "text": text,
                "message_id": message_id,
                "decision": decision,
                "reason": reason,
            })
        except Exception:
            pass  # non-fatal

    async def get_meeting_state(self) -> dict:
        """Fetch the current meeting state from the bridge. Returns
        {"meeting_started_ts": int|None, "meeting_started_iso": str|None,
         "meeting_uuid": str|None, "rtms_connected": bool}."""
        try:
            r = await self._cmd.get("/meeting-state")
            r.raise_for_status()
            return r.json()
        except Exception as e:
            log.warning("get_meeting_state failed: %s", e)
            return {
                "meeting_started_ts": None,
                "meeting_started_iso": None,
                "meeting_uuid": None,
                "rtms_connected": False,
            }

    # -------- Polls (require co-host) ----------

    async def list_polls(self) -> list:
        try:
            r = await self._cmd.get("/polls")
            r.raise_for_status()
            return r.json().get("polls", [])
        except Exception as e:
            log.warning("list_polls failed: %s", e)
            return []

    async def launch_poll(self, title: str) -> bool:
        return await self._post_simple("/polls/launch", {"title": title}, label="launch_poll")

    async def end_poll(self, title: str) -> bool:
        return await self._post_simple("/polls/end", {"title": title}, label="end_poll")

    async def share_poll_results(self, title: str) -> bool:
        return await self._post_simple("/polls/share-results", {"title": title}, label="share_poll_results")

    # -------- Host control actions (require co-host) ----------

    async def disable_reactions(self) -> bool:
        return await self._post_simple("/actions/disable-reactions", {}, label="disable_reactions")

    async def enable_reactions(self) -> bool:
        return await self._post_simple("/actions/enable-reactions", {}, label="enable_reactions")

    async def lower_all_hands(self) -> bool:
        return await self._post_simple("/actions/lower-all-hands", {}, label="lower_all_hands")

    async def mute_all(self) -> bool:
        return await self._post_simple("/actions/mute-all", {}, label="mute_all")

    async def is_cohost(self) -> bool:
        try:
            r = await self._cmd.get("/actions/cohost-status")
            r.raise_for_status()
            return bool(r.json().get("is_cohost"))
        except Exception:
            return False

    async def _post_simple(self, path: str, body: dict, label: str) -> bool:
        try:
            r = await self._cmd.post(path, json=body)
            if r.status_code == 200:
                return True
            log.warning("%s failed (HTTP %s): %s", label, r.status_code, r.text[:200])
            return False
        except Exception as e:
            log.warning("%s exception: %s", label, e)
            return False

    async def leave(self) -> None:
        try:
            await self._cmd.post("/leave")
        finally:
            await self._cmd.aclose()
            self._stop_event.set()

    async def run(self) -> None:
        """Connect to /events SSE stream and dispatch."""
        self._sse = httpx.AsyncClient(base_url=settings.bridge_url, timeout=None)
        try:
            async with self._sse.stream("GET", "/events") as resp:
                async for line in resp.aiter_lines():
                    if not line.startswith("data: "):
                        continue
                    try:
                        evt = json.loads(line[6:])
                    except json.JSONDecodeError:
                        log.warning("bad sse line: %s", line)
                        continue
                    await self._dispatch(evt)
                    if self._stop_event.is_set():
                        break
        except (httpx.ReadError, asyncio.CancelledError):
            pass
        finally:
            await self._sse.aclose()

    async def _dispatch(self, evt: dict) -> None:
        # Fire callbacks as fire-and-forget tasks so the SSE loop never
        # blocks on a slow handler (e.g. the chat handler's 4-8s human-feel
        # delay + LLM call). This lets multiple incoming chats process in
        # parallel rather than queuing behind each other.
        t = evt.get("type")
        if t == "chat_message" and self._chat_cb:
            msg = ChatMessage(
                sender_name=evt["sender_name"],
                sender_id=evt["sender_id"],
                sender_email=evt.get("sender_email"),
                text=evt["text"],
                message_id=evt.get("message_id"),
                is_private=evt.get("is_private", False),
                force_answer=bool(evt.get("force_answer", False)),
            )
            asyncio.create_task(self._chat_cb(msg))
        elif t == "participant_joined" and self._join_cb:
            p = Participant(
                name=evt["name"], user_id=evt["user_id"],
                email=evt.get("email"),
                role=evt.get("role", "attendee"),
            )
            asyncio.create_task(self._join_cb(p))
        elif t == "participant_left" and self._leave_cb:
            p = Participant(
                name=evt["name"], user_id=evt["user_id"],
                email=evt.get("email"),
                role=evt.get("role", "attendee"),
            )
            asyncio.create_task(self._leave_cb(p))
        elif t == "meeting_ended":
            self._stop_event.set()


# ---- Factory ----------------------------------------------------------

def make_client() -> ZoomClient:
    if settings.zoom_backend == "dry_run":
        return DryRunClient()
    if settings.zoom_backend == "bridge":
        return BridgeClient()
    raise ValueError(f"unknown backend: {settings.zoom_backend}")
