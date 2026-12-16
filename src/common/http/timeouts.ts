/**
 * Upper bounds for calls to outside services (Gemini, OpenAI, RapidAPI, Cuelinks). Without one a
 * hung upstream holds the request until the platform kills it, and the rule-based fallback that
 * follows each call never gets to run. Pass as `signal: AbortSignal.timeout(...)` to fetch.
 */
export const OUTBOUND_TIMEOUT_MS = 8_000;
/** Bill photos and voice notes upload more and take the model longer. */
export const OUTBOUND_MEDIA_TIMEOUT_MS = 15_000;
