# Om Asnani AI — Self-Hosted Multi-Meeting Webinar Co-host

A self-hosted AI bot platform that joins your Zoom webinars as a panelist, reads chat in real time, and answers attendee questions in your voice — grounded in the **live meeting transcript** plus your own knowledge base. No managed bot services. You own the whole stack.

Built for running **multiple webinars in parallel**: a single always-on `manager` process serves a multi-meeting directory at `http://127.0.0.1:8000/`, spawns and tears down bots on demand, persists every chat to disk for post-meeting review, and offers a live debug dashboard per meeting with a "Force answer" override when the bot's heuristics get something wrong.

> Same data flow Zoom AI Companion uses internally — except yours, on your hardware, with your prompt, your knowledge base, and your audit log.

---

## What it does

### Per-meeting bot capability

- **Joins your Zoom webinar headlessly** via the Zoom web client. Auto-registers itself as a panelist via Zoom's Server-to-Server OAuth API at startup — you paste a meeting URL (or just the meeting ID), the bot fetches its own `tk=` join token.
- **Reads the public chat in real time** by scraping Zoom's web client DOM. Detects questions even without a `?`. Filters its own outgoing messages so it doesn't reply to itself. Cross-monitor dedup so virtualization re-mounts don't re-emit old messages.
- **Streams the full meeting transcript** via Zoom RTMS (when configured). Captures everything from the moment the host hits Start, regardless of when the bot itself joined.
- **Answers in your voice** with ranked source priority: live meeting transcript → knowledge base → general knowledge. Recency-aware grounding (most recent coverage wins, with explicit-earlier exception for follow-up questions).
- **Host pause/resume mid-meeting** via slash commands (`/pause`, `/start`, `/status`). Host-only slash commands also cover scheduling, polls, and host actions.
- **Webinar-relative scheduled messages** from a YAML config, anchored to the host's actual Start time.
- **Polls + host control actions** (when bot is co-host): launch/end/share polls, disable/enable reactions, lower hands, mute all.
- **Identity lock** — never reveals the underlying model. If asked, the bot says it's the host's AI co-host. Strips reasoning-leak preludes before reply hits chat.

### Multi-meeting platform

- **Always-on manager** at `http://127.0.0.1:8000/` — directory UI listing every meeting (live + ended) as a card with live participant counts, chat statistics, and a Force-answer-enabled dashboard link.
- **Add a meeting from the UI** by pasting any Zoom meeting URL. Manager spawns a fresh bridge + Python pair on the next free port.
- **Disk persistence per meeting** under `bridge/data/meetings/<meeting_id>/` — every chat event, status decision, and metadata snapshot survives bridge restarts and process crashes. Bot rejoining the same meeting picks up where it left off.
- **Read-only ended-meeting logs** — once a meeting ends, the card stays in the directory; click it to replay every chat message + status decision the bot saw.

### Observability & overrides

- **Live debug dashboard per meeting** at `http://127.0.0.1:<port>/dashboard` — sticky header with bot status + meeting title + participant counts. Card-style chat feed with colored status tags (Answered / Cache hit / Forced / Skipped / Send failed / Self-echo), reason text, and per-card delete.
- **Clickable answered/forced/skipped filter tiles** on the dashboard header — click to filter the feed; stacks with the text search box.
- **"Force answer" button** on every skipped chat. One click re-runs the pipeline with all filters bypassed AND a prompt override that forbids the LLM from emitting SKIP_REPLY. For when the bot incorrectly skipped a perfectly answerable question.
- **Webhook-based participant counter** captures peak attendance from BEFORE the bot joined (DOM scraping alone can only see from join forward).

### Post-meeting analysis

- **Ended-meeting card statistics**: total chat messages, answered / skipped / forced / pending counts, meeting duration, top repeat questions, average message length, negative-marker count.
- **Automated CSAT polls**: pre-create a poll in Zoom Web Portal → configure poll name + offset on the meeting card → bridge auto-launches/ends/shares at the configured time → manager fetches results post-meeting via Zoom REST API → card shows average score + response count + distribution histogram.

Cost per webinar with paid Anthropic Haiku 4.5: ~$1-3 for a typical 1-3h session. Detailed breakdown below.

---

## Architecture

Three layers of processes, all on `127.0.0.1`:

