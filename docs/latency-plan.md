# Latency optimization plan (Dec 3, 2026)

Goal: lowest time from "interviewer stops talking" to "first word of a good answer", without hurting answer quality.

Baseline (logs, Oct 27 – Nov 17): **~2.0 s to first word**, ~2.4 s to full answer
(Gemini Live transcript 1.17 s + DeepSeek first word 0.81 s + stream 0.42 s).

## Measured today (scratchpad benchmarks, same TTS questions)

| Change                                                    | Speech end → transcript              | Word error rate |
| --------------------------------------------------------- | ------------------------------------ | --------------- |
| `gemini-3.8-live`, app config                             | 1.17 s                               | 0               |
| `gemini-4-live`, default VAD                              | ~1.0 s                               | 0–0.13          |
| `gemini-4-live`, VAD silence 300 ms, end sensitivity HIGH | **~0.56 s**                          | 0               |
| `gemini-4-live`, VAD 200 ms                               | ~0.42 s                              | 0–0.13          |
| `gemini-4-live`, VAD 300 ms + "silent listener" prompt    | ~0.55 s, **no wasted audio replies** | 0               |

- DeepSeek `deepseek-flash` today: 338 ms to first word, 764 ms full answer (logs: 813 ms / 1.23 s).
- Hedged duplicate DeepSeek requests: 265 → 254 ms. Not worth 2× cost; skipped.
- `enableSpeakerDiarization` is rejected by the API (SDK 1.2.0 silently dropped it, so diarization never worked).
- `TEXT` response modality is not supported on `gemini-4-live`; proactive audio is always on.
- `@google/genai` 3.x needs Node 22; Electron 30 ships Node 20 → stay on SDK 1.2.0 (verified working with `gemini-4-live`).
- `gemini-2.5-flash` (screenshot fallback) returns 404. Only `gemini-3.5-flash-lite` responded today.

Target: **~0.9 s to first word** (0.56 s transcript + 0.34 s DeepSeek).

## Result (Dec 4, end-to-end through the app's main-process code, same TTS questions)

| Median                   | Before (`master`) | After  | Change |
| ------------------------ | ----------------- | ------ | ------ |
| Speech end → transcript  | 1.10 s            | 0.51 s | −54%   |
| Speech end → first word  | 1.55 s            | 0.89 s | −43%   |
| Speech end → full answer | 2.11 s            | 1.40 s | −34%   |

- A question split by a 1.2 s pause now gets one card answering the merged question (before: two cards).
- `gemini-4-live` ignores the silent-listener prompt after ~3 min; `maxOutputTokens: 1` in listener mode stops its audio replies.
- The first question of a session still takes ~0.9 s to transcribe (later ones ~0.5 s).
- Not verified against the real server: a `goAway` (none arrived in an 11.7-min session); tested by injection.
- Hedged duplicate DeepSeek requests were skipped (~10 ms gain for 2× cost).

## To-do

### A. Gemini Live session (`src/utils/gemini.js` session code, `storage.js` defaults)

- [x] A1. Default model `gemini-4-live`; migrate saved `gemini-3.8-live` configs.
- [x] A2. VAD: `realtimeInputConfig.automaticActivityDetection` (END_SENSITIVITY_HIGH, `silenceDurationMs` 300 configurable, `prefixPaddingMs` 20).
- [x] A3. Remove dead config: `enableSpeakerDiarization`, `proactivity` (always on).
- [x] A4. "Silent listener" system instruction when DeepSeek answers; full prompt when Gemini answers (no DS key).
- [x] A5. Session resumption: store `sessionResumptionUpdate.newHandle`, handle `goAway` by reconnecting before the server closes, reconnect immediately (no fixed 2 s sleep, short backoff), buffer audio during the gap and flush it.
- [x] A6. Stop logging every Live message to the console on the main thread; drop the 100 ms sleep in `getStoredSetting`.
- [x] A7. Forward `voiceActivity` start-of-speech to the answer pipeline (connection warm-up hook).

### B. Answer pipeline (new `src/utils/answerPipeline.js`, Electron-free and unit tested)

- [x] B1. Turn logic driven by transcript fragments, not `turnComplete` (which never fires in listener mode).
- [x] B2. Speculative answering: answer the first fragment immediately; if another fragment of the same question arrives, abort the in-flight DeepSeek stream and restart with the merged question in the same response card.
- [x] B3. Abortable DeepSeek streaming; history and saved turns hold only the final answer per question (no lost or duplicated call data).
- [x] B4. One fast retry on 5xx/429/network errors before the first token; then fall back to Gemini `gemini-3.5-flash-lite`; clear error text for 402 (balance).
- [x] B5. Warm the DeepSeek connection when speech starts, so the TLS handshake is off the critical path.
- [x] B6. Typed questions with a DS key go only to DeepSeek (no wasted Gemini Live turn). Remove dead code.
- [x] B7. `node --test` unit tests + `npm test` script.

### C. Screenshots, logging, settings

- [x] C1. Replace the retired `gemini-2.5-flash` screenshot fallback with `gemini-3.5-flash-lite`; remove the stale free-tier counter logic.
- [x] C2. Transport log: strip base64 audio from logged Live messages (keeps transcripts; logs drop from ~40 MB to KB per call).
- [x] C3. Settings UI: default model text, VAD silence setting.

### D. Integration

- [x] D1. Review and merge the three work streams.
- [x] D2. `npm test`, module-resolution checks, Electron launch smoke test.
- [x] D3. Re-benchmark end to end through the real pipeline and update `docs/latency-profile.html`.
