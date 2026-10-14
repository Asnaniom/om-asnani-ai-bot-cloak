# Tests

Single source of truth for what gets tested before any release / merge.

Two layers: **automated** (unit-style, run with one command, no live meeting needed) and **manual / live** (must be exercised in a real Zoom webinar).

When you add a new feature: add its test cases here, in the right section.
When something breaks in prod: add a regression case here so it never breaks the same way again.

---

## 1. Automated tests

Five rerunnable scripts. Run all of them before pushing anything:

```bash
# Python — host slash command authorization + pause/resume state machine
.venv/bin/python test_pause.py

# Python — webinar-relative scheduling: offsets, anchor, catch-up, persistence
.venv/bin/python test_webinar_messages.py

# Python — poll/host-action dispatch + slash commands
.venv/bin/python test_actions.py

# Node — Zoom webhook signature verification + url_validation challenge
node bridge/node-bridge/test_webhook.js

# Node — RTMS transcript ordering, age-based eviction, dedup
node bridge/node-bridge/test_recency.js
```

### 1.1 `test_pause.py` (7 cases)

| # | Scenario | Expected |
|---|---|---|
| 1 | Host types `/pause` | `_quiet=True`, bot DMs host: "⏸ bot paused…" |
| 2 | Attendee question while paused | Silently dropped, no LLM call, no reply |
| 3 | Host types `/status` while paused | Bot DMs "bot is PAUSED (not answering)" |
| 4 | Host types `/start` | `_quiet=False`, bot DMs "▶ bot resumed…" |
| 5 | Non-host types `/pause` | Silently dropped, no state change, no reply |
| 6 | Truncated host name `Outskil...` types `/pause` | Match still detected, bot pauses |
| 7 | `/start` then `/status` chain | Two replies in order, both correct |

### 1.2 `test_webhook.js` (6 cases)

| # | Scenario | Expected |
|---|---|---|
| 1 | `endpoint.url_validation` echoes `plainToken` | Response body has `plainToken` field intact |
| 2 | `endpoint.url_validation` produces correct HMAC | `encryptedToken` = HMAC-SHA256(plainToken, secret) hex |
| 3 | Valid `x-zm-signature` header | `verifyWebhookSignature()` returns true |
| 4 | Tampered `x-zm-signature` | Returns false |
| 5 | Signature signed with wrong secret | Returns false |
| 6 | Missing `x-zm-signature` / `x-zm-request-timestamp` | Returns false (no crash) |

### 1.3 `test_webinar_messages.py` (17 cases)

| # | Scenario | Expected |
|---|---|---|
| 1–7 | `_parse_offset` for `0:05:00`, `2:50:00`, `9:00:00`, `MM:SS`, `5m`, `90s`, `2h` | Returns the right `timedelta` |
| 8 | `_parse_offset` rejects garbage strings | Raises `ValueError` |
| 9 | `_stable_id` deterministic for same `(meeting_id, at, text)` | Same hash |
| 10 | `_stable_id` changes when text changes | Different hash |
| 11 | `_stable_id` changes when meeting_id changes | Different hash |
| 12 | Past message with `catch_up: true` (default) | Fires immediately on runner start |
| 13 | Past message with `catch_up: false` | Skipped silently |
| 14 | Future message | Doesn't fire on startup |
| 15 | State file written after runner runs | File exists at configured path |
| 16 | State has fired_ids for fired + skipped messages | At least 2 entries |
| 17 | Re-instantiating runner after a fire (simulated restart) | Already-fired message does NOT re-fire |

### 1.4 `test_actions.py` (31 cases)

| # | Scenario | Expected |
|---|---|---|
| 1–7 | `ALLOWED_ACTIONS` contains all 7 expected action names | All present |
| 8–14 | `_dispatch_action` routes each action to the right `ZoomClient` method | Correct method called with right args |
| 15 | `_dispatch_action("unknown_action")` | Returns False, no exception |
| 16–22 | YAML with all 7 actions + 1 chat → all 7 actions fire on catch-up | Each action recorded, plus `send_chat` |
| 23 | `/launch-poll <name>` from host | Calls `client.launch_poll(name)` |
| 24 | `/end-poll <name>` | Calls `client.end_poll(name)` |
| 25 | `/share-poll <name>` | Calls `client.share_poll_results(name)` |
| 26 | `/disable-reactions` | Calls `client.disable_reactions()` |
| 27 | `/lower-hands` | Calls `client.lower_all_hands()` |
| 28 | `/mute-all` | Calls `client.mute_all()` |
| 29 | `/list-polls` | Bot DMs host with the poll list |
| 30 | Non-host typing `/launch-poll` | Silently dropped, no API call |

### 1.5 `test_recency.js` (10 cases)

