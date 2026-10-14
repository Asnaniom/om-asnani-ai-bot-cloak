"""One provider answer check, no Zoom messages. Writes local dashboard status."""
import asyncio
import json
import os
import sys
from pathlib import Path
from datetime import datetime, timezone
root = Path(__file__).resolve().parent.parent
os.chdir(root)
sys.path.insert(0, str(root))
from src.brain import ClaudeClient
from src.config import settings

async def run():
    result = {"at": datetime.now(timezone.utc).isoformat(), "model": settings.anthropic_model, "ok": False, "sentToZoom": False}
    brain = None
    try:
        if not settings.openrouter_api_key:
            raise ValueError("OPENROUTER_API_KEY is missing")
        brain = ClaudeClient()
        reply = await asyncio.wait_for(brain.reply("Test User", "What is retrieval augmented generation (RAG)?", "", force_answer=True), timeout=45)
        result["ok"] = bool(reply.strip()) and "trouble connecting" not in reply.lower()
        result["message"] = "Provider returned an answer" if result["ok"] else "No usable answer returned"
    except Exception as error:
        code = getattr(error, "status_code", None)
        result["message"] = {
            401: "Provider rejected the API key",
            402: "Provider rejected generation: insufficient credits",
            403: "Provider denied access; check account restrictions",
            404: "Configured model or permitted provider unavailable",
            429: "Provider rate limit reached",
        }.get(code, "Provider check failed (" + type(error).__name__ + ")")
    finally:
        if brain: await brain.client.close()
    target = root / ".local/llm-check.json"
    target.parent.mkdir(exist_ok=True)
    target.write_text(json.dumps(result, indent=2))
    print(json.dumps(result, indent=2))
    return 0 if result["ok"] else 1

if __name__ == "__main__":
    raise SystemExit(asyncio.run(run()))
