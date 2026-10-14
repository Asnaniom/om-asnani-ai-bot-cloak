"""
Tiny Zoom REST API client for the bot.

Currently used only to fetch meeting/webinar metadata at startup so the
WebinarMessageRunner has an authoritative scheduled start_time when RTMS
hasn't fired yet (e.g., bot started after the host clicked Start, or
RTMS isn't configured).

Uses Server-to-Server OAuth: requires ZOOM_CLIENT_ID, ZOOM_CLIENT_SECRET,
and ZOOM_ACCOUNT_ID in .env. The Marketplace app must be admin-managed
with at least `meeting:read:meeting:admin` and/or `webinar:read:webinar:admin`
scopes.

If credentials are missing or any call fails, every method returns None
gracefully — callers should treat metadata as best-effort.
"""
from __future__ import annotations

import asyncio
import base64
import logging
from datetime import datetime, timezone
from typing import Dict, Optional

import httpx

from .config import settings

log = logging.getLogger(__name__)


class ZoomAPI:
    BASE_URL = "https://api.zoom.us/v2"
    OAUTH_URL = "https://zoom.us/oauth/token"

    def __init__(self) -> None:
        self._token: Optional[str] = None
        self._token_expires_at: float = 0.0
        self._lock = asyncio.Lock()

    @staticmethod
    def _s2s_creds() -> tuple[str, str]:
        """Return (client_id, client_secret) for Server-to-Server OAuth.
        Prefers the dedicated S2S vars; falls back to the legacy general
        OAuth vars when S2S is blank (keeps single-app setups working)."""
        cid = settings.zoom_s2s_client_id or settings.zoom_client_id
        sec = settings.zoom_s2s_client_secret or settings.zoom_client_secret
        return cid, sec

    def is_configured(self) -> bool:
        cid, sec = self._s2s_creds()
        return bool(cid and sec and settings.zoom_account_id)

    async def _get_access_token(self) -> Optional[str]:
        """Fetch a short-lived access token via Server-to-Server OAuth.
        Cached for ~50 minutes (Zoom tokens are 1h)."""
        if not self.is_configured():
            return None

        async with self._lock:
            now = asyncio.get_event_loop().time()
            if self._token and now < self._token_expires_at:
                return self._token

            cid, sec = self._s2s_creds()
            creds = f"{cid}:{sec}"
            auth_b64 = base64.b64encode(creds.encode()).decode()

            async with httpx.AsyncClient(timeout=10.0) as client:
                try:
                    r = await client.post(
                        self.OAUTH_URL,
                        params={
                            "grant_type": "account_credentials",
                            "account_id": settings.zoom_account_id,
                        },
                        headers={"Authorization": f"Basic {auth_b64}"},
                    )
                    r.raise_for_status()
                    data = r.json()
                    self._token = data["access_token"]
                    # Expire 5 minutes early to avoid edge cases on long-running ops
                    self._token_expires_at = now + max(60, int(data.get("expires_in", 3600)) - 300)
                    return self._token
                except Exception as e:
                    log.warning("Zoom OAuth token fetch failed: %s", e)
                    return None

    async def get_meeting(self, meeting_id: str) -> Optional[dict]:
        """GET /v2/meetings/{meetingId} — returns the meeting JSON or None."""
        return await self._get(f"/meetings/{meeting_id}")

    async def get_webinar(self, webinar_id: str) -> Optional[dict]:
        """GET /v2/webinars/{webinarId} — returns the webinar JSON or None."""
        return await self._get(f"/webinars/{webinar_id}")

    async def get_live_privileged_participants(
        self, meeting_id: str
    ) -> Optional[Dict[str, str]]:
        """Return current host/co-host/panelist names mapped to their roles.

        The browser bridge's chat events do not contain a participant role, so
        slash-command authorization must be resolved against Zoom's live
        dashboard participant data. Webinars are tried first, then meetings.

        ``None`` means Zoom could not provide role data. An empty dict is a
        successful lookup with no currently privileged participants.
        """
        if not meeting_id:
            return None

        privileged_roles = {"host", "cohost", "co-host", "panelist"}
        for kind in ("webinars", "meetings"):
            path = f"/metrics/{kind}/{meeting_id}/participants?page_size=300&type=live"
            data = await self._get(path)
            if data is None:
                continue

            privileged: Dict[str, str] = {}
            while data is not None:
                for participant in data.get("participants", []) or []:
                    if not isinstance(participant, dict):
                        continue
                    role = str(participant.get("role") or "").strip().lower()
                    name = str(participant.get("user_name") or "").strip()
                    # The dashboard response can retain earlier join records.
                    # A leave_time marks that particular record as no longer
                    # current, even when its status field still says in_meeting.
                    if name and role in privileged_roles and not participant.get("leave_time"):
                        privileged[name] = role

                next_token = str(data.get("next_page_token") or "").strip()
                if not next_token:
                    break
                data = await self._get(
                    f"/metrics/{kind}/{meeting_id}/participants"
                    f"?page_size=300&type=live&next_page_token={next_token}"
                )

            return privileged

        return None

    async def _get(self, path: str) -> Optional[dict]:
        token = await self._get_access_token()
        if not token:
            return None
        async with httpx.AsyncClient(timeout=10.0) as client:
            try:
                r = await client.get(
                    f"{self.BASE_URL}{path}",
                    headers={"Authorization": f"Bearer {token}"},
                )
                if r.status_code == 200:
                    return r.json()
                log.info("Zoom API GET %s → %s: %s", path, r.status_code, r.text[:200])
                return None
            except Exception as e:
                log.warning("Zoom API GET %s failed: %s", path, e)
                return None

    async def ensure_bot_panelist(
        self, webinar_id: str, bot_email: str, bot_name: str
    ) -> Optional[str]:
        """Add the bot as a panelist on the webinar (idempotent: looks up
        existing entry if the email is already registered) and return the
        panelist join_url with its fresh `tk=` token.

        Returns None if OAuth isn't configured, the bot email is missing,
        or the API call fails. Caller should fall back to whatever join
        method is configured manually (MEETING_WEBINAR_TOKEN).

        Required Marketplace app scope: `webinar:write:admin` (admin tier
        is what Server-to-Server OAuth issues).
        """
        if not self.is_configured() or not bot_email or not webinar_id:
            return None

        token = await self._get_access_token()
        if not token:
            return None

        # Try POST /webinars/{id}/panelists first. Zoom returns 201 + the
        # full panelist list on success. If the bot is already a panelist,
        # Zoom returns 300 (or includes it idempotently) — fall through to
        # GET to look up the existing join_url.
        body = {"panelists": [{"email": bot_email, "name": bot_name}]}
        async with httpx.AsyncClient(timeout=10.0) as client:
            try:
                r = await client.post(
                    f"{self.BASE_URL}/webinars/{webinar_id}/panelists",
                    headers={
                        "Authorization": f"Bearer {token}",
                        "Content-Type": "application/json",
                    },
                    json=body,
                )
                if r.status_code in (200, 201):
                    join_url = self._extract_join_url(r.json(), bot_email)
                    if join_url:
                        return join_url
                else:
                    log.info(
                        "add panelist returned %s: %s",
                        r.status_code, r.text[:200],
                    )
            except Exception as e:
                log.warning("add panelist exception: %s", e)

        # Fallback: list panelists and find the bot's entry
        async with httpx.AsyncClient(timeout=10.0) as client:
            try:
                r = await client.get(
                    f"{self.BASE_URL}/webinars/{webinar_id}/panelists",
                    headers={"Authorization": f"Bearer {token}"},
                )
                if r.status_code == 200:
                    return self._extract_join_url(r.json(), bot_email)
                log.info(
                    "list panelists returned %s: %s",
                    r.status_code, r.text[:200],
                )
            except Exception as e:
                log.warning("list panelists exception: %s", e)

        return None

    @staticmethod
    def _extract_join_url(data: dict, bot_email: str) -> Optional[str]:
        """Find the panelist with our email and return its join_url."""
        if not isinstance(data, dict):
            return None
        target = bot_email.lower().strip()
        for p in data.get("panelists", []) or []:
            if not isinstance(p, dict):
                continue
            if (p.get("email") or "").lower().strip() == target:
                ju = p.get("join_url")
                if isinstance(ju, str) and ju:
                    return ju
        return None

    async def get_scheduled_start_time(self, meeting_id: str) -> Optional[datetime]:
        """Best-effort fetch of the meeting's scheduled start time.

        Tries the webinar endpoint first (since the bot's primary use case is
        webinars), then falls back to the meeting endpoint. Returns timezone-
        aware UTC datetime, or None if both fail or no scheduled time is set
        (e.g., instant meetings).
        """
        for fetcher in (self.get_webinar, self.get_meeting):
            data = await fetcher(meeting_id)
            if not data:
                continue
            iso = data.get("start_time")
            if not iso:
                continue
            try:
                # Zoom returns ISO-8601 like "2026-05-09T13:30:00Z"
                if iso.endswith("Z"):
                    iso = iso[:-1] + "+00:00"
                return datetime.fromisoformat(iso).astimezone(timezone.utc)
            except Exception as e:
                log.warning("Zoom start_time parse failed for %r: %s", iso, e)
        return None

    async def get_actual_start_time(self, meeting_id: str) -> Optional[datetime]:
        """Dashboard live metrics report the actual start, not scheduled metadata."""
        for kind in ("webinars", "meetings"):
            cursor = ""
            data = None
            for _ in range(20):
                from urllib.parse import quote
                page = await self._get(f"/metrics/{kind}?type=live&page_size=100&next_page_token={quote(cursor)}")
                if not page:
                    break
                data = next((item for item in page.get(kind, []) if str(item.get("id")) == str(meeting_id)), None)
                cursor = page.get("next_page_token", "")
                if data or not cursor:
                    break
            if data and data.get("start_time"):
                try:
                    dt = datetime.fromisoformat(data["start_time"].replace("Z", "+00:00"))
                    return dt.replace(tzinfo=dt.tzinfo or timezone.utc)
                except (ValueError, TypeError):
                    pass
        return None
