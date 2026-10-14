"""
Handlers wire client events to behavior:

- Greeter: welcomes new attendees (throttled)
- ChatHandler: routes incoming chat to brain or to slash command parser
- SlashCommands: /schedule, /list, /cancel, /quiet, /resume, /dm
- MessageScheduler: fires queued messages at the right time
"""
from __future__ import annotations

import asyncio
import random
import hashlib
import json
import logging
import re
import uuid
from collections import defaultdict, deque
from datetime import datetime, timedelta, time as time_t, timezone
from pathlib import Path
from typing import Deque, Dict, List, Optional, Set, TYPE_CHECKING

from .config import settings
from .zoom_client import ChatMessage, Participant, ZoomClient

if TYPE_CHECKING:
    from .brain import ClaudeClient, RAGRetriever
    from .zoom_api import ZoomAPI

log = logging.getLogger(__name__)


# ============================================================
# Greeter
# ============================================================

class Greeter:
    def __init__(self, client: ZoomClient) -> None:
        self.client = client
        self._recent: Deque[datetime] = deque()
        self._greeted: set[str] = set()

    async def on_join(self, p: Participant) -> None:
        if not settings.greet_new_attendees:
            return
        if p.role != "attendee":
            return
        if p.user_id in self._greeted:
            return

        # Throttle to N per rolling minute
        now = datetime.utcnow()
        cutoff = now - timedelta(seconds=60)
        while self._recent and self._recent[0] < cutoff:
            self._recent.popleft()
        if len(self._recent) >= settings.greet_max_per_minute:
            log.info("greet rate-limit, skip %s", p.name)
            return

        self._recent.append(now)
        self._greeted.add(p.user_id)

        # Slight delay so we don't spam during mass arrival
        await asyncio.sleep(settings.greet_delay_seconds)

        first = p.name.split()[0] if p.name else "there"
        text = (
            f"hi {first}! 👋 i'm {settings.bot_display_name}, "
            f"{settings.bot_disclosure_line.split('—', 1)[-1].strip() if '—' in settings.bot_disclosure_line else settings.bot_disclosure_line} "
            f"drop your questions in chat anytime."
        )
        try:
            await self.client.send_chat(text, to="everyone")
        except Exception as e:
            log.warning("greet failed for %s: %s", p.name, e)


# ============================================================
# Chat handler
# ============================================================

