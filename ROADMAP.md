# Roadmap

What's planned but not built yet. Lives next to the code so it doesn't get lost.

When something here gets built, **move it to the README's "Built and working" section** and delete the entry from this file.

---

## Tier 1 — In-meeting capability (deeper bot, single-instance focus)

These are the next things to build before scaling. The principle: make one bot do more inside one meeting, before running multiple bots across many meetings.

### 1.1 Poll launching at scheduled times — ✅ shipped

### 1.2 Host control actions — ✅ shipped (reactions, lower hands, mute all). End-meeting deferred (too dangerous without confirmation flow).

### 1.3 Surveys / post-webinar form drop — ✅ shipped (just YAML text entries with URL — no special infrastructure needed).

### 1.4 Q&A panel support (separate from chat)

Webinars expose a separate Q&A panel distinct from chat. Bot scrapes it, answers questions, marks them as answered. Different DOM tree from chat; ~1 day of selector work.

### 1.5 Profanity / abuse filter on outgoing replies

Last-mile check on the bot's reply before it hits chat. Lightweight regex/wordlist + LLM safety classifier. Drops or substitutes flagged content.

### 1.6 Prompt caching

Anthropic's prompt caching for the static transcript portion. ~90% cost reduction on repeat questions in the same meeting. Requires moving from OpenRouter to direct Anthropic SDK (or a passthrough that supports cache_control).

### 1.7 Persistent transcript across bridge restarts

Today the RTMS buffer is in-process memory only. SQLite backing store would make a mid-meeting bridge restart non-destructive.

### 1.8 Pre-show: bot's camera + mic before host joins

Bot joins early and broadcasts a branded pre-show: a "Webinar starts in 10 minutes" graphic on its video tile + background music coming through its mic. Host (or bot as co-host) spotlights the bot so the pre-show fills attendees' screens.

**How:** Chromium fake-device flags — `--use-file-for-fake-video-capture=<path-to-y4m>` for the camera feed, `--use-file-for-fake-audio-capture=<path-to-wav>` for the mic. Bot clicks Start Video + Unmute on join. When the host joins (RTMS event), bot turns off camera/mic and reverts to normal chat-answering.

**Pairs with Tier 2.2 (workshop templates):** each template carries its own `preshow.y4m` and `preshow.wav` so different workshop types have different pre-show branding.

**Caveats:** screen share specifically is hard on macOS headless (no real desktop) — the camera-feed approach achieves the same visual outcome. Zoom's noise suppression may filter the music; account-level "Music mode" or "Suppress background noise: off" is needed.

---

## Tier 2 — Scale: master-account discovery + multi-instance

Once a single bot does everything we want, scale to multiple meetings across the org. **Build only after Tier 1 is solid.**

### 2.1 Master-account meeting discovery — ✅ partially shipped (UI), CLI pending

Shipped: manager directory at `http://127.0.0.1:8000` has an **Upcoming** tab populated by a throttled REST fetcher that scans every user under the master account. Per-webinar metadata (registrants_count, participant_capacity, host_email) is shown inline. State persists to `bridge/data/upcoming.json`.

CLI still useful for scripting / cron — not yet built:
- `python -m src.cli list-meetings [--upcoming N days]`
- `python -m src.cli register <webinar_id> --email om+<tag>@growthschool.io`
  → adds bot as panelist via `POST /webinars/{id}/panelists`, prints `tk=` join URL

**Required scopes** (already in the Marketplace app per S2S OAuth setup):
- `account:read:admin`
- `meeting:read:admin`
- `webinar:read:admin`
- `webinar:write:admin` (for adding panelists)
- `user:read:admin`

### 2.2 Workshop templates

`templates/<workshop-type>/` directory containing per-workshop config:
- `config.yaml` — bot display name, host display name, persona overrides
- `scheduled_messages.yaml` — workshop-specific timed messages
- `persona.yaml` — optional persona prompt overrides
- `knowledge/` — optional workshop-specific knowledge files

