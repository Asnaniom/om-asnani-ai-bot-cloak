# Dashboard login service (macOS)

The optional per-user LaunchAgent starts only `start-dashboard.cjs` when this user logs into the macOS desktop. It does not add a bot, rejoin an old webinar, send chat, or change account settings. The existing dashboard Add Bot button remains the only join trigger.

The agent is restricted to the logged-in Aqua session. It uses the current Node executable's absolute path, the project's absolute working directory, and the existing `.env` loaded by `start-dashboard.cjs`; no credential is copied into the plist. Logs go to `bridge/data/logs/dashboard-agent.*.log`. The installer tightens that directory to `0700`, creates the two agent log files as `0600`, and the plist sets umask `077`. A 60-second throttle limits restart attempts. The installer never stops an unrelated listener on port 8011; a verified zero-live dashboard from this exact project is handed over only after service registration succeeds.

To install from **normal Terminal in this project directory**, open `Install-Cloak-Service.command` once, or run:

```
node scripts/dashboard-launch-agent.cjs install
node scripts/dashboard-launch-agent.cjs status
```

The installer writes `~/Library/LaunchAgents/com.omasnani.cloak-dashboard.plist` and registers it in this user's GUI session. It is idempotent. If port 8011 is occupied, the interactive installer stops only a verified manager from this exact project after checking that it owns no active bots; it refuses to stop any other listener. On each dashboard process start, an isolated blank Cloak window is opened and closed without visiting Zoom. Its result is written to `bridge/data/dashboard-agent-preflight.json`; the dashboard then starts even if that browser check fails. Add Bot remains unavailable for Cloak until the check passes in that same process. The installer waits up to 20 seconds for the loaded service, browser preflight, and dashboard HTTP readiness before reporting success. The Mac must be logged into the desktop for the browser to have an Aqua session; this is not a pre-login daemon.

If installation reports `Bootstrap failed: 5` while the plist is already present, the service has **not** started. The checked-in one-time `.command` reruns the reviewed installer in the normal logged-in Terminal. Check `status` afterward; `installed` alone does not mean `loaded`. Do not use the daily dashboard launcher at the same time as the service.

To stop the service and remove login startup, run `node scripts/dashboard-launch-agent.cjs uninstall`. This stops its dashboard and managed workers. Check live bots before doing so. `status` reports whether the plist is installed and loaded, and whether port 8011 is occupied; a port in use alone does not prove this agent owns it.

After first install, inspect `bridge/data/dashboard-agent-preflight.json` before relying on a live webinar. A LaunchAgent is expected to run in the GUI user session, but this Mac's Chromium startup must still be observed; plist validation alone does not prove it fixes the `_RegisterApplication` crash. No live Zoom join is part of installation.

The two service log files can contain errors or limited message excerpts. Review them locally and delete or archive them when no longer needed. Installation rotates a file over 5 MB to one `.previous` copy; a long uninterrupted dashboard run can grow a log further, so check sizes periodically. Do not share logs without reviewing their contents.