class ChatHandler:
    """Routes every chat message: slash commands, questions, or ignore."""

    # Anything starting with one of these words is treated as a question,
    # even without a trailing "?". Order doesn't matter — substring/prefix check.
    QUESTION_STARTERS = (
        "how", "what", "why", "when", "where", "who", "which",
        "is", "are", "am", "was", "were", "do", "does", "did",
        "can", "could", "will", "would", "should", "shall", "may", "might",
        "explain", "tell me", "give me", "show me", "describe",
        "any", "anyone", "anybody", "anything",
    )
    # Anything containing these phrases is also a question
    QUESTION_HINTS = ("?",)

    def __init__(
        self,
        client: ZoomClient,
        slash: "SlashCommands",
        zoom_api: Optional["ZoomAPI"] = None,
    ) -> None:
        self.client = client
        self.slash = slash
        self.zoom_api = zoom_api
        self.brain: Optional["ClaudeClient"] = None
        self.rag: Optional["RAGRetriever"] = None
        self._answers: Dict[str, Deque[datetime]] = defaultdict(deque)
        self._quiet = False
        # Answer cache: normalized question text -> (reply, timestamp).
        # Same/near-identical question asked twice in a session reuses the
        # cached answer instead of paying for another LLM call. Resets on
        # orchestrator restart (so prompt edits take effect on new sessions).
        self._answer_cache: Dict[str, str] = {}
        self._privileged_names: Set[str] = set()
        self._privileged_names_cached_at = 0.0
        self._privileged_names_cache_seconds = 30.0

    @staticmethod
    def _normalize_q(text: str) -> str:
        """Normalize a question for cache lookup: lowercase, strip punctuation,
        collapse whitespace, drop leading vocatives like 'sir'/'mam'/names."""
        t = text.strip().lower()
        # Drop trailing punctuation runs
        t = re.sub(r"[?!.\s]+$", "", t)
        # Drop leading "sir," / "ma'am," / "hi," / a single name + comma
        t = re.sub(r"^(sir|maam|ma'am|hi|hello|hey|please)[,:\s]+", "", t)
        # Collapse all internal whitespace + punctuation noise to single spaces
        t = re.sub(r"[^\w\s]", " ", t)
        t = re.sub(r"\s+", " ", t).strip()
        return t

    def set_quiet(self, q: bool) -> None:
        self._quiet = q

    def _brain(self) -> "ClaudeClient":
        if self.brain is None:
            from .brain import ClaudeClient

            self.brain = ClaudeClient()
        return self.brain

    def _rag(self) -> "RAGRetriever":
        if self.rag is None:
            from .brain import RAGRetriever

            self.rag = RAGRetriever()
        return self.rag

    async def on_message(self, msg: ChatMessage) -> None:
        text = msg.text.strip()
        log.info("chat", extra={"sender": msg.sender_name, "text": text})

        # Helper: report decision back to bridge so dashboard tags the row.
        # Safe to call multiple times; bridge re-emits each as a separate
        # chat_status event so the latest wins in the UI.
        async def _status(decision: str, reason: str = "") -> None:
            try:
                await self.client.post_status(
                    msg.sender_name, text, decision, reason,
                    message_id=msg.message_id,
                )
            except Exception:
                pass

        forced = bool(getattr(msg, "force_answer", False))

        # 0. Drop our own echoed messages — Zoom shows the bot's outgoing
        #    chat as sender "Me" (or with the bot's display name) and the
        #    Playwright tip-monitor would otherwise feed it back as input,
        #    causing an infinite self-reply loop.
        #    Care: a short prefix match collides with real people whose
        #    names are a prefix of the bot's (e.g. bot="Om Asnani AI" vs
        #    host="Om Asnani" — host gets dropped silently). So we ONLY
        #    accept the prefix match when the sender name is truncated
        #    ("..." / "…" suffix). For non-truncated senders, require
        #    exact match with the full bot name.
        # The force-answer path bypasses this — when the host clicked
        # "Force answer" in the dashboard we trust them, even if the
        # sender name happens to collide with the bot's.
        sender_raw = msg.sender_name.strip()
        sender_low = sender_raw.lower()
        bot_low = settings.bot_display_name.lower()
        if not forced:
            if sender_low == "me":
                await _status("skipped_self_echo", "sender 'me'")
                return
            if sender_low == bot_low:
                await _status("skipped_self_echo", "sender matches bot name")
                return
            if sender_raw.endswith("...") or sender_raw.endswith("…"):
                stripped = sender_low.rstrip(".").rstrip("…").strip()
                if len(stripped) >= 5 and bot_low.startswith(stripped):
                    await _status("skipped_self_echo", "truncated bot name match")
                    return

        # 1. Slash commands → any current host, co-host, or panelist
        if text.startswith("/"):
            if await self._is_command_authorized(msg):
                await self.slash.handle(msg)
            else:
                await _status(
                    "command_denied",
                    "sender is not a current host, co-host, or panelist",
                )
            return

        if not forced and (self._quiet or not settings.answer_questions):
            await _status("skipped_quiet", "bot paused or answer_questions=false")
            return

        # 2. DM to bot? always reply.
        # 3. Public chat? only if it looks like a question.
        if not forced and not msg.is_private and not self._looks_like_question(text):
            await _status("skipped_not_question", "text doesn't match question heuristics")
            return

        # 4. Per-user rate limit
        if not forced and not self._check_rate(msg.sender_id):
            log.info("rate-limited %s", msg.sender_name)
            await _status("skipped_rate", "per-user rate limit hit")
            return

        # Preserve the original 3–4 second pause for normal replies.
        # Force-answer skips this pause because the host is waiting.
        if not forced:
            await asyncio.sleep(random.uniform(3, 4))

        target = msg.sender_name

        # 6. Pre-flight delivery check — if the bridge can't currently send
        # (modal blocking, recipient picker missing, page disconnected),
        # bail BEFORE paying for the LLM. The :online model is non-trivial
        # per call and we'd rather drop the question than spend on a reply
        # we can't deliver.
        # Forced runs SKIP pre-flight: the host explicitly opted in to
        # paying for the LLM call. /send_chat does its own modal dismissal
        # + chat-panel open right before typing, so by the time delivery
        # actually attempts, the panel is usually ready even if it
        # wasn't 200ms ago when pre-flight checked.
        if not forced:
            ok, reason = await self.client.can_send(target)
            if not ok:
                log.warning("pre-flight: cannot send (%s), skipping LLM for %r", reason, msg.sender_name)
                await _status("skipped_preflight", reason)
                return

        # 7. Answer cache — same normalized question already answered this
        # session? Reuse the cached reply, no LLM call. Forced runs skip
        # the cache so the LLM is always re-asked under the override prompt.
        norm = self._normalize_q(text)
        if not forced:
            cached = self._answer_cache.get(norm) if norm else None
            if cached:
                log.info("cache hit for %r → reusing prior answer", norm[:60])
                try:
                    await self.client.send_chat(cached, to=target)
                    await _status("answered_cached", "reused prior reply")
                except Exception as e:
                    log.exception("send_chat (cached) failed: %s", e)
                    await _status("send_failed", str(e)[:120])
                return

        # 8. Get RAG context + live meeting transcript, ask brain.
        # Pull the full meeting transcript (up to 12h) so the bot can answer
        # questions about anything said since the host started, not just the
        # last few minutes. The bridge buffers everything from RTMS already.
        try:
            from .webinar_profile import WebinarProfile
            direct = None
            profile_data = None
            if settings.webinar_profile_active:
                elapsed = None
                if settings.webinar_playback_start_time:
                    try:
                        start = datetime.fromisoformat(settings.webinar_playback_start_time.replace('Z', '+00:00'))
                        if start.tzinfo is None:
                            raise ValueError('playback start needs a timezone')
                        received = msg.timestamp.replace(tzinfo=timezone.utc) if msg.timestamp.tzinfo is None else msg.timestamp
                        elapsed = int((received - start).total_seconds())
                        if elapsed < 0:
                            elapsed = None
                    except ValueError:
                        log.warning('Invalid WEBINAR_PLAYBACK_START_TIME; time-based answers require an ISO timestamp with timezone')
                profile = WebinarProfile(settings.webinar_profile_path)
                profile_data = profile.data
                direct, ctx = profile.search(text, elapsed_seconds=elapsed)
                transcript = ""
            else:
                ctx = self._rag().retrieve(text)
                transcript = await self.client.get_transcript(seconds=43200)
            reply = direct if direct else await self._brain().reply(
                msg.sender_name, text, ctx,
                recent_meeting_context=transcript,
                force_answer=forced,
            )
            # Brain returns empty string when the LLM emitted SKIP_REPLY.
            # On a forced run the prompt forbids SKIP_REPLY, so empty here
            # is rare — surface it explicitly to the dashboard.
            if not reply or not reply.strip():
                log.info("brain returned empty (SKIP), dropping reply to %s", msg.sender_name)
                await _status(
                    "skipped_brain_forced" if forced else "skipped_brain",
                    "LLM emitted SKIP_REPLY (or empty)",
                )
                return
        except Exception as e:
            log.exception("brain failed: %s", e)
            await _status("skipped_brain", f"exception: {str(e)[:120]}")
            return

        # 9. Reply directly to the person who asked
        try:
            await self.client.send_chat(reply, to=target)
            if settings.webinar_profile_active and not direct and profile_data:
                from .profile_learning import record_generated_answer
                record_generated_answer(settings.webinar_learning_log, profile_data, text, reply, 'delivered')
            # Only cache after a successful send. Caching pre-send risks
            # storing a reply that never landed; only confirmed-delivered
            # answers get reused. Forced replies are NOT cached so the
            # cache reflects natural-flow answers only.
            if norm and not forced:
                self._answer_cache[norm] = reply
                if len(self._answer_cache) > 500:
                    # Bound memory: drop oldest 100 entries (insertion-order
                    # via dict iteration order in py3.7+).
                    for k in list(self._answer_cache.keys())[:100]:
                        self._answer_cache.pop(k, None)
            await _status("answered_forced" if forced else "answered", "webinar profile: direct answer, no LLM" if direct else "LLM fallback")
        except Exception as e:
            if settings.webinar_profile_active and not direct and profile_data:
                from .profile_learning import record_generated_answer
                record_generated_answer(settings.webinar_learning_log, profile_data, text, reply, 'send_failed')
            log.exception("send_chat failed: %s", e)
            await _status("send_failed", str(e)[:120])

    @staticmethod
    def _normalized_participant_name(name: str) -> str:
        normalized = name.strip().lower()
        normalized = re.sub(
            r"\s*\((?:host|co[ -]?host|panelist)\)\s*$", "", normalized
        )
        return re.sub(r"\s+", " ", normalized).strip()

    @classmethod
    def _name_matches(cls, sender_name: str, allowed_name: str) -> bool:
        sender_raw = sender_name.strip()
        sender = cls._normalized_participant_name(sender_raw)
        allowed = cls._normalized_participant_name(allowed_name)
        if not sender or not allowed:
            return False
        if sender == allowed:
            return True
        # Zoom's compact chat notification truncates long display names.
        if sender_raw.endswith("...") or sender_raw.endswith("…"):
            prefix = sender.rstrip(".").rstrip("…").strip()
            return len(prefix) >= 5 and allowed.startswith(prefix)
        return False

    def _matches_configured_host(self, msg: ChatMessage) -> bool:
        # Email match: only fires if the integration provides email
        # (the node-bridge / Playwright path does not).
        if settings.host_email and msg.sender_email:
            if msg.sender_email.lower() == settings.host_email.lower():
                return True
        host_name = settings.host_display_name.strip()
        if not host_name:
            return False
        return self._name_matches(msg.sender_name, host_name)

    async def _is_command_authorized(self, msg: ChatMessage) -> bool:
        """Authorize commands using Zoom's current live participant roles.

        The configured host identity is retained only as a fallback when live
        role data is unavailable, which keeps existing deployments working
        without allowing an ordinary attendee through after a successful role
        lookup.
        """
        if self.zoom_api and self.zoom_api.is_configured() and settings.meeting_id:
            now = asyncio.get_running_loop().time()
            if now - self._privileged_names_cached_at >= self._privileged_names_cache_seconds:
                participants = await self.zoom_api.get_live_privileged_participants(
                    settings.meeting_id
                )
                if participants is not None:
                    self._privileged_names = set(participants.keys())
                    self._privileged_names_cached_at = now
                else:
                    # Do not retain stale authority when Zoom cannot confirm the
                    # current role. Fall back to the explicitly configured host.
                    self._privileged_names.clear()
                    self._privileged_names_cached_at = 0.0
                    return self._matches_configured_host(msg)

            return any(
                self._name_matches(msg.sender_name, name)
                for name in self._privileged_names
            )

        return self._matches_configured_host(msg)

    def _looks_like_question(self, text: str) -> bool:
        low = text.strip().lower()
        if not low:
            return False
        if settings.bot_display_name.lower() in low:
            return True
        if any(h in low for h in self.QUESTION_HINTS):
            return True
        # First word starts a question word (e.g. "how memory works in llms")
        first_word = low.split()[0] if low.split() else ""
        if first_word in self.QUESTION_STARTERS:
            return True
        # Two-word starter like "tell me", "give me"
        first_two = " ".join(low.split()[:2])
        if first_two in self.QUESTION_STARTERS:
            return True
        return False

    def _check_rate(self, user_id: str) -> bool:
        q = self._answers[user_id]
        now = datetime.utcnow()
        cutoff = now - timedelta(seconds=60)
        while q and q[0] < cutoff:
            q.popleft()
        if len(q) >= settings.answer_rate_limit_per_user_per_min:
            return False
        q.append(now)
        return True


