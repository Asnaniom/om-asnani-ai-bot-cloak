# Om Asnani AI Webinar Bot

A private operations dashboard and AI co-host for running Zoom webinars with reusable knowledge, reviewed answers, timed actions, attendance reporting, and isolated browser workers.

The project combines a Node.js dashboard, a browser bridge, and a Python conversation engine. An operator chooses a webinar and a profile, starts a bot, watches its status, and reviews the result from one local dashboard. Opening the dashboard never joins a meeting by itself.

> **Current status:** the local macOS dashboard, offline test suite, browser preflight, profile workflows, reports, and availability views have been exercised. A past browser run reached Zoom and processed public chat, but admission can vary. Linux VM startup, live Zoom admission on Linux, and six simultaneous admitted webinars still require acceptance testing. This is an operations tool, not a guarantee of admission, delivery, answer quality, or response time.

## Who this is for

- **Webinar operators** who need to start, monitor, and stop several isolated bots.
- **Hosts and producers** who want repeatable messages, polls, and moderation actions tied to webinar time.
- **Content owners** who want reviewed FAQs and workshop material reused across repeat sessions.
- **Operations teams** who need attendance history, downloadable reports, and account availability without exposing the dashboard publicly.

## The operator journey

1. Start the dashboard and confirm the browser launch check passes.
2. Refresh **Upcoming** and choose a webinar profile for the event.
3. Click **Add to bot**. A dedicated browser bridge and Python worker are created for that meeting.
4. Confirm that Zoom admitted the bot. A started process is not the same as admission.
5. Monitor the session in **Live**, including join state and delivery status.
6. Stop the worker when finished and review the occurrence in **Past**.
7. Review generated answers before allowing them to become reusable answers for a later bot run.

Each running webinar gets its own ports, browser profile, state files, and snapshot of the chosen webinar profile. Editing a saved profile does not silently change a bot that is already running.

## Dashboard guide

The dashboard is served on `http://127.0.0.1:8011` by default.

### Upcoming

Shows meetings and webinars returned by the configured Zoom account. The operator can refresh the catalog, choose a saved profile, optionally provide an actual recording-playback start time, and add the bot.

For a new workshop, choose **New webinar / no profile**. For a repeat workshop, choose the relevant saved profile. The dashboard reports starting, admitted, failed, and stopped states separately so a launch is never presented as a successful Zoom join.

### Live

Shows active bot workers and their meeting state. Each card opens the detailed bot dashboard with chat controls, scheduled-message and poll controls, force-answer behavior, and stop controls. Features that change the webinar require the permissions Zoom grants to that participant; polls and moderation actions generally require co-host privileges.

### Past

Combines local bot history with Zoom occurrence data. Recurring sessions remain separate by occurrence UUID. Available views and downloads include attendance summaries, attendee CSVs, webinar registrant CSVs where Zoom supports them, and coverage warnings when the source data is incomplete.

### Free Slots

Lists free ranges across eligible licensed Zoom accounts for the next seven days in Asia/Kolkata time. The defaults are:

- **Webinar** accounts with a confirmed positive webinar capacity.
- **Full day**, from `00:00` to `24:00` IST.
- A minimum free interval of **one hour**.

The Meeting filter includes confirmed licensed meeting accounts. Basic and unknown-license accounts are excluded rather than treated as available. Rows show date, time, account email, account type, and the relevant capacity.

**Schedule now** opens Zoom's normal meeting or webinar scheduling page. Zoom does not provide a verified deep link that switches to the row's host or pre-fills the slot. The operator must use Zoom's **Schedule For** control when available, or sign in as the intended account. The dashboard does not create the meeting through the API.

### Webinar Profile

Profiles package the content and automation for a workshop type:

- Reviewed FAQ question-and-answer pairs.
- Reference text and uploaded TXT, Markdown, VTT, SRT, or text-based PDF content.
- Timed chat messages, polls, reaction controls, lower-hands, and mute-all actions.
- Generated-answer review state and aliases.

An exact reviewed FAQ can be returned without an LLM call. Retrieved transcript or reference passages provide context for other answers; they are not automatically promoted to authoritative answers. Generated answers remain pending until a person approves them, and approval applies to the next bot run. Source changes can make earlier generated answers stale and require review again.

Timed actions can count from the verified webinar start or from an operator-supplied recording-playback start. Actions with unknown timing or missing privileges are held or fail visibly rather than being presented as complete.

## How an answer is produced

