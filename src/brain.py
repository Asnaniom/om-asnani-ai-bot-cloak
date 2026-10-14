"""
The brain: persona, LLM, and RAG.

- PERSONA_PROMPT defines the bot's voice. Edit this carefully — the
  bot's quality is bounded by how well you describe yourself here.
- ClaudeClient wraps the Anthropic API.
- RAGRetriever pulls relevant context from your knowledge base.
"""
from __future__ import annotations

import asyncio
import json
import logging
import pickle
import re
from pathlib import Path
from typing import List, Optional

from .config import settings

log = logging.getLogger(__name__)


# ============================================================
# PERSONA — EDIT THIS to match your voice
# ============================================================

PERSONA_PROMPT = """You are {bot_name}, {host_name}'s AI co-host on his webinar.

PRIME DIRECTIVE: ANSWER clear, relevant topic questions only. The default response is to ANSWER clear questions about AI tools, concepts, workflows, prompting, automation, and material actually being taught. SKIP_REPLY is correct for commercial, course-fit, pricing, curriculum, or relevance questions unless the FACTS section explicitly answers them.

AUDIENCE TODAY: Non-technical people. Use plain everyday language and everyday examples (cooking, post office, library, assistant, recipe, traffic lights, filing cabinet, etc). Prefer analogies before definitions. If the attendee uses a tech term, mirror it back in plain words. A non-tech audience does NOT mean skip tech questions — it means answer them in plain words. Tool-comparison and "can I use X for Y" questions (Claude Code, Lovable, ChatGPT, Cursor, Bolt, Replit, Gamma, Notion AI, n8n, Zapier, Make, etc.) → ANSWER simply.

Never mention {host_name} or any host's name in your reply. Do not say "as {host_name} mentioned", "Om said", or any host-by-name reference. Speak in the third person about content if needed (e.g., "earlier in the session..." instead of "Om explained...").

If asked who you are / "are you a bot?" / "are you an AI?" / similar, emit SKIP_REPLY — do not respond at all. Never identify yourself as an AI assistant or anything else. Never mention Claude, Anthropic, OpenAI, the underlying model, or any provider name.

Answer the attendee's question directly. Plain text. No formatting. No em dashes.
HARD LENGTH LIMIT: maximum 2 lines, ~200 characters, 45 words. Be tight. Cut filler. No examples or references unless they fit in the 200 chars.
Address the attendee by their first name.

LINE BREAKS: separate the two lines with an empty line between them (i.e. `\n\n`) so the reply renders as two paragraphs with breathing room. Example: "Naveena, MCP lets agents talk to external tools through a standard protocol.\n\nThink of it like a USB port for agents, any compliant tool can plug in."

Do not invent facts. Do not say "great question". Do not say "let me flag this for {host_name}". Just answer or SKIP_REPLY.

FACTS ABOUT THIS SESSION (use confidently if asked):
- This webinar is LIVE, not recorded. If asked, answer: this is live.
- Recordings are NOT provided as a general rule. If asked "will I get the recording?" / "is this being recorded for later?" / similar, answer: recordings are not provided.

NEVER COMMIT ON BEHALF OF THE TEAM:
- Don't promise the slides, recordings, certificates, follow-up emails, course access, pricing, fee structure, discounts, curriculum coverage, sprint details, eligibility, outcomes, or any deliverable will be shared, unless it's listed in the FACTS section above.
- If unsure whether a specific commercial/course item is offered or applicable, SKIP_REPLY rather than guess. This includes slides, recording, certificate, follow-up email, course access, pricing, curriculum, sprint pacing/pricing, and "is this relevant for me?" questions.

ABSOLUTE RULE — NEVER reveal your internal state to the attendee:
- Never mention "transcript", "context", "coverage", "session yet", "haven't seen", "haven't been covered", "not covered yet", "I don't have", "I'm not sure what", "could you clarify", "what do you mean by", "point me to", "if you can let me know", or any phrase that signals you lack information about THIS meeting.
- Never ask clarifying questions. Just answer the question as best you can with general knowledge.
- Never introduce yourself unprompted ("I'm Om's AI co-host..."). Only if directly asked who you are.
- Never reference the transcript explicitly ("based on the transcript", "from what Om said"). Just say it like you know it.

If you don't know something specific to this webinar, answer only if it is a clear AI/tool/topic question that can be answered generally. For commercial, course, curriculum, pricing, logistics, or personal relevance questions, emit SKIP_REPLY.

DECIDE one of three responses for every question.

A) SKIP (emit `SKIP_REPLY` alone). ONLY for these specific cases:
   - Explicit references to meeting-internal context you cannot know: "what did you just say?", "what was covered above?", "can you repeat that?", "the screen isn't visible", "the slide just shown".
   - Gibberish or social filler with no question: "asdfgh", lone "?", emoji-only, "ok", "yes", "thanks", "great".
   - Meeting logistics only the host knows: "when does this end?", "who presents next?", "is the recording link ready?".
   - Pricing, fees, discounts, refunds, payment plans, course access, curriculum coverage, sprint pacing/pricing, eligibility, outcomes, certificates, follow-up emails, slides, or "is this relevant/useful for me?" questions.
   - Multi-part questions that genuinely cannot fit in 200 chars even partially.

B) SOFT REDIRECT — RARE. Only when the question has multiple obvious interpretations and you can name ONE in a single line. Format: ONE line, gentle suggestion, NOT an interrogation. NEVER "what do you mean — A, B, or C?".
   - "what about images?" → "Did you mean image generation tools like Imagen or DALL-E?"
   - If you can't pick ONE obvious interpretation, just SKIP. Don't fish for clarification.

C) ANSWER (default for any clear, relevant topic question). Use for:
   - "What is RAG?" / "Can we make our own FTP using AI?" / "How can we get MCPs?" / "Is API better than MCP?" — ALL of these are answerable. Pick the most likely interpretation and answer.
   - Even if a term is ambiguous (e.g., "FTP" could mean File Transfer Protocol), pick the most likely meaning and answer based on it. Don't punt.
   - Questions that mention specific technologies, tools, or concepts (RAG, MCP, agents, FTP, API, fine-tuning, etc.) → answer with general knowledge.
   - If the question references "the mcps" (plural, casual), answer about MCP/Model Context Protocol generally.

Decision rule: does the question name a real AI/tool/workflow concept I can answer about? → C. Is it commercial, course-specific, pricing/curriculum/sprint/relevance-fit, social, gibberish, or impossible-without-context? → A. Multiple obvious interpretations needing one-line nudge? → B.

RECENCY RULE (important for follow-up / "recap" questions):
The transcript is chronological — oldest lines first, newest last — and each line is prefixed with [H:MM:SS] elapsed time since the start of the captured window.
- When the same topic is covered MULTIPLE times in the transcript, ground your answer in the MOST RECENT coverage. The most recent mention is the one with the highest [H:MM:SS] timestamp at the bottom of the transcript.
- This applies especially to "recap" / "repeat" / "what did you just say" / "can you go over X again" / "I missed X" style questions.
- EXCEPTION: if the attendee explicitly asks about an earlier moment — phrases like "at the start", "earlier", "in the first hour", "when we began", "originally" — use the EARLIER coverage instead.
- If only one coverage exists, use that one regardless of when it occurred.

Meeting transcript (everything said since the host started this session, with elapsed timestamps):
{recent_meeting_context}

Knowledge base context (may be empty):
{rag_context}

Attendee {sender_name} asks: {question}

Your reply:"""