# ============================================================
# Slash commands
# ============================================================

class SlashCommands:
    """
    Host-only chat commands:
      /schedule 5m <text> | /schedule 14:30 <text>
      /list | /cancel <id>
      /quiet | /resume
      /dm <name>: <text>
    """

    def __init__(self, client: ZoomClient, scheduler: "MessageScheduler") -> None:
        self.client = client
        self.scheduler = scheduler
        self.chat_handler: Optional[ChatHandler] = None
        self._participants: Dict[str, Participant] = {}
        # Slash-command idempotency: bridge can re-detect the same host
        # message minutes later (chat-panel re-render after dedup window
        # expired). Track (sender, text) → last fired-at so we drop the
        # repeat dispatch and run each command exactly once per 5 min.
        self._recent: Dict[tuple, datetime] = {}
        self._dedup_window = timedelta(minutes=5)

    def register_chat_handler(self, ch: ChatHandler) -> None:
        self.chat_handler = ch

    def remember_participant(self, p: Participant) -> None:
        self._participants[p.name.lower()] = p

    def forget_participant(self, p: Participant) -> None:
        self._participants.pop(p.name.lower(), None)

    async def handle(self, msg: ChatMessage) -> None:
        text = msg.text.strip()
        # Idempotency: drop if we've fired the same (sender, text) within
        # the dedup window. Sweep stale entries during the lookup.
        now = datetime.utcnow()
        key = ("id", msg.message_id) if msg.message_id else (msg.sender_name.strip().lower(), text)
        last = self._recent.get(key)
        if last and now - last < self._dedup_window:
            log.info(
                "slash dedup: dropping repeat %r from %s (last fired %ss ago)",
                text, msg.sender_name, int((now - last).total_seconds()),
            )
            return
        self._recent[key] = now
        if len(self._recent) > 200:
            cutoff = now - self._dedup_window
            self._recent = {k: t for k, t in self._recent.items() if t > cutoff}

        # Slash command confirmations go to the "Hosts and Panelists" channel
        # rather than DM'ing the host directly. Reason: in Zoom's chat dropdown
        # the host can't be selected as a DM recipient (you can't DM yourself),
        # so DM'ing them would fail and silently route to the last selected
        # attendee. The hosts-and-panelists channel is visible to the host AND
        # other panelists but not to attendees, which is the right default for
        # control-channel chatter.
        slash_reply_target = "Hosts and Panelists"

        async def reply(t: str) -> None:
            await self.client.send_chat(t, to=slash_reply_target)

        # /schedule <when> <text>
        m = re.match(r"^/schedule\s+(\S+)\s+(.+)$", text, re.DOTALL)
        if m:
            when_str, body = m.group(1), m.group(2).strip()
            try:
                fire_at = _parse_when(when_str)
            except ValueError as e:
                await reply(f"can't parse time '{when_str}': {e}")
                return
            sid = self.scheduler.schedule(fire_at, body)
            preview = body[:40] + ("..." if len(body) > 40 else "")
            await reply(
                f"✓ scheduled '{preview}' for "
                f"{fire_at.strftime('%H:%M:%S')} UTC (id: {sid})"
            )
            return

        if text == "/list":
            items = self.scheduler.list_pending()
            if not items:
                await reply("queue is empty.")
            else:
                lines = [
                    f"  {it.id}  {it.fire_at.strftime('%H:%M')}  {it.text[:50]}"
                    for it in items
                ]
                await reply("pending:\n" + "\n".join(lines))
            return

        m = re.match(r"^/cancel\s+(\S+)$", text)
        if m:
            ok = self.scheduler.cancel(m.group(1))
            await reply("cancelled." if ok else "id not found.")
            return

        if text in ("/pause", "/quiet", "/stop"):
            if self.chat_handler:
                self.chat_handler.set_quiet(True)
            await reply("⏸ bot paused. attendee questions will be ignored. /start to resume.")
            return

        if text in ("/start", "/resume", "/play"):
            if self.chat_handler:
                self.chat_handler.set_quiet(False)
            await reply("▶ bot resumed. answering attendee questions again.")
            return

        if text == "/status":
            if self.chat_handler:
                state = "PAUSED (not answering)" if self.chat_handler._quiet else "ACTIVE (answering)"
            else:
                state = "(unknown)"
            await reply(f"bot is {state}")
            return

        # ---- Polls (require co-host) ----
        m = re.match(r"^/launch[-_]?poll\s+(.+)$", text, re.IGNORECASE)
        if m:
            title = m.group(1).strip()
            ok = await self.client.launch_poll(title)
            await reply(f"✓ launched poll '{title}'" if ok else
                        f"✗ couldn't launch poll '{title}' — is it created? am I co-host?")
            return

        m = re.match(r"^/end[-_]?poll\s+(.+)$", text, re.IGNORECASE)
        if m:
            title = m.group(1).strip()
            ok = await self.client.end_poll(title)
            await reply(f"✓ ended poll '{title}'" if ok else f"✗ couldn't end poll '{title}'")
            return

        m = re.match(r"^/share[-_]?(?:poll|results)\s+(.+)$", text, re.IGNORECASE)
        if m:
            title = m.group(1).strip()
            ok = await self.client.share_poll_results(title)
            await reply(f"✓ shared results for '{title}'" if ok else f"✗ couldn't share results for '{title}'")
            return

        if text.lower() in ("/list-polls", "/listpolls", "/polls"):
            polls = await self.client.list_polls()
            if not polls:
                await reply("no polls visible. is the bot a co-host?")
            else:
                lines = [f"  • {p.get('title')} ({p.get('status')})" for p in polls]
                await reply("polls in this meeting:\n" + "\n".join(lines))
            return

        # ---- Host actions (require co-host) ----
        if text.lower() in ("/disable-reactions", "/disablereactions", "/reactions-off"):
            ok = await self.client.disable_reactions()
            await reply("✓ reactions disabled" if ok else "✗ couldn't disable reactions")
            return

        if text.lower() in ("/enable-reactions", "/enablereactions", "/reactions-on"):
            ok = await self.client.enable_reactions()
            await reply("✓ reactions enabled" if ok else "✗ couldn't enable reactions")
            return

        if text.lower() in ("/lower-hands", "/lowerhands", "/lower-all-hands"):
            ok = await self.client.lower_all_hands()
            await reply("✓ lowered all raised hands" if ok else "✗ couldn't lower hands")
            return

        if text.lower() in ("/mute-all", "/muteall"):
            ok = await self.client.mute_all()
            await reply("✓ muted all attendees" if ok else "✗ couldn't mute all")
            return

        if text.lower() in ("/cohost-status", "/cohost", "/am-i-cohost"):
            ok = await self.client.is_cohost()
            await reply("✓ bot is a co-host" if ok else
                        "✗ bot is NOT a co-host. Add bot's email to webinar Alternative Hosts in Zoom Web Portal.")
            return

        m = re.match(r"^/dm\s+([^:]+):\s*(.+)$", text)
        if m:
            name, body = m.group(1).strip().lower(), m.group(2).strip()
            target = self._participants.get(name)
            if not target:
                await reply(f"don't see anyone named '{name}' in the room.")
                return
            await self.client.send_chat(body, to=target.user_id)
            await reply(f"sent DM to {target.name}.")
            return

        await reply(
            "commands:\n"
            "  /pause /start              — pause/resume answering attendee questions\n"
            "  /status                    — show current pause state\n"
            "  /schedule <5m|14:30> <text>  — schedule a chat message\n"
            "  /list                      — show queued scheduled messages\n"
            "  /cancel <id>\n"
            "  /dm <name>: <text>\n"
            "\nPolls (bot must be co-host):\n"
            "  /launch-poll <name>\n"
            "  /end-poll <name>\n"
            "  /share-poll <name>\n"
            "  /list-polls\n"
            "\nHost actions (bot must be co-host):\n"
            "  /disable-reactions /enable-reactions\n"
            "  /lower-hands /mute-all\n"
            "  /cohost-status             — check if bot has co-host privileges"
        )