1. Ignore non-questions, duplicates, and rate-limited requests.
2. Look for an exact reviewed FAQ or approved learned-answer alias.
3. Retrieve relevant profile or knowledge passages.
4. Ask the configured free-model route when generation is still needed.
5. Apply the normal human-feel delay, except for an operator's force-answer action.
6. Send through the meeting's isolated bridge and record the outcome.

The default route is `openrouter/free`. Paid model IDs and paid fallback routing are rejected. Free-provider availability and latency change over time; there is no response-time guarantee. `npm run check:llm` makes one provider test request and does not send anything to Zoom.

## Architecture

```text
Operator browser
    |
    v
Node manager dashboard (127.0.0.1:8011)
    |-- Zoom REST catalog, availability, and reports
    |-- saved webinar profiles and review workflow
    |-- one isolated worker pair per webinar
            |-- Node browser bridge + headed CloakBrowser/Chrome
            `-- Python orchestrator, retrieval, timing, and actions
```

- `bridge/manager/` owns the dashboard, worker lifecycle, profiles, availability, and reports.
- `bridge/node-bridge/` owns browser interaction and optional Zoom RTMS ingestion.
- `src/` contains the Python conversation engine, handlers, profiles, timing, and Zoom client.
- `bridge/data/`, `profiles/`, `vector_store/`, `.local/`, and `.env` are private runtime data and are ignored by Git.
- `scripts/` contains setup, browser preflight, service, packaging, and diagnostic tools.

On Linux, Cloak remains a headed browser. The systemd path uses Xvfb to provide a display; headless mode is not the deployment assumption.

## Local quick start

### Requirements

- macOS for the currently exercised desktop path.
- Node.js 22 or newer.
- Python 3.13.
- A Zoom account and suitable Zoom app credentials for the features being used.
- An OpenRouter key only when generated answers are required.

### Install and run

```sh
git clone <private-repository-url>
cd om-asnani-ai-bot-cloak
npm run setup
cp .env.example .env
# Edit .env locally. Never commit it.
npm start
```

Then open `http://127.0.0.1:8011`. Startup performs a blank browser preflight without visiting Zoom. If the check fails, the dashboard remains available but Add Bot is blocked for Cloak until the same dashboard process passes the check.

On macOS, an optional login service can start only the dashboard in the logged-in GUI session:

```sh
node scripts/dashboard-launch-agent.cjs install
node scripts/dashboard-launch-agent.cjs status
```

It never joins a webinar automatically. See [Dashboard login service](docs/DASHBOARD-LAUNCH-AGENT.md) for ownership checks, logs, and uninstall instructions.

## Configuration map

Copy `.env.example` to `.env` and fill only the integrations you use.

| Area | Variables | Purpose |
| --- | --- | --- |
| Dashboard | `MANAGER_HOST`, `MANAGER_PORT`, `BRIDGE_PORT_RANGE_START`, `BRIDGE_PORT_RANGE_END` | Local binding and isolated worker ports |
| Browser | `BOT_BROWSER_ENGINE`, `BOT_HEADLESS`, `CLOAKBROWSER_AUTO_UPDATE` | Cloak or installed Chrome selection; visible Cloak is the expected path |
| Zoom REST | `ZOOM_ACCOUNT_ID`, `ZOOM_S2S_CLIENT_ID`, `ZOOM_S2S_CLIENT_SECRET` | Upcoming events, registration, availability, recordings, and reports |
| Optional RTMS | `ZOOM_CLIENT_ID`, `ZOOM_CLIENT_SECRET`, `ZOOM_WEBHOOK_SECRET_TOKEN` | Live transcript events when separately configured and reachable |
| Answers | `OPENROUTER_API_KEY`, `ANTHROPIC_MODEL`, `ANSWER_QUESTIONS` | Free-model generation and answer enablement |
| Retrieval | `KNOWLEDGE_DIR`, `VECTOR_STORE_PATH`, `RAG_BACKEND`, `RAG_TOP_K` | Lexical or FAISS-backed context retrieval |
| Host controls | `HOST_DISPLAY_NAME`, `HOST_EMAIL` | Authorization for slash commands where identity is available |
| Behavior | `BOT_DISPLAY_NAME`, `BOT_DISCLOSURE_LINE`, `GREET_NEW_ATTENDEES` | Bot identity, disclosure, and greeting behavior |
| Scheduling | `WEBINAR_MESSAGES_PATH`, `WEBINAR_START_TIME` | Repeatable messages and timing override |
| Reports | `SLACK_WEBHOOK_URL`, `SLACK_ATTENDANCE_INTERVAL_MINUTES` | Optional private lifecycle and attendance notifications |