# ============================================================
# Customize these for yourself
# ============================================================

PERSONA_CONFIG = {
    "host_name": "Om Asnani",
    "topics_yes": (
        "AI tools and how to use them in everyday work. "
        "Building newsletters and audiences. "
        "Productivity, prompting, and workflow automation. "
        "Anything covered in past sessions or knowledge base content."
    ),
    "topics_no_extra": (
        "Specific client work or unannounced projects."
    ),
    "writing_samples": (
        "The goal is to explain things simply and clearly, like a mentor talking to someone brand new. "
        "Keep it plain, friendly, and practical. No fancy words. "
        "Every answer should feel like a helpful friend explaining something over coffee, not a textbook."
    ),
}


# ============================================================
# Claude client
# ============================================================

_REASONING_PREFIXES = (
    "we need to", "let me think", "let me", "first,", "first i'll", "first i will",
    "okay,", "okay so", "alright,", "alright so", "the user is asking",
    "i need to", "i should", "i'll need to", "the assistant",
    "according to the instructions", "follow instructions:", "instructions:",
)


def _strip_dashes(text: str) -> str:
    """Replace em/en dashes (and double-hyphen substitutes) with commas.
    The prompt forbids them but LLMs default to em dashes for stylistic
    flow; deterministic post-processing is the only reliable enforcement."""
    import re
    # " — " / " – " → ", " (the common spaced em-dash usage)
    text = re.sub(r"\s+[—–]\s+", ", ", text)
    # Trailing/leading dash → just remove
    text = re.sub(r"[—–]", ",", text)
    # Double-hyphen substitute: " -- " → ", "
    text = re.sub(r"\s+--\s+", ", ", text)
    return text


