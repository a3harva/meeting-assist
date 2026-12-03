# Latency records

Raw results behind the numbers in the main README, [latency-plan.md](../latency-plan.md) and [latency-profile.html](../latency-profile.html). Measured on Dec 3–4, 2026, on a Mac with about 10 ms network round trip to both API providers.

All times are milliseconds. "Speech end" is the moment the last audio chunk of a question was sent.

## Summary

Median over the same recorded questions (q1–q4, played in real time), before vs after the optimization:

| Step                              | Before (8 questions) | After (12 questions) | Change |
| --------------------------------- | -------------------- | -------------------- | ------ |
| Speech end → transcript           | 1104                 | 505                  | −54%   |
| Speech end → first word on screen | 1552                 | 889                  | −43%   |
| Speech end → full answer          | 2110                 | 1402                 | −34%   |

## Files

### `end-to-end/`

Each file is one run of the app's real main-process code (`src/utils/gemini.js` with Electron stubbed) against the live Gemini and DeepSeek APIs. Five text-to-speech questions are streamed in 100 ms chunks of 24 kHz mono PCM, exactly as the macOS audio helper sends them, with silence between questions.

| File                                                          | Code                                                                                                                                                                     |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `before-run1.json`, `before-run2.json`                        | Before: Gemini 3.8 Live, default end-of-speech detection, old answer logic                                                                                               |
| `after-run1.json`, `after-run2.json`, `after-run3-final.json` | After: Gemini 4 Live, 300 ms pause, silent listener, new answer pipeline                                                                                                 |
| `after-live-prompt.json`                                      | After, plus the live answer prompt. DeepSeek was slower across the board that hour; an interleaved A/B of old vs new prompt showed the same first-word time (508–578 ms) |

Fields per question (`turns[]`):

- `transcriptMs`: speech end → transcript shown in the app.
- `firstWordMs`: speech end → first answer token on screen.
- `fullAnswerMs`: speech end → last answer token.
- `fragments`: transcript fragments for the question.
- `newCards`: answer cards opened.
- `answerStart`: the beginning of the answer.

`q5.pcm` is a question split by a 1.2 s pause ("So, tell me about a time … you had to lead a team through a really tight deadline."). It checks that a split question gets one answer, so it is left out of the medians. The first question of each run is slower (cold session).

### `gemini-live-variants/`

The same four questions through different Gemini Live models and settings. Times are relative to speech end.

| File                         | Setup                                                  | Transcript after speech end         |
| ---------------------------- | ------------------------------------------------------ | ----------------------------------- |
| `app-3.8.json`, `app-4.json` | Old app config with speaker diarization                | rejected by the API (unknown field) |
| `plain-4.json`               | `gemini-4-live`, default detection                     | ~1.0 s                              |
| `vad500-4.json`              | 500 ms pause                                           | ~0.79 s                             |
| `vad300-4.json`              | 300 ms pause, high end-of-speech sensitivity (shipped) | ~0.56 s                             |
| `vad200-4.json`              | 200 ms pause                                           | ~0.42 s                             |
| `vad300-3.8.json`            | 300 ms pause on Gemini 3.8 Live                        | ~0.6 s                              |
| `vad300-4_sdk1.json`         | 300 ms pause with the app's SDK 1.2.0                  | ~0.5 s                              |
| `silent-4.json`              | 300 ms pause + silent-listener instruction             | ~0.55 s, no audio replies           |
| `text-4.json`                | TEXT replies                                           | not supported by `gemini-4-live`    |

Each turn has `firstFragment` (ms after speech end), `firstModel` (Gemini's own audio reply), `wer` (word error rate against the spoken text) and the transcript.

### Other files

- `deepseek-benchmark.json`: DeepSeek `deepseek-flash` with the app's request body. It covers first token and total time per question, duplicate concurrent requests (not worth it: ~10 ms gain for 2× cost), and Gemini text models tried as fallbacks.
- `baseline-live-check.json`: the first live check. At the time DeepSeek returned `402` (account balance) and the old screenshot fallback model returned `404`; it also has the Gemini Live connect and transcript timings.
- `real-calls-summary.json`: aggregates from 60 real recorded sessions (Oct 27 – Nov 17). Per request type it has min, p50, p90, p95, p99, max and mean, plus session setup, reconnect gaps and transcript fragment sizes. Numbers only: no transcripts, answers or per-call rows.

## Reproduce

- `node scripts/analyze-session.js [sessionId]` summarizes latency for any recorded call in `data/logs/`.
- `node scripts/replay-session.js [sessionId]` replays a recorded call's transcript through the current prompt and pipeline.
