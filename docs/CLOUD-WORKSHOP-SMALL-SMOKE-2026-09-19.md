# Cloud Workshop answer path: small local smoke (2026-09-19)

This smoke ran the production `ChatHandler.on_message` and `WebinarProfile.search` with a disposable synthetic WEBVTT profile named `Cloud Workshop 101 India — disposable QA fixture`. The actual workshop transcript was unavailable. The temporary profile was deleted after the run. No Zoom message or model request was sent: `send_chat` and model `reply` were counting fakes. Each case took the normal public-question branch (`force_answer=False`) with delivery preflight; its 3–4 second human delay was overridden to zero for a bounded local test. Times below are local handler processing under that override, not network or model latency.

| Case | Question | Source evidence | Outgoing text | Model spy calls | Handler time |
| --- | --- | --- | --- | ---: | ---: |
| Direct definition | `What is cloud storage?` | WEBVTT cue at 00:01:00 | `Cloud storage is a way to save files on remote computers.` | 0 | 1.68 ms |
| Current topic at playback 25:00 | `What is he talking about?` | WEBVTT cues at 00:23:30 and 00:24:20, inside 23:00–25:00 | `Excerpts from the last two minutes: [0:23:30] The speaker explains cloud storage as a shared filing cabinet. [0:24:20] The speaker demonstrates creating a storage bucket.` | 0 | 0.15 ms |
| Related limitation | `When should I avoid cloud storage?` | Same WEBVTT profile; no direct answer | `MODEL_SENTINEL: fallback answer` | 1 | 0.19 ms |

The current-topic answer excluded cues at 22:58 and 25:01. The model sentinel proves routing to fallback, not answer quality. The production chat status for each case was `answered`. Run command: `PYTHONPATH=. .venv/bin/python /tmp/cloud_workshop_small_smoke.py` (the disposable script and transcript were removed after capturing this evidence).
