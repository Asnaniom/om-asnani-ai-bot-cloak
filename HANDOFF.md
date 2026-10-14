# Session handoff — May 16, 2026

Snapshot of where this branch + the running processes are, written so the next agent (Codex, fresh Claude, anyone) can pick up without re-discovering everything.

This file is updated each transfer. **If you've finished the open items below, prune them out instead of stacking new content on top.** Long-running pending items belong in `ROADMAP.md` (especially the new Tier 4), not here.

---

## Where the code is

Branch: `claude/stoic-lederberg-09311d` (also the worktree directory name).
Remote: `git@github.com:Asnaniom/om-asnani-ai-bot.git`.

**Pushed to GitHub today (3 commits):**
| hash | scope |
|---|---|
| `623738c` | readme: rewrite for multi-meeting platform architecture |
| `be84720` | manager: upcoming meetings tab + throttled Zoom REST fetcher + per-webinar capacity/registrants |
| `e4e581e` | manager: webinar registration URL support (`/webinar/register/WN_…`) |

**Uncommitted in working tree (do not commit without explicit "commit" instruction):**
- `bridge/node-bridge/index.js` — persistent dashboard delete button (+`/delete-event` endpoint, `deleted_seqs.json`); public chat fallback when DM dropdown lookup fails (`@<firstName>` prefix).
- `bridge/manager/index.js` — Slack notifications module (joined / ended-with-stats / 15-min showup). Dormant until `SLACK_WEBHOOK_URL` is set.
- `.env.example` — adds `SLACK_WEBHOOK_URL` + `SLACK_SHOWUP_INTERVAL_MS`.

The natural commit split for these is 3 more commits — see ROADMAP.md Tier 4.6 / 4.7 / 4.2.

---

## Running processes (laptop, not cloud)

| process | port | how to check |
|---|---|---|
| manager | 8000 | `curl http://127.0.0.1:8000/api/meetings` |
| bridge (per meeting) | 8765–8800 | spawned by manager on demand |

Manager log: `bridge/data/logs/manager.log`. Per-bridge logs: `bridge/data/logs/bridge-<port>.log` + `python-<port>.log`.

State on disk: `bridge/data/meetings/<meeting_id>/state.json` + `events.jsonl` + (new) `deleted_seqs.json`.

No bridges are running at handoff time — the C53 session ended and was cleanly stopped via `/api/stop`. State for that run is preserved at `bridge/data/meetings/86439789751/`.

---

## Open items the next agent should look at

In priority order. Each has a corresponding ROADMAP.md Tier 4 entry with more detail.

1. **LLM SKIP_REPLY over-application (4.1).** Real questions getting silently dropped because `src/brain.py:54` over-applies the deliverable-uncertainty rule. One-line prompt tweak. The C53 session log shows 7+ examples in 6 minutes.
2. **Slack webhook URL (4.2).** User intends to enable Slack notifications but hadn't generated the webhook URL at handoff time. Once they paste a URL into `.env`, manager restart activates it.
3. **Manager-restart-without-killing-children (4.3).** Came up while trying to activate Slack mid-live-meeting. Currently SIGTERM kills all child bridges.
4. **Cloud deployment scripts (4.4).** Laptop sleep killed the bot earlier in the week — user explicitly wants this off-laptop.

Not urgent but tracked: Tier 4.5 (RTMS transcript), Tier 5.1 (own STT), Tier 5.2 (per-attendee memory).

---

## Conventions to respect (extracted from CLAUDE.md + the user's standing rules)

- **Never commit / push without explicit permission.** "ok" / "yes" / "sounds good" do NOT count. Only literal "commit" / "push" or naming the op.
- **Commit subject prefix convention.** Every subject starts with a feature tag like `manager:` or `bridge:` or `readme:`. Grep-able history.
- **Build minimum scope, nothing more.** Don't auto-add tests, doc updates, ROADMAP edits, or inferred features unless explicitly asked. (This file is an exception — it was requested.)
- **Co-author trailer on commits:** `Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>` (or whatever your equivalent is for Codex).
- **No `git add -A` / `git add .`.** Stage files by name to avoid sweeping in secrets or build junk.
- **Never use `--no-verify` / `--no-gpg-sign`** unless explicitly asked.
- **Computer-use:** ask per-action even with session-level grant.

---

## Session log — what was actually done today

Compact, in chronological-ish order:

1. **Persistent dashboard delete button.** Per-card `×` on the bridge dashboard now POSTs `/delete-event` and persists to `deleted_seqs.json`. Survives reloads. Uncommitted.
2. **Smoke-tested against the live C53 meeting** (1400 attendees). Verified delete + history filter + on-disk persistence end-to-end.
3. **Diagnosed "bot not answering" report.** Root causes: (a) LLM over-skipping legitimate questions per a too-broad deliverable rule (Issue 1, unfixed), (b) bridge returning 400 when DM-target wasn't in dropdown AND panelist-channel fallback also failed (Issue 2, fixed).
4. **Issue 2 fix: public chat fallback with `@<firstName>` prefix.** When both DM and panelist targets unreachable, sends publicly addressed to the questioner instead of silently dropping. Restart-tested in the live meeting; no send failures since. Uncommitted.
5. **Slack notifications module** added to manager. Three triggers, all gated on `SLACK_WEBHOOK_URL`. Disk-persisted notified-set. Smoke-tested both disabled-mode and enabled-with-bad-URL (graceful 404 handling, no state mutation on failure). Uncommitted.
6. **Cleanup after C53 ended.** `/api/stop`, state flipped to ended. Final stats: ~7h, peak 1400, 4018 events.
7. **Webinar registration URL support** in manager. `parseZoomUrl` async + new `resolveRegistrationUrl` that scrapes the registration page for `"number":<digits>`. Verified against the real URL `https://us06web.zoom.us/webinar/register/WN_tkDwMV4BTBu-xgf_3Z-QrA` → resolved to `83630332869`. Committed (`e4e581e`).
8. **Committed + pushed** the README + manager-upcoming + registration-URL trio (commits 1–3 in the table above).
9. **This file + ROADMAP.md Tier 4** written + about to commit.

---

## What to ignore from this file when it's stale

The "Running processes" section is wall-clock state — re-check with `ps` and `curl /api/meetings` instead of trusting what's written here.