# ============================================================
# Message scheduler
# ============================================================

class _Scheduled:
    __slots__ = ("id", "fire_at", "text")

    def __init__(self, sid: str, fire_at: datetime, text: str) -> None:
        self.id = sid
        self.fire_at = fire_at
        self.text = text


class MessageScheduler:
    """In-memory queue. For persistence, swap to APScheduler+SQLite."""

    def __init__(self, client: ZoomClient) -> None:
        self.client = client
        self._items: Dict[str, _Scheduled] = {}

    def schedule(self, fire_at: datetime, text: str) -> str:
        sid = uuid.uuid4().hex[:6]
        self._items[sid] = _Scheduled(sid, fire_at, text)
        return sid

    def cancel(self, sid: str) -> bool:
        return self._items.pop(sid, None) is not None

    def list_pending(self) -> List[_Scheduled]:
        return sorted(self._items.values(), key=lambda x: x.fire_at)

    async def run(self) -> None:
        while True:
            now = datetime.utcnow()
            due = [it for it in list(self._items.values()) if it.fire_at <= now]
            for it in due:
                try:
                    await self.client.send_chat(it.text, to="everyone")
                    log.info("scheduled fired", extra={"id": it.id})
                except Exception as e:
                    log.exception("scheduled send failed: %s", e)
                self._items.pop(it.id, None)
            await asyncio.sleep(2)


