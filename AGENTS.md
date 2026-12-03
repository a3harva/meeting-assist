# Repo Guidelines

Meeting Assist is an Electron app that listens to a live call, transcribes the other side with Gemini Live,
and shows ready-to-say answers from DeepSeek in a transparent overlay. JavaScript, Electron Forge, Lit UI. GPL-3.0.

## Getting started

```
npm install        # if npm refuses git dependencies, copy node_modules from a working checkout
npm start          # needs .env with GEMINI_API_KEY and DS_API_KEY
npm test           # node:test suites in test/
```

## Data folder (read this before improving answers or latency)

Everything the app saves is in one folder. Running from source it is `data/` in the repo root
(gitignored, never commit it). `MEETING_ASSIST_DATA_DIR` overrides it; the packaged app uses the OS
app-data folder `Meeting Assist`. In code: `require('./src/storage').getDataDir()`.

| Path                                     | What it is                                                                                                                                                                                                                                   |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `data/history/<sessionId>.json`          | One call: `profile`, `customPrompt`, `conversationHistory` (`[{ timestamp, transcription, ai_response }]`: what was heard and the answer shown), `screenAnalysisHistory` (`[{ timestamp, prompt, response, model }]`).                       |
| `data/logs/<sessionId>.json`             | Event log of one call: a JSON array, one event per line (`{ timestamp, type, data }`). A crashed session may miss the closing `]`; parse line by line.                                                                                       |
| `data/logs/app-YYYY-MM-DD.log`           | Main-process console output (errors, reconnects, status).                                                                                                                                                                                    |
| `data/recordings/<sessionId>-system.wav` | Call audio from the other side (16-bit mono, 24 kHz). `-mic.wav` when mic capture is on. Off with `"saveCallAudio": false`.                                                                                                                  |
| `data/config.json`                       | Speed & Answers settings (schema, defaults and presets in `src/settings.js`): `speedPreset`, `vadSilenceMs`, `endOfSpeechSensitivity`, `answerLength`, `deepseekThinking`, `customSpeed`, models, `answerEngine`, `saveCallAudio`, and more. |
| `data/preferences.json`                  | Profile, language, audio mode, and `customPrompt` (the user's résumé / notes used to ground answers).                                                                                                                                        |
| `data/credentials.json`                  | Saved keys. Never print or copy its values.                                                                                                                                                                                                  |
| `data/electron/`                         | Chromium state (renderer localStorage, caches).                                                                                                                                                                                              |

`sessionId` is the session start time in milliseconds; the history and log files of a call share it.

Useful event types in `data/logs/<sessionId>.json`:

- `gemini.live.voice_activity` (`ACTIVITY_START` / `ACTIVITY_END`): Gemini's speech detection.
- `gemini.live.message` with `serverContent.inputTranscription.text`: a transcript fragment.
- `deepseek.text.request` (`jobId`, `origin`: `fragment` | `text` (typed) | `manual` (Answer now), `newLines`), `deepseek.image.request`.
- `deepseek.*.first_token` / `.completed` (`ms` since the request), `deepseek.text.wait` (the model chose not to answer), `.aborted` (cancelled by newer speech), `.error`, `.fallback`.
- `gemini.live.reconnect`, `gemini.live.go_away`, `gemini.live.closed`, `gemini.live.gap_audio_flushed`.

Tools:

- `node scripts/analyze-session.js [sessionId] [--timeline]`: latency per request type and an event timeline. Default: newest call.
- `node scripts/replay-session.js [sessionId]`: replays a real call's transcript through the current prompt and pipeline against the real DeepSeek API. Use it to check prompt or pipeline changes on real calls before shipping them.
- `docs/latency-plan.md`, `docs/latency-profile.html` and `docs/latency-records/`: measured baseline, results and the raw benchmark records (README screenshots are in `docs/images/`).

Privacy rules for agents:

- The data folder holds the user's real calls, résumé and keys. Read it to improve the app; never commit it, paste it into issues or PRs, or send it to services other than the ones the app already uses.
- Never delete, redact or shorten saved transcripts, answers or recordings; the user reviews them to prepare for interviews.
- When quoting a call in a report, keep it to what is needed (timings, short excerpts).

## How answering works

- `src/utils/gemini.js`: Gemini Live session (`gemini-4-live`, VAD with `vadSilenceMs`, silent-listener mode with a one-token output cap when DeepSeek answers), reconnects with resumption handles, audio buffering across gaps, IPC handlers.
- `src/utils/answerPipeline.js`: every transcript fragment becomes a DeepSeek request carrying the recent transcript (new lines marked `NEW`) and the answers already shown. The model answers or replies `[[WAIT]]`, which is never shown. New speech cancels an answer that is still streaming. One retry on 429/5xx/timeouts, then a Gemini fallback.
- `src/settings.js`: every Speed & Answers setting (default + validator), the speed presets and the rule that editing a preset value selects Custom. All config changes from the renderer go through `applySettingChange`; add new settings there and in `src/components/views/SpeedView.js`.
- `src/utils/prompts.js`: `getLiveAnswerSystemPrompt` is the DeepSeek prompt (situation, input format, when to wait, answer format per profile, grounding rules). `getSystemPrompt` is used when Gemini Live answers (no `DS_API_KEY`).

When changing the prompt or the pipeline: run `npm test`, then `node scripts/replay-session.js` on a few real calls and compare which fragments get answers, the answer quality, and first-word times.

## Style

Run `npx prettier --write <changed files>` before committing. Prettier uses `.prettierrc` (four-space
indentation, print width 150, semicolons, single quotes). `src/assets` and `node_modules` are ignored.
There is no linter; `npm run lint` only prints a message.

## Code standards

- Keep the answer pipeline Electron-free and dependency-injected so it stays unit-testable.
- Validate parameters crossing the renderer/main IPC boundary.
- Keep heavy work off the main thread; audio arrives every 100 ms.
- New features need tests in `test/` (node:test).
- Keep Electron's context isolation pattern for IPC.
- Commit messages: short, `feat:` / `fix:` / `docs:` / `chore:`.

## Roadmap ideas

- Client-side voice activity detection to skip silence before it reaches the transcriber.
- Dual-stream capture (microphone and system audio on separate channels) with speaker labels.
- Speaker diarization so the answer engine knows who is talking without guessing.
- Better note handling built on `data/history`.
