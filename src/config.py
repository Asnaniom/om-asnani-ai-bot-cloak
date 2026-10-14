"""Settings loaded from .env. All knobs live here."""
from __future__ import annotations

from pathlib import Path
from typing import Literal

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    # Backend
    zoom_backend: Literal["dry_run", "bridge"] = "dry_run"
    bridge_url: str = "http://127.0.0.1:8765"

    # Meeting to join
    meeting_id: str = ""
    meeting_password: str = ""
    meeting_zak: str = ""
    meeting_webinar_token: str = ""  # panelist tk= token from panelist join link

    # Zoom SDK credentials (the bridge reads these too)
    zoom_sdk_key: str = ""
    zoom_sdk_secret: str = ""

    # LLM — OpenRouter
    openrouter_api_key: str = ""
    openrouter_base_url: str = "https://openrouter.ai/api/v1"
    anthropic_model: str = "openrouter/free"

    # Identity
    bot_display_name: str = "Om Asnani AI"
    bot_avatar_url: str = ""
    bot_disclosure_line: str = (
        "Hi! I'm Om Asnani's AI co-host — happy to help while he's presenting."
    )
    # Email used when auto-registering the bot as a webinar panelist via the
    # Zoom REST API (see `src/zoom_api.py::ensure_bot_panelist`). Can be a
    # throwaway address; Zoom will send a panelist invite to it but the
    # programmatic join_url returned by the API works regardless of whether
    # the inbox is monitored. Required for auto-register; if blank, the bot
    # falls back to MEETING_WEBINAR_TOKEN from .env.
    bot_email: str = ""
    # When true, the orchestrator calls Zoom's REST API at startup to add the
    # bot as a panelist and uses the fresh join URL. Falls through to the
    # static MEETING_WEBINAR_TOKEN if the API call fails or required config
    # is missing. Set false to force using the static token only.
    auto_register_panelist: bool = True

    # Host (used for slash command authorization)
    # host_email: matches against ChatMessage.sender_email — only useful with
    #   integrations that expose attendee emails (the web-client bridge does not).
    # host_display_name: matches against ChatMessage.sender_name with a
    #   truncation-tolerant prefix match. This is the practical one for the
    #   node-bridge / Playwright path.
    host_email: str = ""
    host_display_name: str = ""

    # Behavior
    greet_new_attendees: bool = True
    greet_delay_seconds: int = 3
    greet_max_per_minute: int = 10
    answer_questions: bool = True
    answer_rate_limit_per_user_per_min: int = 2

    webinar_profile_path: str = ""
    webinar_profile_active: bool = False
    webinar_learning_log: str = ""
    # Actual start of playback for this rerun, supplied per join (ISO-8601).
    webinar_playback_start_time: str = ""

    # RAG
    knowledge_dir: Path = Path("./knowledge")
    vector_store_path: Path = Path("./vector_store")
    embedding_model: str = "all-MiniLM-L6-v2"
    rag_top_k: int = 4
    rag_backend: Literal["lexical", "faiss"] = "lexical"

    # Webinar-relative scheduled messages (loaded from YAML at startup)
    webinar_messages_path: Path = Path("./webinar_messages.yaml")
    # State file recording which messages have already fired, keyed by
    # meeting_id, so a mid-meeting orchestrator restart doesn't re-fire them.
    webinar_state_path: Path = Path("./webinar_messages_state.json")
    # Manual override for the webinar's T=0. ISO-8601, e.g.
    # "2026-05-09T19:00:00+05:30". If empty, the runner auto-detects via
    # (1) bridge /meeting-state (RTMS), (2) Zoom API meeting metadata,
    # (3) bot startup time.
    webinar_start_time: str = ""

    # Zoom Marketplace credentials.
    # The RTMS path (zoom_client_id/secret/webhook_secret_token) and the
    # REST API path (zoom_s2s_client_id/secret + zoom_account_id) are kept
    # SEPARATE because they live in two different Marketplace apps:
    #   - General OAuth app: signs/auths RTMS webhooks + WebSocket. Older,
    #     uses zoom_client_id / zoom_client_secret.
    #   - Server-to-Server OAuth app: programmatic REST API access (panelist
    #     registration, meeting metadata). Newer, uses zoom_s2s_client_id /
    #     zoom_s2s_client_secret + zoom_account_id.
    # Falling back to client_id/secret if s2s credentials are blank lets
    # legacy single-app setups keep working without code changes.
    zoom_client_id: str = ""
    zoom_client_secret: str = ""
    zoom_account_id: str = ""
    zoom_webhook_secret_token: str = ""
    zoom_s2s_client_id: str = ""
    zoom_s2s_client_secret: str = ""


settings = Settings()