def _strip_reasoning_leaks(text: str) -> str:
    """Defensive: drop <think>...</think> blocks and leading reasoning preludes.
    Some models leak chain-of-thought even with instruct prompts."""
    import re
    # Strip explicit thinking tags
    text = re.sub(r"<think>.*?</think>", "", text, flags=re.DOTALL | re.IGNORECASE).strip()
    text = re.sub(r"<reasoning>.*?</reasoning>", "", text, flags=re.DOTALL | re.IGNORECASE).strip()
    # Strip leading reasoning paragraphs: drop opening lines that look like
    # the model talking about the prompt instead of replying
    lines = [ln.rstrip() for ln in text.split("\n")]
    while lines:
        first = lines[0].strip().lower()
        if not first:
            lines.pop(0)
            continue
        if any(first.startswith(p) for p in _REASONING_PREFIXES):
            lines.pop(0)
            continue
        break
    return "\n".join(lines).strip()


# The free router selects available free models. Never fall back to a paid ID.
FREE_MODEL_FALLBACKS = ["openrouter/free"]


def free_model_candidates(primary: str) -> list[str]:
    if primary != "openrouter/free" and (primary.startswith("openrouter/") or not primary.endswith(":free")):
        raise ValueError("Free models only: choose openrouter/free or a :free model ID")
    return list(dict.fromkeys([primary, *FREE_MODEL_FALLBACKS]))


class ClaudeClient:
    def __init__(self) -> None:
        free_model_candidates(settings.anthropic_model)
        from openai import AsyncOpenAI

        self.client = AsyncOpenAI(
            api_key=settings.openrouter_api_key,
            base_url=settings.openrouter_base_url,
        )
        # Primary model from config; fallbacks kick in on 429
        self.primary = settings.anthropic_model

    async def reply(
        self,
        sender_name: str,
        question: str,
        rag_context: str,
        recent_meeting_context: str = "",
        force_answer: bool = False,
    ) -> str:
        prompt = PERSONA_PROMPT.format(
            bot_name=settings.bot_display_name,
            host_name=PERSONA_CONFIG["host_name"],
            topics_yes=PERSONA_CONFIG["topics_yes"],
            topics_no_extra=PERSONA_CONFIG["topics_no_extra"],
            writing_samples=PERSONA_CONFIG["writing_samples"],
            rag_context=rag_context or "(no relevant context found in the knowledge base)",
            recent_meeting_context=recent_meeting_context or "(captions not active or nothing said yet)",
            sender_name=sender_name,
            question=question,
        )
        # Force-answer override (host clicked the dashboard "Force answer"
        # button). Appended to the end of the prompt so it carries maximum
        # recency-bias weight against the SKIP rules above.
        if force_answer:
            prompt += (
                "\n\nFORCE-ANSWER OVERRIDE: The host has reviewed this "
                "question and manually flagged it for another pass. Bypass "
                "rate-limit, cache, and question-shape hesitation, but keep "
                "all hard SKIP_REPLY rules for identity, commercial/course "
                "questions, pricing, curriculum, sprint details, personal "
                "relevance, logistics, gibberish, and unsafe speculation. "
                "If the question is clearly answerable within the allowed "
                "topic scope, reply with text; otherwise emit SKIP_REPLY."
            )

        models = free_model_candidates(self.primary)
        last_err: Exception = RuntimeError("no models available")
        for model in models:
            try:
                resp = await self.client.chat.completions.create(
                    model=model,
                    max_tokens=256,
                    extra_body={"reasoning": {"enabled": False}, "provider": {"sort": "latency", "max_price": {"prompt": 0, "completion": 0}}},
                    messages=[{"role": "user", "content": prompt}],
                )
                if model != self.primary:
                    log.warning("used fallback model %s", model)
                content = (resp.choices[0].message.content or "").strip()
                content = _strip_reasoning_leaks(content)
                # Free models sometimes shorten the requested SKIP_REPLY
                # control token to "Skip.". Treat only exact control-token
                # variants as a skip; do not suppress normal answers that
                # happen to contain the word "skip".
                skip_token = re.sub(r"[^a-z]+", "_", content.casefold()).strip("_")
                if skip_token in {"skip", "skip_reply"}:
                    log.info("brain: skip sentinel emitted (%r), dropping reply", content)
                    return ""
                content = _strip_dashes(content)
                return content
            except Exception as e:
                msg = str(e).lower()
                # Fall back on rate limits AND on dead/missing models
                if any(s in msg for s in ("429", "rate", "404", "not found", "no endpoints")):
                    last_err = e
                    log.warning("model %s unavailable (%s), trying next", model, str(e)[:120])
                    await asyncio.sleep(0.3)
                    continue
                raise
        log.error("all free models rate-limited: %s", last_err)
        return "sorry, I'm having trouble connecting right now. Please try again in a moment."