Zoom scopes and account capabilities determine which REST features succeed. Keep secrets in `.env`, transfer them only through an approved private channel, and rotate any credential that appears in a log or shared file.

Build standalone knowledge with:

```sh
.venv/bin/python scripts/ingest_knowledge.py
```

Restart the dashboard and rejoin running bots after changing environment configuration or profile snapshots that must apply to a new run.

## Linux and cloud VM path

The prepared target is an Ubuntu 24.04 x86_64 VM running the dashboard as a non-root systemd service behind Xvfb. The service binds to `127.0.0.1:8011`; operators access it through an SSH tunnel. Port 8011 should not be exposed to the public internet.

Create the source-only deployment archive on the development machine:

```sh
python3 scripts/linux/package-source.py /tmp/cloak-dashboard-source.tar.gz
tar -tzf /tmp/cloak-dashboard-source.tar.gz | sort
```

The allowlisted archive excludes credentials, knowledge, meeting data, browser profiles, caches, virtual environments, and installed packages. Private configuration and approved knowledge must be transferred separately.

The VM needs Node.js 22+, Python 3.13, `xvfb`, `xauth`, and Cloak's Linux Chromium libraries. Render the placeholders in `scripts/linux/cloak-dashboard.service`, install it with systemd, and reach it through a tunnel such as:

```sh
ssh -N -L 8011:127.0.0.1:8011 USER@VM
```

Follow the full [Linux VM deployment handoff](docs/LINUX-VM-DEPLOYMENT.md). Cloud deployment is **prepared but not completed**: no VM is currently running from this repository, Linux Cloak startup and Zoom admission are unverified, and VM sizing for six concurrent webinars must be measured under an approved acceptance run.

For a managed alternative, follow the [Render deployment guide](docs/RENDER-DEPLOYMENT.md). It uses one authenticated Docker web service and a persistent disk; the checked-in Standard plan is only a one-webinar pilot pending live capacity measurement.

## Verification

```sh
npm test
.venv/bin/python test_pause.py
.venv/bin/python test_actions.py
.venv/bin/python test_webinar_messages.py
.venv/bin/python -m unittest -q test_webinar_profile test_command_roles test_workshop_qa
```

The Node dashboard integration tests use stub workers and do not join Zoom. Python behavior tests use mocks. See [validation evidence](docs/VALIDATION.md) for the boundary between automated checks and live observations.

Before accepting a new machine or VM:

- [ ] Dependencies install from the checked-in lock files.
- [ ] `.env` and runtime data remain outside Git and deployment archives.
- [ ] The blank browser preflight passes in the same process that serves the dashboard.
- [ ] `/api/runtime` reports browser join readiness.
- [ ] A designated test webinar admits one bot and exposes the expected participant identity.
- [ ] Public chat receive/send, disclosure, and stop behavior work as expected.
- [ ] Profile FAQ, generated-answer review, and timed-action behavior match the chosen profile.
- [ ] Past-event coverage and CSV downloads are complete or visibly marked partial.
- [ ] Free Slots excludes Basic and unknown-license accounts and uses the correct timezone.
- [ ] CPU, memory, browser stability, and delivery are measured before increasing concurrency.

## Operational boundaries

- The dashboard does not auto-join on startup.
- A process marked starting is not proof of Zoom admission.
- Automatic transcript import depends on the exact live occurrence UUID, cloud recording completion, transcript availability, and appropriate Zoom scopes. That end-to-end account path remains live-unverified.
- Optional RTMS code and configuration exist, but a production public webhook and live transcript flow are not claimed as deployed.
- Polls and host actions depend on Zoom privileges and webinar state.
- Schedule Now does not impersonate or switch to the listed account.
- Six isolated worker slots are supported by the manager's routing tests; six concurrent admitted sessions remain an acceptance target.
- Logs and reports may contain participant or message data. Review them before sharing.

## Further reading

- [Linux VM deployment](docs/LINUX-VM-DEPLOYMENT.md)
- [Render deployment](docs/RENDER-DEPLOYMENT.md)
- [macOS dashboard login service](docs/DASHBOARD-LAUNCH-AGENT.md)
- [validation evidence](docs/VALIDATION.md)
- [AI SDK decision record](docs/AI-SDK-DECISION.md)
- [original product documentation](docs/ORIGINAL_README.md)