| # | Scenario | Expected |
|---|---|---|
| 1–5 | `formatElapsed()` for 0s / 1s / 60s / 1h / 2h2m3s | Returns `[H:MM:SS]` strings exactly |
| 6 | Older entry past `TRANSCRIPT_MAX_AGE_MS` | Evicted on next append |
| 7 | Recent entry preserved | Still present after eviction sweep |
| 8 | Same speaker + same text within dedup window | Skipped (single entry retained) |
| 9 | Two distinct coverages of same topic, different times | Both retained |
| 10 | Order of distinct coverages | Chronological (oldest first, newest last) |

---

## 2. Manual / live test cases

Run when the bot is in a real (or test) Zoom webinar. Group by feature area.

### 2.1 Bot join + presence

| # | Scenario | Expected | How to verify |
|---|---|---|---|
| J1 | Bridge starts cleanly | T1 logs `[node-bridge] listening on 127.0.0.1:8765` | Watch terminal |
| J2 | Bridge auto-loads `.env` | `/health` returns `rtms_configured: true` if all 3 RTMS env vars set | `curl http://127.0.0.1:8765/health` |
| J3 | Bot joins the webinar via `tk=` token | T1 logs `[bridge] joined and monitoring chat` within ~15s of orchestrator start | Watch T1 |
| J4 | Bot appears in panelist list | Host sees "Om Asnani AI" (or whatever name the panelist registration uses) | Host's Zoom client → Participants |
| J5 | Bot rejoins cleanly after `/leave` | New `joined and monitoring chat` line in T1; old browser closed | T1 log + `/health` |
| J6 | Token expired / kicked → graceful handling | Bridge lands on registration page, logs `[bridge-diag]` dump + screenshot | T1 log |

### 2.2 Chat read pipeline

| # | Scenario | Expected |
|---|---|---|
| C1 | Public attendee message | T1 logs `[bridge] chat from <name>: <text>`, emits SSE event |
| C2 | Same message appears once (not duplicated) | Cross-monitor dedup blocks the second emit |
| C3 | Bot's own outgoing message | Detected as `sender_name = Me` and silently dropped by Python self-echo filter |
| C4 | Sender names with truncation (`Sasmita Mohar... To Hosts and Pan...`) | Parses to just `Sasmita Mohar` (regex strips ` To <recipient>`) |

### 2.3 Question detection

For each below, `<send>` the message in webinar chat and confirm bot's behavior:

| # | Message | Should bot reply? |
|---|---|---|
| Q1 | `What is RAG?` | Yes (has `?` and starts with "what") |
| Q2 | `how memory works in LLMs` | Yes (starts with "how", no `?`) |
| Q3 | `explain multi-agent systems` | Yes (starts with "explain") |
| Q4 | `tell me about agents` | Yes (starts with "tell me") |
| Q5 | `can we get a break` | Yes (starts with "can") |
| Q6 | `great session` | No (no question signal) |
| Q7 | `lol` | No |
| Q8 | `thanks!` | No |
| Q9 | `Om Asnani AI, are you there?` | Yes (contains bot name) |

### 2.4 Reply quality (Tier-A persona contract)

For each reply the bot sends, verify:

| # | Check |
|---|---|
| R1 | Plain text only (no `<think>`, no markdown bullets, no headers, no em dashes) |
| R2 | Addresses attendee by first name |
| R3 | No filler ("great question", "I appreciate your question") |
| R4 | No "let me flag this for Om" deferral when the question is answerable |
| R5 | Identity lock: never says "Claude", "Anthropic", "OpenAI", "an AI assistant made by..." |
| R6 | Roughly 3 lines: answer / supporting thought / example or reference |
| R7 | Reply lands in chat addressed to the asker (not "everyone") |

### 2.5 Transcript priority + recency (Tier-C)

Pre-condition: RTMS is configured AND working (see 2.6 first), or DOM caption scrape is the only source.

| # | Scenario | Expected |
|---|---|---|
| T1 | Host explains topic X. 2 minutes later attendee asks `What is X?` | Bot grounds answer in host's actual phrasing, not LLM's training |
| T2 | Host covers X at minute 5 AND minute 95. Attendee asks at minute 100: `Can you recap X?` | Bot uses minute-95 framing (most recent), not minute-5 |
| T3 | Same multi-coverage as T2. Attendee asks: `What did Om say about X at the start?` | Bot uses minute-5 framing (explicit-earlier exception) |
| T4 | Question has no transcript coverage (e.g., off-topic factual) | Bot falls back to RAG, then general knowledge |
| T5 | `/transcript?seconds=43200` returns full meeting | Lines prefixed with `[H:MM:SS]`, oldest first |
| T6 | Bot joins meeting at hour 2 of 4-hour session | Transcript still includes hour 0–2 (RTMS captured it) |

### 2.6 RTMS pipeline

Pre-condition: Marketplace app configured, cloudflared tunnel up, webhook URL Validated.