```
                                  Zoom Webhooks                       Zoom REST API
                                  (rtms_started,                      (S2S OAuth:
                                  participant_*)                       panelist registration,
                                           │                           past-meeting polls)
                                           │                                  │
                                           ▼                                  ▼
                                ┌──────────────────────┐
                                │ manager (port 8000)  │       Always-on
                                │                      │       Reads bridge/data/*
                                │ - directory UI       │       Spawns bridges on demand
                                │ - /api/spawn         │       Per-meeting CSAT scheduling
                                │ - /zoom-webhook      │       Stats computation
                                │ - /api/csat-config   │
                                └─────┬────────────────┘
                                      │ spawns child processes
                ┌─────────────────────┼─────────────────────┐
                ▼                     ▼                     ▼
         bridge 8765           bridge 8766           bridge 8767
       (Node + Playwright)    (Node + Playwright)  (Node + Playwright)
                │                     │                     │
                │ ▲                   │ ▲                   │ ▲
                │ │ HTTP/SSE          │ │                   │ │
                ▼ │                   ▼ │                   ▼ │
       python orchestrator   python orchestrator   python orchestrator
       (persona + LLM        (persona + LLM        (persona + LLM
        + slash + handler)    + slash + handler)    + slash + handler)
                │
                ▼
       Anthropic Haiku 4.5 via OpenRouter
```

Storage on disk:

```
bridge/data/
├── meetings/<meeting_id>/
│   ├── state.json         ← latest snapshot, refreshed every 5s
│   ├── events.jsonl       ← every chat_message + chat_status, append-only
│   ├── csat_config.json   ← (optional) CSAT poll config
│   ├── csat_state.json    ← (optional) CSAT scheduler state
│   └── csat_results.json  ← (optional) post-meeting CSAT averages
└── logs/                  ← child-process stdout/stderr
```

The manager reads this directory; bridges write to it. Surviving a bridge crash = state.json + events.jsonl still on disk.

---

## Quick start

### Prereqs

- macOS or Linux (Playwright supports both)
- Node 22+, Python 3.10+
- Zoom plan that supports webinars + RTMS (Business/Education/Enterprise tier; Pro depending on add-ons)
- OpenRouter account with credits for Haiku 4.5
- `cloudflared` (optional, for Zoom webhooks)

### Install

```bash
git clone <this repo>
cd om-asnani-ai-bot

# Python
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt

# Bridge (shared node_modules used by both bridge + manager)
cd bridge/node-bridge && npm install
npx playwright install chromium
cd ../..

# Manager shares node_modules via a symlink (one-time setup)
ln -sf "$(pwd)/bridge/node-bridge/node_modules" bridge/manager/node_modules
```

### Configure

```bash
cp .env.example .env
```

Required values:

```bash
# LLM
OPENROUTER_API_KEY=sk-or-v1-...
ANTHROPIC_MODEL=anthropic/claude-haiku-4.5

# Bot identity
BOT_DISPLAY_NAME=Om Asnani AI
BOT_EMAIL=om+1@growthschool.io  # any valid email; used for panelist registration
BOT_DISCLOSURE_LINE=Hi! I'm Om Asnani's AI co-host — happy to help while he's presenting.

# Host control (slash commands like /pause, /start)
HOST_DISPLAY_NAME=Outskill   # whatever the host's Zoom display name is

# Zoom Server-to-Server OAuth (for auto-panelist registration + CSAT fetch)
ZOOM_ACCOUNT_ID=...
ZOOM_S2S_CLIENT_ID=...
ZOOM_S2S_CLIENT_SECRET=...

# Zoom General OAuth (for RTMS webhooks — optional but recommended)
ZOOM_CLIENT_ID=...
ZOOM_CLIENT_SECRET=...
ZOOM_WEBHOOK_SECRET_TOKEN=...
```

See the **Zoom Marketplace setup** section below for how to create the two OAuth apps and which scopes to grant.

### Run

One terminal — start the always-on manager:

```bash
node bridge/manager/index.js
```

You'll see:

```
  ╭──────────────────────────────────────────────────────────────╮
  │  Manager UI (always on):                                     │
  │  http://127.0.0.1:8000                                       │
  │  Paste a Zoom URL to add a new meeting from the UI.          │
  ╰──────────────────────────────────────────────────────────────╯
```

Open `http://127.0.0.1:8000/` in a browser. Paste a Zoom meeting URL (or just the meeting ID) into the "+ Add meeting" form. Manager spawns a bridge + Python pair, fetches a panelist token via S2S OAuth, joins the meeting. Card appears with live participant counts within ~15s.

To stop everything: Ctrl-C the manager process — it sends SIGTERM to all spawned children, who exit cleanly after marking their meetings as ended on disk.