# ============================================================
# Time parsing
# ============================================================

def _parse_when(s: str) -> datetime:
    """Accept '5m', '90s', '2h', or 'HH:MM' (24h, UTC today)."""
    now = datetime.utcnow()

    m = re.match(r"^(\d+)([smh])$", s)
    if m:
        n, unit = int(m.group(1)), m.group(2)
        delta = {
            "s": timedelta(seconds=n),
            "m": timedelta(minutes=n),
            "h": timedelta(hours=n),
        }[unit]
        return now + delta

    m = re.match(r"^(\d{1,2}):(\d{2})$", s)
    if m:
        h, mi = int(m.group(1)), int(m.group(2))
        if not (0 <= h < 24 and 0 <= mi < 60):
            raise ValueError("hour or minute out of range")
        target = now.replace(hour=h, minute=mi, second=0, microsecond=0)
        if target <= now:
            target += timedelta(days=1)
        return target

    raise ValueError("use '5m', '90s', '2h' or 'HH:MM'")


# ============================================================
# Webinar-relative scheduled messages
# ============================================================

def _parse_offset(s: str) -> timedelta:
    """Parse 'H:MM:SS' / 'MM:SS' / '5m' / '90s' into a timedelta from T=0."""
    s = s.strip()
    # H:MM:SS or MM:SS form
    parts = s.split(":")
    if 2 <= len(parts) <= 3 and all(p.strip().isdigit() for p in parts):
        nums = [int(p) for p in parts]
        if len(nums) == 3:
            h, m, sec = nums
        else:
            h, m, sec = 0, nums[0], nums[1]
        if not (0 <= m < 60 and 0 <= sec < 60):
            raise ValueError(f"minutes/seconds out of range in {s!r}")
        return timedelta(hours=h, minutes=m, seconds=sec)
    # 5m / 90s / 2h
    m = re.match(r"^(\d+)([smhd])$", s)
    if m:
        n, unit = int(m.group(1)), m.group(2)
        return timedelta(**{
            "s": dict(seconds=n),
            "m": dict(minutes=n),
            "h": dict(hours=n),
            "d": dict(days=n),
        }[unit])
    raise ValueError(f"can't parse offset {s!r} — use 'H:MM:SS', 'MM:SS', '5m', '90s', '2h'")


