# Om Asnani AI Bot — CloakBrowser branch

Independent local testing version on branch `cloak-browser`. This uses CloakBrowser, not AWS hosting. The original Git history and current local Python behavior are retained. No Git remote is configured.

## Daily use on this Mac

1. Open `Start-Cloak-Dashboard.command` in Terminal (or run `npm start` in this directory).
2. Visit http://127.0.0.1:8011.
3. Choose **Joining browser** at the top: **CloakBrowser** or **Chrome / Playwright**. The choice is saved for future bots and survives dashboard restarts. Running bots retain their browser; Stop and re-add to switch them. Chrome / Playwright uses installed Google Chrome with separate persistent bot profiles and the same bot pipeline; it does not restore the original launcher’s old user-agent overrides. This option does not imply the previous Zoom admission block is resolved.
4. In Upcoming, refresh from Zoom and click **Add bot**, or paste a webinar URL in the existing add-meeting form.
5. The manager launches a dedicated CloakBrowser bridge and the original Python orchestrator. Confirm **joined** in the meeting dashboard; spawning alone is not admission.
6. Use the existing chat controls, force-answer, slash commands, scheduling and poll controls. Their existing prerequisites still apply.
7. Stop the bot from its card. Keep the Terminal open while using the dashboard; Ctrl+C shuts down its workers and browsers.

No webinar is automatically joined on dashboard startup. This branch restores the normal environment-driven behavior; it does not force answers, greetings, Slack settings or scheduled messages off like the admission harness did.

## Configuration

`.env` is a private local copy of the original installation's configuration. It is ignored by Git. Edit this copy to configure this branch independently.

- `OPENROUTER_API_KEY`: required for LLM answers, including force-answer. The dashboard reports when it is absent. A configured key still needs working provider access/credits. Run `npm run check:llm` after updating provider access; the result appears on the dashboard. This sends one test question to the provider, never to Zoom.
- Existing `ZOOM_S2S_CLIENT_ID`, `ZOOM_S2S_CLIENT_SECRET`, `ZOOM_ACCOUNT_ID`, `BOT_EMAIL`: original automatic panelist registration path.
- `HOST_DISPLAY_NAME`: original slash-command authorisation.
- `ANSWER_QUESTIONS` / `GREET_NEW_ATTENDEES`: existing behavior settings (both default true).
- `webinar_messages.yaml`: original scheduled-message format; copy/edit the supplied example if needed. State is separate for each webinar.
- Knowledge ingestion: `.venv/bin/python scripts/ingest_knowledge.py`, using the existing knowledge folder and vector store logic.

This branch defaults to dashboard port 8011, bridge ports 8900–8920, visible CloakBrowser windows, its own browser cache, its own per-webinar profiles and its own `bridge/data`. Do not run two managers against the same directory. Separate webinar profiles support independent workers; six live admissions remain an acceptance test.

### Webinar Profiles

Open the **Webinar Profile** tab to create a reusable profile for a workshop type. Add reviewed FAQ answers, optional reference text, and actions with times measured from the actual webinar start. TXT, Markdown, VTT, SRT, and text-based PDF uploads are supported. An exact FAQ question returns its reviewed answer without an LLM call; a short explicit definition in the knowledge may also be returned directly. Other retrieved passages provide context to the configured LLM fallback. Profiles are copied into each bot run so later edits do not change an active bot.

On **Upcoming**, select a profile before **Add to bot**, or explicitly select **New webinar / no profile** for a first session. New webinars answer via the configured LLM while Zoom transcript import waits for the actual first occurrence, its cloud recording, and a completed Zoom audio transcript. The importer requires the live occurrence UUID and matching recording; it will never use a later repeat. If automatic import cannot run, the import status shows the error and you can upload a transcript manually. Automatic import requires Zoom cloud recording transcript access, including the appropriate `cloud_recording:read:list_recording_files` scope. This Zoom permission and a successful live import have not yet been verified on this account.

## Install on another Mac

Use Node 22+ and Python 3.13. Run `npm run setup`, configure `.env`, then `npm start`. Setup installs the exact Node lockfile and Python dependency snapshot, and downloads the browser using CloakBrowser's installer. The installed dependencies and browser on this Mac are independent copies, not links to the old project.

The wrapper is pinned to CloakBrowser 0.5.10; browser auto-updates are disabled. The verified macOS ARM browser is 145.0.7632.109.2. Other platforms may use different bundled versions and have not been tested here. Existing Docker/native-SDK files are retained from the original repository, but the supported startup path for this branch is the local Mac command above.

## What has been verified

See [VALIDATION.md](docs/VALIDATION.md) for evidence and remaining live checks. One earlier admission using this launcher approach reached Zoom and processed incoming public chat. That is not a guarantee that future joins will be admitted.

The original Python behavior is unchanged. The retained implementation and documentation should not be interpreted as a claim that every advertised feature was retested live. The copied source has no Slack implementation; no Slack functionality was removed during this branch migration. Reconcile the Slack-enabled deployment/source separately before claiming reporting parity.

## Development

- `npm test`: admission classification, profile exclusivity/reuse, configuration preservation and dashboard routing tests. Dashboard integration uses stub workers; it never joins Zoom.
- `.venv/bin/python test_pause.py`
- `.venv/bin/python test_actions.py`
- `.venv/bin/python test_webinar_messages.py`

Never commit `.env`, profiles, browser binaries, vector stores or runtime meeting data. The original repository had vendored node_modules; this branch removes them from tracking and uses the root lockfile.

[AI SDK decision](docs/AI-SDK-DECISION.md) · [Original product README](docs/ORIGINAL_README.md)

## Free models only

The default is `ANTHROPIC_MODEL=openrouter/free`. Paid fallback models have been removed. Paid model IDs and other OpenRouter routers are rejected before a request is made. Specific `:free` model variants may fall back only to `openrouter/free`. If free providers are unavailable, the bot does not switch to a paid model. Restart the dashboard and rejoin any running bots after changing credentials.

Free-model requests prefer low-latency providers (`provider.sort=latency`) and cap prompt/completion prices at zero. This is a routing preference, not a response-time guarantee or a benchmark of every free model.

Normal chat replies retain the original 3–4 second delay; force-answer skips it. The observed 1.73-second result measures one LLM call, not the total Zoom response time.