To stop a single meeting only: not currently a UI button — kill the bridge's process directly or wait for the meeting to end naturally.

---

## Zoom Marketplace setup

You need **two separate Marketplace apps** on the same Zoom account:

### App 1: Server-to-Server OAuth (for REST API access)

Used for: auto-registering the bot as a panelist + fetching past-meeting poll results.

1. https://marketplace.zoom.us/develop/create → **Build App → Server-to-Server OAuth**
2. **Information / Activation** — fill in basic name/contact + activate
3. **Scopes** — add:
   - `webinar:write:panelist:admin` (add bot as panelist)
   - `webinar:read:list_panelists:admin` (look up panelist to get join URL)
   - `webinar:read:past_webinar_polls:admin` (CSAT post-meeting results fetch) — or the broader `webinar:read:webinar:admin`
4. **App Credentials** — copy Account ID, Client ID, Client Secret into `.env` as `ZOOM_ACCOUNT_ID`, `ZOOM_S2S_CLIENT_ID`, `ZOOM_S2S_CLIENT_SECRET`

### App 2: General OAuth (for RTMS + participant webhooks)

Used for: live transcript stream + real-time participant join/leave events for peak tracking.

1. https://marketplace.zoom.us/develop/create → **Build App → General App**
2. **Surface** → enable Meetings + Webinars
3. **Scopes** → add anything that mentions "rtms" / "real-time media"
4. **Event Subscriptions** → method `Webhook`:
   - Endpoint URL: `https://<your-tunnel>/zoom-webhook` (point at the manager's port 8000 via cloudflared or your own domain)
   - Events to subscribe:
     - `meeting.rtms_started`, `meeting.rtms_stopped` (transcript stream)
     - `webinar.participant_joined`, `webinar.participant_left` (peak counter)
     - (optional) `meeting.participant_joined`, `meeting.participant_left` for non-webinar meetings
5. Copy **Client ID**, **Client Secret**, **Secret Token** into `.env` as `ZOOM_CLIENT_ID`, `ZOOM_CLIENT_SECRET`, `ZOOM_WEBHOOK_SECRET_TOKEN`
6. **Activate** the app

### Public webhook URL (for App 2)

The manager needs a public HTTPS URL Zoom can POST to. Quick options:

**Quick test — cloudflared quick tunnel:**
```bash
cloudflared tunnel --url http://127.0.0.1:8000
```
Prints a `https://*.trycloudflare.com` URL. Paste into Marketplace as the webhook URL + `/zoom-webhook`. **This URL is ephemeral — dies on cloudflared restart.**

**Production — named cloudflared tunnel or a VPS with a domain:** stable URL across restarts. See ROADMAP.md item 3.3.

### Co-host setup (one-time per webinar)

Polls and host control actions require co-host privileges. Two ways to grant:

- **Zoom Web Portal** → edit webinar → Settings → Alternative Hosts → add `BOT_EMAIL`. The bot auto-promotes on join.
- **Or in-meeting**: right-click the bot in Participants → Make Co-Host.

The bot logs whether it has co-host privileges on startup.

---

## Dashboards

| URL | What it does |
|---|---|
| `http://127.0.0.1:8000/` | **Manager directory.** Lists every meeting (live + ended) with participant counts, chat stats, CSAT config/results. Includes the "+ Add meeting" form. |
| `http://127.0.0.1:8000/meeting/<id>` | **Read-only ended-meeting log.** Replays the event stream from `events.jsonl`. |
| `http://127.0.0.1:<port>/dashboard` | **Live debug dashboard per bridge.** Real-time chat feed with status tags, Force-answer buttons, clickable filter tiles, search. |

Bridge ports are assigned automatically starting at 8765. Each meeting card on the directory links to its bridge's dashboard.

---

## Host slash commands

Sent in Zoom chat by the registered `HOST_DISPLAY_NAME`. Best practice: send in the "Hosts and Panelists" channel so attendees don't see them. Bot confirms each action in the same channel.

| Command | Effect |
|---|---|
| `/pause` (or `/quiet`, `/stop`) | Stop answering attendee questions. Scheduled messages still fire. |
| `/start` (or `/resume`, `/play`) | Resume answering. |
| `/status` | Bot DMs back its current state (ACTIVE / PAUSED). |
| `/schedule 5m <text>` | Send `<text>` to chat in 5 minutes. |
| `/schedule 14:30 <text>` | Send at 14:30 local time. |
| `/list` | List queued scheduled messages. |
| `/cancel <id>` | Cancel a scheduled message. |
| `/dm <name>: <text>` | Privately DM a participant. |
| `/launch-poll <name>` | Launch a pre-created poll by title. Requires co-host. |
| `/end-poll <name>` | End an active poll. |
| `/share-poll <name>` | Share results of an ended poll. |
| `/list-polls` | List polls visible in this meeting. |
| `/disable-reactions` / `/enable-reactions` | Toggle attendee reactions. |
| `/lower-hands` | Lower all raised hands. |
| `/mute-all` | Mute all attendees. |
| `/cohost-status` | Bot reports whether it has co-host privileges. |
| `/help` (or anything else starting with `/`) | List commands. |

Slash commands are de-duplicated per-sender for 5 minutes — typing the same command twice doesn't re-fire.

---

## Webinar-relative scheduled messages

Drop a `webinar_messages.yaml` at the repo root. Each entry fires once at its elapsed-time offset from the webinar's actual start:

```yaml
- at: "0:05:00"
  text: "Welcome everyone! Drop your questions in chat anytime."
- at: "2:50:00"
  text: "We're wrapping in ~10 minutes. Last call for questions."
  catch_up: false   # don't fire late if the bot was offline
- at: "1:30:00"
  action: launch_poll
  poll: "Mid-session check-in"
```

Anchor (T=0) resolution priority: `WEBINAR_START_TIME` env override → bridge RTMS `meeting.rtms_started` event → Zoom REST API meeting metadata → bot startup time (fallback).

Persistent: `webinar_messages_state.json` records which messages already fired per `meeting_id`, so a mid-session restart doesn't re-fire.

---

## CSAT polls (auto-launch + auto-fetch)

1. **Pre-create the poll in Zoom Web Portal** — edit the webinar → Polls/Quizzes → add a single-choice poll with options like `1`, `2`, …, `10`. Name it something memorable (e.g., `CSAT`).
2. **Configure on the meeting card** — click "⚙ Configure auto-poll" on the live card in the directory. Enter the poll name, the offset in minutes after bot join, and how long to keep the poll open.
3. **Bridge auto-fires**: at the configured offset, the bridge clicks Launch on the matching poll. After the duration, it ends the poll and shares results.
4. **Manager auto-fetches**: within ~60s of meeting end, the manager calls Zoom's `GET /v2/past_webinars/<id>/polls`, finds the matching poll by name, computes the average, and writes `csat_results.json`.
5. **Card displays** the average score + response count + distribution histogram.

Requires `webinar:read:past_webinar_polls:admin` (or `webinar:read:webinar:admin`) on the S2S OAuth app.

---

## How the answer pipeline works

When an attendee posts a chat message:

1. **Self-echo filter** — drops if sender is `Me`, equals the full bot display name, or is a truncated form ending in `...` whose prefix matches the bot's name. Prevents the bot replying to its own outgoing messages.
2. **Slash command check** — if it starts with `/` and the sender matches `HOST_DISPLAY_NAME`, route to slash handler.
3. **Quiet check** — if `/pause` is active, skip with `status=skipped_quiet`.
4. **Question detection** — fast heuristic: catches `?`, leading question words (how/what/why/when/can/etc.), or `tell me`, `give me`, `describe`. Non-questions skipped with `status=skipped_not_question`.
5. **Per-user rate limit** — default 2 replies/min/user. Skipped with `status=skipped_rate`.
6. **Human-feel delay** — random 3-4 second sleep before LLM call so the bot doesn't feel instantaneous.
7. **Pre-flight delivery check** — bridge probes whether chat panel + recipient picker are reachable RIGHT NOW. If not, skip the LLM call (avoids burning tokens on undeliverable replies). Status: `skipped_preflight`.
8. **Answer cache lookup** — same normalized question already answered this session? Reuse the prior reply (no LLM call). Status: `answered_cached`.
9. **Pull RAG context** — semantic search over `./knowledge/` (FAISS index built by `scripts/ingest_knowledge.py`).
10. **Pull live transcript** — bridge returns the full meeting transcript with `[H:MM:SS]` elapsed-time prefixes per line.
11. **Build the persona prompt** — see `src/brain.py`. Source priority: meeting transcript (PRIMARY, recency-aware) → knowledge base → general LLM knowledge.
12. **Call Anthropic Haiku 4.5 via OpenRouter** — fallback chain to free models if the paid tier 429s. If brain returns `SKIP_REPLY`, drop silently (`status=skipped_brain`).
13. **Strip reasoning leaks** — drops `<think>...</think>` blocks and "Let me think…" preludes. Strip em/en dashes (LLM stylistic tic).
14. **Send reply** to the asking attendee via the bridge. Status: `answered`. Reply cached so repeat questions don't re-cost.

Force-answer override (from the dashboard) bypasses steps 1, 3, 4, 5, 6, 8 entirely AND injects a prompt addition that forbids the LLM from emitting `SKIP_REPLY`. Forced replies are not cached.

---

## Where data lives

```
bridge/data/meetings/<meeting_id>/
├── state.json         current bot/meeting/participant/peak snapshot
├── events.jsonl       append-only event log (chat_message, chat_status, joins, leaves)
├── csat_config.json   (optional) CSAT auto-poll configuration
├── csat_state.json    (optional) CSAT scheduler stages (launched/ended/shared timestamps)
└── csat_results.json  (optional) post-meeting poll average + distribution

bridge/data/logs/
├── bridge-<port>.log    stdout/stderr of a spawned bridge process
└── python-<port>.log    stdout/stderr of a spawned Python orchestrator
```

To back up: rsync `bridge/data/`. To wipe a meeting: `rm -rf bridge/data/meetings/<id>/`.

`bridge/data/` is gitignored.

---

## Project layout

```
.
├── README.md              ← this file
├── CLAUDE.md              ← context doc for Claude Code
├── ROADMAP.md             ← what's planned but not built
├── .env.example
├── requirements.txt
│
├── bridge/                Node-side (Zoom-facing)
│   ├── manager/
│   │   └── index.js       always-on directory + spawn + webhook receiver
│   ├── node-bridge/
│   │   ├── index.js       per-meeting bridge: Playwright + chat + transcript + dashboard
│   │   ├── rtms.js        RTMS WebSocket client + webhook signature verify
│   │   ├── package.json
│   │   ├── test_webhook.js
│   │   └── test_recency.js
│   ├── data/              runtime state (gitignored)
│   └── src/               legacy C++ — unused
│
├── src/                   Python orchestrator
│   ├── main.py            entry point + signal handling
│   ├── config.py          pydantic settings (single source for env)
│   ├── zoom_client.py     BridgeClient (HTTP/SSE) + DryRunClient + ChatMessage
│   ├── brain.py           persona prompt + LLM + RAG + reasoning-leak strip
│   ├── handlers.py        chat router, slash commands, scheduler, status reporting
│   └── zoom_api.py        Zoom REST API client (S2S OAuth for panelist registration)
│
├── scripts/
│   └── ingest_knowledge.py  builds FAISS index from ./knowledge/
│
├── knowledge/             your content (.md, .txt) — drop files here
├── test_pause.py          unit tests
├── test_webinar_messages.py
├── test_actions.py
└── vector_store/          gitignored, built by ingest_knowledge.py
```

---

## What's built vs what's coming

### Built and working

**Per-meeting bot:**
- Headless Chromium join via auto-fetched panelist `tk=` token (no manual URL paste)
- Real-time chat scrape with content-keyed dedup (immune to Zoom panel virtualization)
- Self-echo prevention with bot-name-prefix-collision fix
- Loose question detection (catches questions without `?`)
- RTMS full-meeting transcript stream
- Recency-aware answer grounding
- Identity lock + reasoning-leak stripper + em-dash post-processor
- Per-user rate limit + answer cache + human-feel delay
- Pre-flight delivery check (skips LLM if bridge can't deliver)
- Modal auto-dismissal (simulive notices, recording disclosures, AI Companion banners)
- Host slash commands (`/pause`, `/start`, `/status`, `/schedule`, `/list`, `/cancel`, `/dm`, `/help`)
- Polls + host control actions (launch/end/share polls, disable reactions, lower hands, mute all)
- Slash command idempotency (5-min dedup window)
- Slash confirmations route to "Hosts and Panelists" channel
- Webinar-relative scheduled messages (YAML, anchored to host Start time, persistent across restarts)
- FAISS-based RAG over `./knowledge/`
- Channel-mode recipient picker with fail-loud fallback (no silent misroutes)
- Parallel chat dispatch (5 simultaneous Qs complete in ~5-8s, not pipelined)

**Multi-meeting platform:**
- Always-on manager service at `:8000`
- Multi-meeting directory UI with live participant counts + chat stats + CSAT
- "+ Add meeting" form — paste a Zoom URL, manager spawns the bridge + Python child
- Bridge ports auto-assigned (8765..8800)
- Auto-register bot as panelist via Zoom S2S OAuth (no manual `tk=` paste)
- Disk persistence per meeting (`events.jsonl` + `state.json`)
- Same-meeting rejoin keeps event log continuity
- Ended-meeting cards stay in directory with chat statistics
- Read-only `/meeting/<id>` log replay
- Webhook-based participant counter (real concurrent peak, independent of bot presence)
- CORS-enabled `/info` endpoints so cross-port directory polling works in the browser

**Observability:**
- Live debug dashboard per bridge with status tags + reasons + Force-answer button
- Clickable answered/forced/skipped filter tiles
- Per-card delete (UI-only, doesn't affect bot state)
- History replay on dashboard load (catches up to current state, then attaches SSE)
- Dashboard URL printed in bridge log on every join
- Cache-no-store on dashboard HTML so iterating on the UI doesn't require browser cache clears

**Post-meeting:**
- Auto CSAT poll: pre-create in Zoom Portal → configure on card → auto-launch + auto-end + auto-share → auto-fetch results
- Ended-meeting stats: total messages, answered/skipped/forced/pending counts, duration, repeat-question detection, average message length, negative-marker counter
- Per-meeting peak time offset (e.g., "peak @ +25m")

### Not yet built

See ROADMAP.md for the full list. Notable still-pending:

- Q&A panel support (separate from chat panel)
- Profanity / abuse filter on outgoing replies
- Anthropic prompt caching (~90% cost cut on repeat calls in same meeting)
- Persistent RTMS audio transcript (chat events are persisted; RTMS transcript buffer is still in-memory)
- Pre-show camera/mic broadcast before host joins
- Master-account meeting discovery CLI
- Workshop templates per meeting type
- Auto-spawn on `webinar.started` webhook (eliminates the form for known webinars)
- Cloud deployment scripts (Hetzner/DO VPS + Caddy + named cloudflared tunnel)
- Per-attendee conversation memory
- Multi-page bridge (single Chromium, N tabs — lower RAM)

---

## Cost notes

Per webinar with paid Anthropic Haiku 4.5 (default model):

| Webinar length | Avg LLM cost per reply | Realistic per-session cost |
|---|---|---|
| 1 hour | ~$0.005 | <$0.50 (50 questions) |
| 3 hours | ~$0.03 | ~$1.50 (50 questions) |
| 9 hours | ~$0.10 | ~$5-15 (heavy Q&A) |

The answer cache helps significantly — repeat questions (same normalized text) reuse the prior reply with zero additional LLM cost. Typical webinar has 5-10 popular "is this recorded?" / "where are the slides?" type questions that get asked 5-20 times each — those cost only the first call.

Cost scales linearly with meeting length because the full transcript is sent on every LLM call. Anthropic prompt caching (future feature, see ROADMAP) makes repeat calls in the same meeting ~90% cheaper.

If costs become a concern, the orchestrator's free-model fallback chain (`meta-llama/llama-3.3-70b-instruct:free`, `google/gemma-4-31b-it:free`, etc.) takes over when the paid tier returns 429. Slower and noisier but free.

---

## Tests

Rerunnable test scripts, no live meeting needed:

```bash
.venv/bin/python test_pause.py              # host check + pause/resume (7 cases)
.venv/bin/python test_webinar_messages.py   # webinar-relative scheduling (17 cases)
.venv/bin/python test_actions.py            # poll/host-action dispatch + slash (31 cases)
node bridge/node-bridge/test_webhook.js     # webhook signature verify + url_validation
node bridge/node-bridge/test_recency.js     # transcript ordering + age eviction
```

---

## Compliance + identity disclosure

The bot's display name **must** contain "AI" or "Assistant". Default: `Om Asnani AI`. Don't remove the suffix.

The bot fires a one-time disclosure DM (`BOT_DISCLOSURE_LINE`) the first time each attendee joins. Don't disable. Two reasons:
1. **Trust** — attendees who know they're talking to AI ask better questions and don't lose trust later.
2. **Compliance** — Zoom's policies and several jurisdictions (EU AI Act, California SB-1001) require disclosure when AI participates in real-time interactions in commercial contexts.

When asked "are you a bot?" / "are you an AI?", the bot responds with `SKIP_REPLY` (does not reply at all) per the persona prompt — preserving identity ambiguity in the moment without lying. The one-time disclosure DM covers the legal-disclosure requirement.