def _stable_id(meeting_id: str, at: str, text: str) -> str:
    h = hashlib.sha1(f"{meeting_id}|{at}|{text}".encode("utf-8")).hexdigest()
    return h[:12]


# Actions that can appear in webinar_messages.yaml entries. Each requires
# the bot to be a co-host in the meeting (see README "Co-host setup").
# Polls also require the named poll to be pre-created in the Zoom Web Portal.
ALLOWED_ACTIONS = {
    "launch_poll",
    "end_poll",
    "share_poll_results",
    "disable_reactions",
    "enable_reactions",
    "lower_all_hands",
    "mute_all",
}


async def _dispatch_action(client: ZoomClient, action: str, poll_title: str) -> bool:
    """Route an action name to the corresponding ZoomClient method.
    Returns True on success, False otherwise (logged at the call site)."""
    if action == "launch_poll":
        return await client.launch_poll(poll_title)
    if action == "end_poll":
        return await client.end_poll(poll_title)
    if action == "share_poll_results":
        return await client.share_poll_results(poll_title)
    if action == "disable_reactions":
        return await client.disable_reactions()
    if action == "enable_reactions":
        return await client.enable_reactions()
    if action == "lower_all_hands":
        return await client.lower_all_hands()
    if action == "mute_all":
        return await client.mute_all()
    log.warning("unknown action: %s", action)
    return False