| # | Scenario | Expected |
|---|---|---|
| RT1 | Host clicks "Start Webinar" | T1 logs `[rtms-webhook] rtms_started → connecting` within ~30s |
| RT2 | Bridge dials Zoom RTMS signaling URL | T1 logs `[rtms] connecting to signaling wss://rtms-...zoom.us/ws` |
| RT3 | Signaling handshake succeeds | T1 logs `[rtms] signaling open → sending handshake` |
| RT4 | Media WS opens | T1 logs `[rtms] media open → sending handshake` |
| RT5 | After ~30s of speech, transcript populates | `curl /transcript?seconds=60` shows speech, `sources: ["rtms"]` (or `["captions","rtms"]`) |
| RT6 | Host ends meeting | T1 logs `[rtms-webhook] rtms_stopped → closed`, `active_rtms_streams` = 0 |
| RT7 | Bridge restart mid-meeting | RTMS pre-existing stream is gone (known limitation; future feature: persistent transcript) |
| RT8 | Cloudflared tunnel restart | URL changes — webhook stops firing until URL is updated in Marketplace and re-Validated |

**⚠️ Pre-flight checklist before any RT* test:**
1. Bridge running on T1 (`curl localhost:8765/health` ok, `rtms_configured: true`)
2. cloudflared tunnel running on T2 — **same URL** as registered in Marketplace
3. Marketplace shows ✅ next to the Endpoint URL
4. Orchestrator running on T3

If `cloudflared` was killed (laptop slept, terminal closed, Ctrl-C), the URL is stale. Restart cloudflared, copy the new URL, update Marketplace endpoint, click Validate. Skipping this is the most common cause of "RTMS isn't firing."

### 2.7 Webinar-relative scheduled messages

Pre-condition: `webinar_messages.yaml` exists with at least one entry, anchor source available (`WEBINAR_START_TIME` set, OR RTMS active, OR Zoom REST API credentials configured).

| # | Scenario | Expected |
|---|---|---|
| W1 | YAML loaded at startup | Orchestrator log: "webinar message runner: anchor=…, N messages loaded" |
| W2 | Anchor resolves from `WEBINAR_START_TIME` | Log line includes "manual WEBINAR_START_TIME" |
| W3 | Anchor falls through to RTMS event time when env empty + RTMS active | Log line includes "bridge RTMS event" |
| W4 | Anchor falls through to Zoom REST API when env + RTMS unavailable | Log line includes "Zoom API scheduled start" |
| W5 | Anchor falls back to bot startup when all 3 sources fail | WARN log "couldn't resolve webinar anchor" |
| W6 | Future message fires at the right time | Bot posts to chat at anchor + offset (±2s tolerance) |
| W7 | Past message with `catch_up: true` (default) | Fires within ~2s of orchestrator startup |
| W8 | Past message with `catch_up: false` | Never fires; recorded in state as skipped |
| W9 | `to: "everyone"` (default) | Message goes to public chat |
| W10 | Custom `to: "Hosts and Panelists"` | Recipient routed accordingly |
| W11 | Mid-session orchestrator restart | Already-fired messages do NOT re-fire (state file dedups) |
| W12 | Different `MEETING_ID` after switching webinars | Fresh fired-state for new meeting (per-meeting isolation) |
| W13 | YAML missing → no runner | Log: "no webinar_messages.yaml at … skipping runner". Bot continues normally. |
| W14 | YAML malformed → no runner crash | Log: "webinar_messages.yaml parse failed". Bot continues. |

### 2.8 Polls + host control actions (require co-host)

Pre-condition: bot's email is in the webinar's Alternative Hosts (Zoom Web Portal). Polls used in tests must be pre-created in Zoom Web Portal.

| # | Scenario | Expected |
|---|---|---|
| A1 | Bot joins meeting with co-host privileges | Orchestrator log: `✓ bot has co-host privileges` |
| A2 | Bot joins WITHOUT co-host (alt-hosts not set) | Loud `⚠ bot is NOT a co-host` warning, polls silently fail |
| A3 | YAML entry `action: launch_poll` at scheduled time | Poll launches in Zoom; attendees see the popup |
| A4 | YAML entry `action: end_poll` | Active poll ends; attendees can no longer respond |
| A5 | YAML entry `action: share_poll_results` | Results visible to attendees |
| A6 | YAML entry `action: disable_reactions` | Reactions disappear from attendee toolbars |
| A7 | YAML entry `action: enable_reactions` | Reactions reappear |
| A8 | YAML entry `action: lower_all_hands` | All raised hands lowered |
| A9 | YAML entry `action: mute_all` | All attendees muted (with confirmation auto-clicked) |
| A10 | Host types `/launch-poll <name>` | Poll launches; bot DMs ✓ confirmation |
| A11 | Host types `/end-poll <name>` | Poll ends |
| A12 | Host types `/share-poll <name>` | Results shared |
| A13 | Host types `/list-polls` | Bot DMs the list of polls and statuses |
| A14 | Host types `/disable-reactions` / `/enable-reactions` / `/lower-hands` / `/mute-all` | Each action fires; bot DMs ✓ confirmation |
| A15 | Host types `/cohost-status` | Bot DMs current co-host state |
| A16 | Non-host attendee types `/launch-poll <name>` | Silently dropped, no poll launched |
| A17 | Action against missing/typo'd poll name | Bot DMs ✗ failure; bridge dumps `/tmp/zoom-bridge-action-poll-launch-*.png` for selector debugging |
| A18 | DOM selector mismatch (Zoom UI changed) | Action returns 500; bridge logs error + dumps screenshot |

