# Validation — 14 September 2026

## Local branch checks

- Six Node tests passed: Zoom admission classification; preview/waiting rejection; configuration preservation; exclusive/reusable profile locks; dashboard routing of six separate bridge/Python pairs; duplicate prevention and Stop/re-add behavior.
- Dashboard routing test uses stub worker processes. It does not launch browsers or prove concurrent Zoom admission.
- Existing Python regression scripts passed: pause/start/status (7 scenarios), action/slash-command dispatch (31 checks), scheduled-message timing and restart persistence (17 checks). These use mock clients, not live Zoom.
- Independent Python dependency installation passed `pip check`; Node entry points passed syntax checks.
- Dashboard was opened and inspected locally: original layout and Upcoming cache present; configuration status displayed. No meeting was joined through this preview.
- All copied Python source hashes match the original installation. Original source hashes remain unchanged.
- Local secrets, browser binary/cache, profiles, virtual environment and meeting data are excluded from Git. No remote is configured.

## Prior live evidence, before packaging this branch

The isolated CloakBrowser launcher admitted webinar 83988191401 at 2026-09-14 17:49:01 UTC, without Codex operating its meeting interface. Its bridge detected the in-meeting application, toolbar and Leave button, read attendance and forwarded public chat into the original Python handlers. Replies were paused for that admission test.

This branch carries that launcher approach into the full dashboard with independent dependencies, configuration and profile lifecycle handling. The final packaged branch still needs a fresh live admission test from normal Terminal. Do not equate its passing local tests with complete live feature verification.

## LLM configuration check

The supplied key authenticated successfully. An actual answer request failed: the legacy free model was unavailable; another listed free model was rejected by account guardrail restrictions; the existing paid fallback returned insufficient credits. No reply was sent to Zoom. The user requested postponing further provider tests. The local configuration currently selects `google/gemma-4-31b-it:free`; choose an accessible model or fund the account before retrying `npm run check:llm`.

## Next live acceptance run

Start `Start-Cloak-Dashboard.command` in normal Terminal. Use the dashboard Add bot action on an intended live webinar. Record admission or the exact rejection in `bridge/data/meetings/<id>/admission.json` and bridge/Python logs. Confirm incoming chat, one normal directed reply, one force-answer, slash commands, scheduled message, poll launch/stop with the actual assigned webinar permissions, and clean Stop/rejoin. Then test separate webinars concurrently, up to six.

Live caption/transcript capture, end-of-session reports and Slack delivery were not verified by these tests. The current copied source contains no Slack implementation; locate the relevant deployment/source before claiming that integration is preserved. Scheduled YAML was not present in the source installation; the existing format/runner is retained with separate per-webinar state.

Codex's shell environment cannot reliably launch the browser on this Mac. Browser acceptance tests must be started by the supplied normal-Terminal command; Codex may inspect logs and dashboard results but must not manually operate the Zoom meeting UI to make a test pass.