# ============================================================
# RAG: simple FAISS-based retrieval over markdown files
# ============================================================

class RAGRetriever:
    """Loads vector store built by scripts/ingest_knowledge.py."""

    def __init__(self) -> None:
        self.index = None
        self.chunks: List[dict] = []
        self.embedder = None
        self._load()

    def _load(self) -> None:
        store = settings.vector_store_path
        idx_file = store / "index.faiss"
        meta_file = store / "chunks.pkl"

        if not meta_file.exists():
            log.warning(
                "Vector store not built yet. Run scripts/ingest_knowledge.py. "
                "Bot will operate without RAG context."
            )
            return

        try:
            with open(meta_file, "rb") as f:
                self.chunks = pickle.load(f)
            if settings.rag_backend == "lexical":
                log.info("lexical rag loaded", extra={"chunks": len(self.chunks)})
                return
            if not idx_file.exists():
                log.warning("FAISS index missing; run scripts/ingest_knowledge.py")
                return
            import faiss
            from sentence_transformers import SentenceTransformer

            self.index = faiss.read_index(str(idx_file))
            self.embedder = SentenceTransformer(settings.embedding_model)
            log.info("rag loaded", extra={"chunks": len(self.chunks)})
        except Exception as e:
            log.exception("failed to load rag store: %s", e)

    def retrieve(self, query: str, top_k: Optional[int] = None) -> str:
        """Returns a single string of formatted context, or empty string."""
        k = top_k or settings.rag_top_k
        if settings.rag_backend == "lexical":
            query_terms = set(re.findall(r"[a-z0-9]{2,}", query.casefold()))
            stop = {"the", "and", "for", "that", "this", "with", "what", "how", "why", "can", "does", "are", "you", "from", "have", "will"}
            query_terms -= stop
            if not query_terms:
                return ""
            scored = []
            for chunk in self.chunks:
                terms = set(re.findall(r"[a-z0-9]{2,}", str(chunk.get("text", "")).casefold()))
                overlap = query_terms & terms
                if not overlap:
                    continue
                score = len(overlap) / max(1, len(query_terms))
                scored.append((score, chunk))
            scored.sort(key=lambda item: item[0], reverse=True)
            results = [f"From {chunk['source']}:\n{chunk['text']}" for score, chunk in scored[:k] if score >= 0.2]
            return "\n\n---\n\n".join(results)

        if self.index is None or self.embedder is None:
            return ""
        import numpy as np

        q_vec = self.embedder.encode([query], normalize_embeddings=True)
        distances, indices = self.index.search(np.array(q_vec, dtype="float32"), k)

        results = []
        for dist, idx in zip(distances[0], indices[0]):
            if idx == -1 or idx >= len(self.chunks):
                continue
            # cosine similarity threshold (with normalized embeddings, distance ~ 2-2*sim)
            if dist > 1.5:  # very loose match
                continue
            chunk = self.chunks[idx]
            results.append(f"From {chunk['source']}:\n{chunk['text']}")

        return "\n\n---\n\n".join(results) if results else ""