### 2.9 Host control (slash commands — pause/resume)

Pre-condition: `HOST_DISPLAY_NAME` in `.env` matches host's actual Zoom display name.

| # | Scenario | Expected |
|---|---|---|
| H1 | Host types `/pause` in chat | Bot DMs host "⏸ bot paused…", subsequent attendee questions ignored |
| H2 | Host types `/status` after `/pause` | Bot DMs "bot is PAUSED (not answering)" |
| H3 | Host types `/start` | Bot DMs "▶ bot resumed…", subsequent questions answered |
| H4 | Host types `/help` | Bot DMs the full command list |
| H5 | Non-host attendee types `/pause` | Silently dropped, bot stays active |
| H6 | Host types `/schedule 1m hello from the future` | Message arrives in chat ~60s later |
| H7 | Host types `/list` | Bot DMs the queue of pending scheduled messages |
| H8 | Host types `/cancel <id>` | Cancellation confirmed by DM |
| H9 | Host types `/dm Suhas: hi there` | Bot privately DMs Suhas (matches participant by name) |

### 2.10 Reply send pipeline

| # | Scenario | Expected |
|---|---|---|
| S1 | Bot's reply lands in public chat (or DM to asker) | Visible in Zoom chat under "Om Asnani AI" |
| S2 | Reply addresses the asker directly | "Hi Aakash, ..." (or similar) |
| S3 | Reply is NOT echoed back as bot's input | Self-echo filter drops the bot's own message; no infinite loop |
| S4 | Send fails (e.g., Zoom UI changed) | T1 logs `[bridge] send_chat error: <reason>`, Python logs the 500, no crash |

### 2.11 LLM fallback chain

| # | Scenario | Expected |
|---|---|---|
| L1 | Primary model (Haiku 4.5) returns 200 | Reply sent, no warning |
| L2 | Primary returns 429 (rate-limited) | Falls through to next model in `FREE_MODEL_FALLBACKS`, logs `model X unavailable, trying next` |
| L3 | Primary returns 404 (model deprecated) | Same fallback, no crash |
| L4 | All models 429/404 | Bot sends "sorry, I'm having trouble connecting…" graceful fallback |
| L5 | Reasoning model (e.g. nemotron) leaks `<think>` tags | Stripped before send by `_strip_reasoning_leaks()` |
| L6 | Reply starts with "We need to follow instructions:" | Prefix stripped before send |

---

## 3. Pre-flight checklist for live testing

Run through this every time before a real webinar test. Skipping any of these is the most common failure mode:

- [ ] `.env` has `OPENROUTER_API_KEY`, `MEETING_ID`, `MEETING_WEBINAR_TOKEN`, `HOST_DISPLAY_NAME`
- [ ] `.env` has `ZOOM_CLIENT_ID`, `ZOOM_CLIENT_SECRET`, `ZOOM_WEBHOOK_SECRET_TOKEN` (if using RTMS)
- [ ] Run all 3 automated test scripts, all green
- [ ] T1 bridge running, `/health` returns ok with `rtms_configured: true` (if RTMS)
- [ ] T2 cloudflared running, URL **matches** what's saved in Marketplace
- [ ] Marketplace Endpoint URL has ✅ next to it
- [ ] T3 orchestrator running, logs `bot is live as 'Om Asnani AI'`
- [ ] Host's actual Zoom display name matches `HOST_DISPLAY_NAME` in `.env`
- [ ] Live captions enabled in the webinar's Zoom settings (or accept that captions-only fallback won't have transcripts pre-bot-join)
- [ ] Panelist `tk=` token is the latest one (token rotates if host re-adds the bot)

---

## 4. Adding new test cases

Two rules:

1. **Every new feature gets test cases here before merge.** Update sections 2.x with manual cases, and add automated tests under `tests/` (or `bridge/node-bridge/test_*.js` or `test_*.py` at repo root) when feasible.
2. **Every prod bug becomes a regression case.** When something breaks in a real session, add a row to the relevant section here so it can never break the same way again silently. Reference the commit that fixed it in the row's notes.
