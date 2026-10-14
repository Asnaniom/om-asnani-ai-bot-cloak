# Disposable transcript answer smoke test — 2026-09-19

Ran `PYTHONPATH=. .venv/bin/python /tmp/webinar_profile_answer_smoke.py` against the production `ChatHandler.on_message` and `WebinarProfile.search` code. The script created a temporary transcript file and profile, then removed both through `TemporaryDirectory` cleanup. No webinar was joined and no real Zoom or model request was made.

**Fact in temporary transcript:** “The violet-kite-a4bdd391 workshop marker is stored in cabinet 47 behind the stage.”

**Question in both cases:** “Where is the violet-kite-a4bdd391 workshop marker stored?”

| Profile state | Model `reply` calls | Context passed to model | Outgoing chat captured by local delivery fake |
| --- | ---: | --- | --- |
| Transcript only | 1 | `Host: The violet-kite-a4bdd391 workshop marker is stored in cabinet 47 behind the stage.` | To `QA Participant`: `MODEL_SENTINEL: The model fallback would produce this reply.` |
| Same transcript plus exact reviewed FAQ | 0 | None | To `QA Participant`: `The violet-kite-a4bdd391 workshop marker is stored in cabinet 47 behind the stage.` |

The transcript-only answer **does not bypass the LLM**. It supplies relevant context to the model fallback. An exact reviewed FAQ bypasses the model and sends its reviewed answer directly. The handler reported `LLM fallback` for the first case and `webinar profile: direct answer, no LLM` for the second.

The model boundary was a deterministic counting fake that returned the `MODEL_SENTINEL` text; `send_chat` and `post_status` were local capture fakes. The remaining answer path was the production handler and profile search code. `force_answer=True` skipped question heuristics, rate limits, timing, and cache so both cases exercised the answer branch deterministically. This verifies call routing and outgoing payload, not a real model's answer quality or actual Zoom delivery.

The same two cases were repeated through the **normal public-question path** (`force_answer=False`), allowing the real 3–4 second pause and question/rate filters. Each case passed its delivery preflight once and reported `answered`. Transcript-only still called the model once with the fact in context and sent the sentinel; reviewed FAQ still called the model zero times and sent the fact to `QA Participant`. The temporary files for this second run were also removed automatically.

The temporary transcript, profile, and test directory were cleaned automatically. The temporary script was removed after the run.