Examples already discussed: `claude-workshop`, `chatgpt-workshop`, `deepseek-workshop`, `codex-workshop`, `default`.

Templates committed to git so message changes are version-controlled and reusable across recurring sessions.

### 2.3 Multi-instance supervisor

A new top-level process (`src/supervisor.py`) that spawns N independent `(bridge, orchestrator)` pairs on different ports, each from a config row pairing `meeting_id` → `template`. Same core code, different ports + config + state files per instance.

- Process isolation: if one instance crashes, others survive.
- Per-instance state: own log file, own `webinar_messages_state_<meeting_id>.json`, own panelist email.
- Concurrency target: minimum 5 simultaneous workshops.
- Resource budget: ~250 MB headless Chromium per instance + Node + Python overhead.

### 2.4 Auto-discover + auto-join

Supervisor polls Zoom API every ~5 min, matches meeting topics to templates by pattern (e.g., topic contains "Claude" → template `claude-workshop`), auto-registers panelist + spawns instance ~2 min before meeting start, auto-cleans up after meeting ends.

Defined in a single `auto_join.yaml`:
```yaml
- topic_contains: "Claude Workshop"
  template: claude-workshop
  email_pattern: "om+claude-{date}@growthschool.io"
- topic_contains: "Codex Workshop"
  template: codex-workshop
  email_pattern: "om+codex-{date}@growthschool.io"
```

### 2.5 Web dashboard — ✅ shipped

Express-based manager UI at `http://127.0.0.1:8000` covers most of what was scoped here:
- Upcoming meetings across sub-accounts (Upcoming tab)
- Live + ended bot instances (Live + Past tabs)
- Per-meeting dashboard with chat history, status tags, force-answer override (`/meeting/<id>`)
- Spawn / stop bots from the UI (paste Zoom URL → spawn pair)

Still not in-UI: template editing, scheduled message editing. Those remain YAML-only.

---

## Tier 3 — Polish

Lower urgency, defer until Tiers 1–2 are stable.

### 3.1 Admin dashboard for post-session review

Browse every Q&A pair the bot generated, audit replies, flag for re-training.

### 3.2 Multi-page bridge

Replace multi-process with single-bridge / multi-page Playwright. Lower memory per instance (~80 MB instead of ~250 MB). Trade-off: harder to isolate failures.

### 3.3 Named cloudflared tunnels / proper VPS deployment

Stop using ephemeral cloudflared quick tunnels. Either named cloudflared tunnels (stable URL) or a small VPS with a domain + Let's Encrypt cert. Webhook URL stays valid across laptop sleep + restart.

### 3.4 Per-attendee conversation memory

Today, follow-up questions don't carry context. Adding short-term memory keyed by attendee ID would let the bot answer "yeah but what about for python?" naturally.

---

## Tier 4 — Operational quality (came up during the May 16 live-run session)

Issues observed while running the bot through a real 7-hour, 1400-attendee webinar (C53). These are smaller than tier-1 items but have to land before "leave it running unattended" is real.

### 4.1 LLM SKIP_REPLY over-application on legitimate questions

`src/brain.py:54`'s deliverable-uncertainty rule is being applied too broadly. Questions about course pricing, sprint pacing, and curriculum are getting SKIP_REPLY'd even though the prompt's PRIME DIRECTIVE says "ANSWER".

Observed examples (all skipped silently in the C53 session):
- "Are the sprints equally as fast as these sessions?"
- "Do we need to pay for the further course?"
- "Does it is in the third party app?"

**Fix:** scope the deliverable-uncertainty rule to the 4 listed items (slides / recording / certificate / follow-up email) only. Add explicit ANSWER guidance for pricing / curriculum / timing. One-line prompt tweak + Python orchestrator restart.

### 4.2 Slack notifications — activation pending