class WebinarMessageRunner:
    """Loads webinar-relative scheduled messages from a YAML file and fires
    them at their absolute times.

    Anchor (T=0) resolution priority:
      1. settings.webinar_start_time (manual override; ISO-8601)
      2. Bridge /meeting-state (RTMS — set when host clicked Start)
      3. Zoom REST API meeting/webinar metadata
      4. Bot startup time (fallback; logged as a warning)

    Persistence: a JSON file at settings.webinar_state_path tracks fired
    message IDs per meeting, so a mid-session orchestrator restart does
    not re-fire messages that already went out.

    YAML schema:
      - at: "H:MM:SS"      (offset from T=0)
        text: "..."
        to: "everyone"     (optional; default "everyone")
        catch_up: true     (optional; default true. If false, missed
                            messages are skipped silently on restart.)
    """

    def __init__(self, client: ZoomClient, zoom_api=None) -> None:
        self.client = client
        self.zoom_api = zoom_api  # optional ZoomAPI instance
        self._messages: List[Dict] = []  # parsed entries with computed fire_at
        self._fired: Set[str] = set()
        self._anchor: Optional[datetime] = None
        self._meeting_id = settings.meeting_id or "no-meeting-id"
        self._state_path = Path(settings.webinar_state_path)
        self._task: Optional[asyncio.Task] = None

    async def start(self) -> None:
        """Resolve anchor, load YAML + state, kick off the firing loop."""
        path = Path(settings.webinar_messages_path)
        if not path.exists():
            log.info("no webinar_messages.yaml at %s; skipping runner", path)
            return

        self._anchor = self._anchor or await self._resolve_anchor()
        if self._anchor is None and settings.webinar_profile_active:
            log.warning("Profile actions waiting for verified actual meeting start")
            self._task = asyncio.create_task(self._wait_for_profile_anchor())
            return
        if self._anchor is None:
            log.warning(
                "couldn't resolve webinar anchor; falling back to bot start time. "
                "Set WEBINAR_START_TIME or wait for RTMS."
            )
            self._anchor = datetime.now(timezone.utc)

        self._fired = self._load_state()
        self._messages = self._load_yaml(path)
        if not self._messages:
            log.info("webinar_messages.yaml has no valid entries; runner idle")
            return

        log.info(
            "webinar message runner: anchor=%s, %d messages loaded, %d already fired",
            self._anchor.isoformat(), len(self._messages), len(self._fired),
        )
        self._task = asyncio.create_task(self._loop())

    async def stop(self) -> None:
        if self._task:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass

    async def _wait_for_profile_anchor(self):
        while self._anchor is None:
            await asyncio.sleep(15)
            self._anchor = await self._resolve_anchor()
        await self.start()

    async def _resolve_anchor(self) -> Optional[datetime]:
        # 1. Manual override
        if settings.webinar_start_time:
            try:
                iso = settings.webinar_start_time
                if iso.endswith("Z"):
                    iso = iso[:-1] + "+00:00"
                dt = datetime.fromisoformat(iso)
                if dt.tzinfo is None:
                    dt = dt.replace(tzinfo=timezone.utc)
                log.info("webinar anchor: manual WEBINAR_START_TIME = %s", dt.isoformat())
                return dt.astimezone(timezone.utc)
            except Exception as e:
                log.warning("WEBINAR_START_TIME parse failed (%r): %s", settings.webinar_start_time, e)

        # 2. Bridge /meeting-state (RTMS)
        try:
            state = await self.client.get_meeting_state()
            ts = state.get("meeting_started_ts") if isinstance(state, dict) else None
            if ts:
                dt = datetime.fromtimestamp(ts / 1000.0, tz=timezone.utc)
                log.info("webinar anchor: bridge RTMS event = %s", dt.isoformat())
                return dt
        except Exception:
            pass

        if settings.webinar_profile_active:
            if self.zoom_api and self.zoom_api.is_configured():
                return await self.zoom_api.get_actual_start_time(self._meeting_id)
            return None

        # 3. Zoom API meeting/webinar metadata
        if self.zoom_api and self.zoom_api.is_configured() and self._meeting_id:
            try:
                dt = await self.zoom_api.get_scheduled_start_time(self._meeting_id)
                if dt:
                    log.info("webinar anchor: Zoom API scheduled start = %s", dt.isoformat())
                    return dt
            except Exception as e:
                log.warning("Zoom API anchor lookup failed: %s", e)

        return None

    def _load_yaml(self, path: Path) -> List[Dict]:
        try:
            import yaml
        except ImportError:
            log.error("pyyaml not installed; webinar messages disabled")
            return []
        try:
            data = yaml.safe_load(path.read_text(encoding="utf-8")) or []
        except Exception as e:
            log.error("webinar_messages.yaml parse failed: %s", e)
            return []
        if not isinstance(data, list):
            log.error("webinar_messages.yaml must be a list of entries")
            return []

        out: List[Dict] = []
        now_utc = datetime.now(timezone.utc)
        for raw in data:
            if not isinstance(raw, dict):
                continue
            if raw.get("enabled") is False:
                continue
            at_str = str(raw.get("at", "")).strip()
            action = str(raw.get("action", "")).strip().lower()
            text = str(raw.get("text", "")).strip()
            poll_title = str(raw.get("poll", raw.get("poll_title", ""))).strip()
            # Each entry must have either text (default chat send) or action.
            if not at_str or (not text and not action):
                log.warning("webinar entry needs 'at' + ('text' or 'action'), skipping: %r", raw)
                continue
            if action and action not in ALLOWED_ACTIONS:
                log.warning("webinar entry unknown action %r, skipping", action)
                continue
            try:
                offset = _parse_offset(at_str)
            except ValueError as e:
                log.warning("webinar entry bad offset %r: %s", at_str, e)
                continue
            to = str(raw.get("to", "everyone")).strip() or "everyone"
            catch_up = bool(raw.get("catch_up", True))
            timing_basis = str(raw.get("timing_basis", "meeting_start"))
            if timing_basis == "recording_playback":
                try:
                    value = settings.webinar_playback_start_time
                    if not value:
                        raise ValueError("actual recording playback start was not entered")
                    playback_anchor = datetime.fromisoformat(value.replace("Z", "+00:00"))
                    if playback_anchor.tzinfo is None:
                        raise ValueError("playback start needs a timezone")
                    entry_anchor = playback_anchor.astimezone(timezone.utc)
                except ValueError as error:
                    log.warning("recording playback action held: %s", error)
                    continue
            elif timing_basis == "meeting_start":
                entry_anchor = self._anchor
            else:
                log.warning("webinar entry unknown timing basis %r, skipping", timing_basis)
                continue
            # Stable ID covers both message and action entries
            id_input = (action + ":" + poll_title) if action else text
            sid = _stable_id(self._meeting_id, at_str, timing_basis + ":" + id_input)

            fire_at = entry_anchor + offset
            # Past-due handling
            if fire_at < now_utc:
                if catch_up and sid not in self._fired:
                    # Fire on the next tick so the loop picks it up cleanly
                    fire_at = now_utc + timedelta(seconds=1)
                    log.info("catch-up: %s scheduled in 1s (was %s)", sid, at_str)
                else:
                    # Already past + no catch-up, OR already in fired set:
                    # skip silently. Mark as fired so we don't re-evaluate.
                    if sid not in self._fired:
                        log.info("skipping past message (catch_up=false): %s at=%s", sid, at_str)
                        self._fired.add(sid)
                    continue

            out.append({
                "id": sid,
                "at": at_str,
                "fire_at": fire_at,
                "text": text,
                "to": to,
                "catch_up": catch_up,
                "action": action,
                "poll_title": poll_title,
                "timing_basis": timing_basis,
            })

        # Persist any 'skipped' state changes
        self._save_state()
        return out

    def _state_key(self) -> str:
        if settings.webinar_profile_active and self._anchor:
            return f"{self._meeting_id}:{self._anchor.isoformat()}"
        return self._meeting_id or "default"

    def _load_state(self) -> Set[str]:
        path = self._state_path
        if not path.exists():
            return set()
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            return set()
        bucket = data.get("by_meeting", {}).get(self._state_key(), {})
        return set(bucket.get("fired_ids", []))

    def _save_state(self) -> None:
        path = self._state_path
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            data = {}
            if path.exists():
                try:
                    data = json.loads(path.read_text(encoding="utf-8"))
                except Exception:
                    data = {}
            data.setdefault("by_meeting", {}).setdefault(self._state_key(), {})
            bucket = data["by_meeting"][self._state_key()]
            bucket["fired_ids"] = sorted(self._fired)
            bucket["anchor_iso"] = self._anchor.isoformat() if self._anchor else None
            path.write_text(json.dumps(data, indent=2), encoding="utf-8")
        except Exception as e:
            log.warning("webinar state save failed: %s", e)

    async def _loop(self) -> None:
        while True:
            try:
                await asyncio.sleep(1)
                now = datetime.now(timezone.utc)
                for msg in list(self._messages):
                    if msg["id"] in self._fired:
                        self._messages.remove(msg)
                        continue
                    if msg["fire_at"] > now:
                        continue
                    # Time to fire
                    action = msg.get("action") or ""
                    try:
                        if action:
                            ok = await _dispatch_action(self.client, action, msg.get("poll_title", ""))
                            log.info(
                                "webinar action fired: id=%s at=%s action=%s poll=%r ok=%s",
                                msg["id"], msg["at"], action, msg.get("poll_title", ""), ok,
                            )
                        else:
                            await self.client.send_chat(msg["text"], to=msg["to"])
                            log.info(
                                "webinar message fired: id=%s at=%s text=%r",
                                msg["id"], msg["at"], msg["text"][:60],
                            )
                    except Exception as e:
                        log.exception("webinar entry fire failed: %s", e)
                    self._fired.add(msg["id"])
                    self._save_state()
                    self._messages.remove(msg)
            except asyncio.CancelledError:
                raise
            except Exception as e:
                log.exception("webinar runner loop error: %s", e)
                await asyncio.sleep(5)
