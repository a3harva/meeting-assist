# Meeting Assist

A desktop overlay for live calls. Meeting Assist transcribes what the other person says and shows a ready-to-say answer within about a second, in a small transparent window only you can see. It also answers questions about your screen when you take a screenshot.

> [!NOTE]
> It answers what it hears from the other side of the call. To test it, play or speak a question as if someone else were asking it.

## How it works

1. Call audio streams to **Gemini 4 Live** (`gemini-4-live`), which transcribes each utterance about 0.5 s after the speaker pauses.
2. Each transcript fragment goes to **DeepSeek** (`deepseek-flash`) together with the recent transcript and the answers already on screen. DeepSeek either writes an answer or decides there is nothing to answer (filler, your own speech, an unfinished question), in which case nothing is shown.
3. The answer streams into the overlay: a bold first line you can say right away, then a few short talking points grounded in your résumé or notes.

Without `DS_API_KEY`, Gemini Live answers by voice instead, and its words are shown.

## Latency

From the moment the other person stops talking, the first word of the answer appears in about 0.9 s and the full answer in about 1.4 s. Medians, measured with the same recorded questions played through the app's real code against the live APIs, before and after the latency work:

| Step                              | Before | After  | Change |
| --------------------------------- | ------ | ------ | ------ |
| Speech end → transcript           | 1.10 s | 0.51 s | −54%   |
| Speech end → first word on screen | 1.55 s | 0.89 s | −43%   |
| Speech end → full answer          | 2.11 s | 1.40 s | −34%   |

What changed: Gemini 4 Live with a 300 ms end-of-speech pause instead of about a second, a silent-listener setup so Gemini only transcribes, DeepSeek answering from the first transcript fragment, and reconnects without a fixed 2 s wait.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/latency-comparison-dark.png">
  <img alt="Before vs after: speech end to transcript, first word and full answer" src="docs/images/latency-comparison-light.png">
</picture>

The baseline (before), from 60 recorded calls and 1,353 spoken answers. Most of the time went to waiting for Gemini's transcript:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/latency-breakdown-dark.png">
  <img alt="Baseline: 2.0 s median to the first word, split into transcript, network, prefill and streaming" src="docs/images/latency-breakdown-light.png">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/latency-perCall-dark.png">
  <img alt="Distribution of every call type in the recorded sessions" src="docs/images/latency-perCall-light.png">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/latency-distribution-dark.png">
  <img alt="DeepSeek first-word histogram and per-session medians" src="docs/images/latency-distribution-light.png">
</picture>

- Raw records, methods and how to reproduce them: [docs/latency-records](docs/latency-records/README.md)
- The plan, the measured options and what shipped: [docs/latency-plan.md](docs/latency-plan.md)
- The interactive version of these charts: `docs/latency-profile.html` (open it locally in a browser)
- Analyze your own calls: `node scripts/analyze-session.js` (see "Your data" below)

## Setup

Requires Node.js and a recent macOS or Windows. Linux works for testing only.

```sh
npm install
```

Create a `.env` file in the repo root:

```sh
GEMINI_API_KEY=your-gemini-key   # https://aistudio.google.com/apikey
DS_API_KEY=your-deepseek-key     # optional; without it Gemini answers
```

`.env` is gitignored. A `GEMINI_API_KEY` in `.env` overrides a key saved in the app's settings.

```sh
npm start
```

Grant screen recording and microphone permissions when asked.

## Usage

1. Choose a profile and language in settings. Profiles: Interview, Sales Call, Meeting, Presentation, Negotiation, Exam. Add your own context, such as your résumé or the job description; answers are grounded in it.
2. Click **Start Session**.
3. Move the overlay where you want it and let the call run.
4. Use **Answer now** to force an answer to what was just heard, type in the input box to ask something directly, or press the screenshot shortcut to ask about your screen.

### Speed & Answers

All speed and answer settings are on one page, **Speed & Answers** in the sidebar, and save as you change them.

