# Vercel AI SDK decision — 14 September 2026

Decision: do not migrate the current answer engine in the CloakBrowser branch. Consider AI SDK for a later, separately tested reporting or knowledge-base component.

The admission fix belongs to the browser bridge. AI SDK provides model-generation and application orchestration interfaces; it does not replace Zoom admission, panelist authentication, chat selectors or poll permissions.

The existing `src/brain.py` already uses an OpenAI-compatible client against OpenRouter, with model fallback and FAISS retrieval. `src/handlers.py` owns filtering, reply caching, rate limits and force-answer. Preserve these behaviors while evaluating the new browser in daily use.

AI SDK can be useful for unified model calls, structured report output, embeddings, telemetry and caching middleware. Its caching middleware still requires application cache design; adopting the SDK alone does not reduce model calls. For fewer calls, prioritise persisted knowledge retrieval, reusable approved answers and deterministic filtering before generation.

A TypeScript migration would mean porting Python behavior or maintaining another service boundary. The official site currently labels AI SDK for Python beta. That is not a reason it cannot work, but it is additional change without an admission benefit.

Suggested later evaluation: replay a fixed, anonymised set of workshop questions through both engines; compare skip/answer decisions, directed-reply metadata, force-answer behavior, answer quality, latency and cost. Test a structured end-of-meeting report separately. Adopt only if it demonstrably improves the existing implementation. No provider or hosting migration is included here.

Sources checked:
- [Official getting started / Python beta notice](https://ai-sdk.dev/getting-started)
- [generateText](https://ai-sdk.dev/docs/reference/ai-sdk-core/generate-text)
- [Embeddings](https://ai-sdk.dev/docs/ai-sdk-core/embeddings)
- [Model middleware and caching](https://ai-sdk.dev/docs/ai-sdk-core/middleware)