Code is shipped (manager-side: joined / ended-with-stats / 15-min-showup triggers). Dormant until:
1. `SLACK_WEBHOOK_URL` set in `.env` (create via https://api.slack.com/messaging/webhooks)
2. Manager restart

State persists to `bridge/data/slack_notified.json` so a restart doesn't re-spam old "joined" / "ended" events.

### 4.3 Manager restart without killing children

Today the manager's SIGTERM handler kills every child bridge — so restarting the manager during a live meeting drops the bot. Need either:
- A `MANAGER_LEAVE_CHILDREN_ALIVE=1` env var that skips the kill loop; OR
- Reconcile-on-startup: scan `state.json` files for `status:live` meetings + adopt their PIDs into the in-memory registry so `/api/stop` keeps working after restart.

Came up because Slack code activation needed a manager restart mid-live-meeting.

### 4.4 Cloud deployment

Local laptop is the wrong host for production webinars (the user lost the bot mid-session when the laptop went to sleep earlier in the week). Build:
- `Dockerfile` for the full stack (Node + Python + Playwright + Chromium)
- `docker-compose.yml` for manager + bridges
- `Caddyfile` for TLS-terminating reverse proxy (replaces cloudflared quick tunnels)
- `install.sh` that bootstraps a fresh VPS

Target VPS: Hetzner CX31 (~$10/mo, 8 GB RAM, fits ~5 concurrent bots at the current 250MB-per-bridge headless-Chrome budget). DigitalOcean / AWS also work.

### 4.5 Path B — RTMS transcript as primary (vs DOM caption scraping)

Today the transcript buffer comes from scraping Zoom's closed-caption DOM, which is fragile and only works when the host enables captions. RTMS already streams the same transcript directly over WebSocket. Switch to RTMS as the primary source + fall back to DOM if RTMS isn't connected. Smaller-than-Path-C upgrade, worth doing once we're cloud-hosted (RTMS needs a publicly-reachable webhook URL anyway).

### 4.6 Persistent dashboard delete button — ✅ shipped (awaiting commit)

Bridge dashboard's per-card `×` now persists via `POST /delete-event` → `deleted_seqs.json`. Survives reloads. See `bridge/node-bridge/index.js`.

### 4.7 DM public-chat fallback — ✅ shipped (awaiting commit)

When the bot can't find a DM recipient in Zoom's dropdown AND the "Hosts and Panelists" channel is also unavailable, it now falls back to public chat with `@<firstName>` prefix instead of returning HTTP 400 and silently dropping the reply. Common in webinars where attendees aren't DM-able. See `bridge/node-bridge/index.js::/send_chat`.

### 4.8 Webinar registration URL support — ✅ shipped (committed)

Manager's spawn form now accepts `/webinar/register/WN_<token>` URLs in addition to `/j/<id>` and `/wc/<id>/...`. Resolves the numeric meeting_id by scraping the registration page HTML. See commit `e4e581e`.

---

## Tier 5 — Speculative / explored-not-decided

### 5.1 Own STT via Whisper or Deepgram

Instead of consuming Zoom's caption stream (Path B) or scraping the caption DOM (current), run our own ASR on the RTMS audio stream. Pros: independent of Zoom's caption quality + works in meetings where the host disables captions. Cons: real GPU/API cost (Whisper ~$0.006/min, Deepgram ~$0.0043/min), latency.

Discussed in the May 16 session; deferred until Path B (4.5) proves insufficient. Tracked here so it isn't re-discovered later.

### 5.2 Per-attendee conversation memory

(Promoted from Tier 3.4 — same scope.) Bot should remember "you asked me about X 2 minutes ago" when a follow-up lands from the same attendee. Currently every message is processed in isolation.

---

## Operating principles for adding to this roadmap

- **Build deeper before wider.** Tier 1 fully shipped before Tier 2. Tier 2 fully shipped before Tier 3.
- **Each item has a 1–2 sentence "why"** so future-us doesn't have to re-derive the motivation.
- **When something is built, move it to the README and delete from here.** This file shrinks over time. (Tier 4 entries marked ✅ shipped above stay until their next-up commits land — at which point delete.)
- **Anything that doesn't reach Tier 1 in 3 sprints, ask whether it's still wanted.** Cut the rest.