- **Speed profile:** pick **Fastest**, **Balanced** (default) or **Careful** to fill in the four speed settings below. Changing any of them selects **Custom**, which keeps your own values when you try another preset.

    | Preset   | Pause before answering | End-of-speech sensitivity | Answer length | DeepSeek thinking |
    | -------- | ---------------------- | ------------------------- | ------------- | ----------------- |
    | Fastest  | 150 ms                 | High                      | Short         | Off               |
    | Balanced | 200 ms                 | High                      | Short         | Off               |
    | Careful  | 400 ms                 | Low                       | Medium        | Off               |

- **Answers:** answer engine (DeepSeek or Gemini Live by voice), stay quiet on filler and your own voice, pre-warm the connection, fall back to Gemini when DeepSeek fails, conversation context, previous answers included, temperature, first-word timeout.
- **Models, screenshot prompt and call recording** are on the same page.

Settings marked "next session" (pause, sensitivity, answer length, answer engine, Gemini Live model, recording) apply when you next press Start Session; the rest apply to the next answer.

## Keyboard shortcuts

Shortcuts can be changed in settings.

| Action                          | macOS                   | Windows / Linux          |
| ------------------------------- | ----------------------- | ------------------------ |
| Move window                     | `Alt + Arrow`           | `Ctrl + Arrow`           |
| Start session / take screenshot | `Cmd + Enter`           | `Ctrl + Enter`           |
| Show / hide window              | `Cmd + \`               | `Ctrl + \`               |
| Toggle click-through            | `Cmd + M`               | `Ctrl + M`               |
| Previous / next response        | `Cmd + [` / `Cmd + ]`   | `Ctrl + [` / `Ctrl + ]`  |
| Scroll response                 | `Cmd + Shift + Up/Down` | `Ctrl + Shift + Up/Down` |

## Your data

Everything the app saves lives in one folder:

- Running from source (`npm start`): `data/` in the repo. It is gitignored and never pushed.
- Packaged app: `~/Library/Application Support/Meeting Assist` (macOS), `%APPDATA%\Meeting Assist` (Windows), `~/.config/Meeting Assist` (Linux).
- Set `MEETING_ASSIST_DATA_DIR` to use another folder.

It holds your settings and keys, every session's transcript and answers (`history/`), a detailed event log per session (`logs/`), the call audio as WAV (`recordings/`, turn off with `"saveCallAudio": false` in `config.json`), and an app log.

Review a call:

```sh
node scripts/analyze-session.js              # latency and answer summary of the newest call
node scripts/analyze-session.js --timeline   # event-by-event view
node scripts/replay-session.js <sessionId>   # replay its transcript through the current prompt
```

**Delete all data** under Settings → Privacy and Data removes the app's files from this folder after a second click, then quits.

## Audio capture

- **macOS**: system audio through the bundled `SystemAudioDump` helper
- **Windows**: loopback audio capture
- **Linux**: microphone only

## Project layout

```
src/index.js                 Electron main process: .env, data folder, app log
src/storage.js               Data folder, settings, credentials, history
src/utils/gemini.js          Gemini Live session, reconnects, IPC handlers
src/utils/answerPipeline.js  DeepSeek answer engine (wait/answer, retries, fallback)
src/settings.js              Speed & Answers settings: schema, validation, presets
src/utils/prompts.js         Live answer prompt and per-profile prompts
src/utils/callRecorder.js    Call audio to WAV
src/utils/transportLogger.js Per-session event log
src/utils/window.js          Overlay window and global shortcuts
src/components/              Lit-based UI views
scripts/                     Session analysis and replay tools
test/                        node:test suites (npm test)
```

## Scripts

- `npm start`: run in development
- `npm test`: unit tests
- `npm run make`: build installers with Electron Forge

## License

GPL-3.0. See [LICENSE](LICENSE). Meeting Assist is a modified version of GPL-3.0 licensed software; modifications by a3harva, 2026.
