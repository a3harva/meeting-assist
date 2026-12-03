#!/usr/bin/env node
// Replays a recorded session's transcript through the CURRENT answer pipeline and prompt, against the real
// DeepSeek API, so prompt or pipeline changes can be compared on real calls. Nothing is saved.
// Usage: node scripts/replay-session.js [sessionId | path/to/log.json] [--max-gap=8000]
// Needs DS_API_KEY in .env. Uses the profile and custom context from <data>/preferences.json.
const fs = require('fs');
const path = require('path');
const { getDataDir, getPreferences } = require('../src/storage');
const { createAnswerPipeline } = require('../src/utils/answerPipeline');
const { getLiveAnswerSystemPrompt } = require('../src/utils/prompts');

try {
    process.loadEnvFile(path.join(__dirname, '..', '.env'));
} catch {
    // keys may come from the environment
}
if (!process.env.DS_API_KEY) throw new Error('DS_API_KEY is not set (.env)');

const args = process.argv.slice(2);
const maxGap = Number((args.find(a => a.startsWith('--max-gap=')) || '--max-gap=8000').split('=')[1]);
const target = args.find(a => !a.startsWith('--'));
const logsDir = path.join(getDataDir(), 'logs');
const file =
    target && fs.existsSync(target)
        ? target
        : target
          ? path.join(logsDir, `${target}.json`)
          : path.join(
                logsDir,
                fs
                    .readdirSync(logsDir)
                    .filter(f => /^\d+\.json$/.test(f))
                    .sort()
                    .pop()
            );

const fragments = [];
for (let line of fs.readFileSync(file, 'utf8').split('\n')) {
    line = line.trim().replace(/^,/, '').replace(/,$/, '');
    if (!line.startsWith('{')) continue;
    try {
        const e = JSON.parse(line);
        const text = e.data?.serverContent?.inputTranscription?.text;
        if (e.type === 'gemini.live.message' && text && text.trim()) fragments.push({ t: e.timestamp, text });
    } catch {
        // partial line
    }
}
if (!fragments.length) throw new Error(`No transcript fragments in ${file}`);

const prefs = getPreferences();
const system = getLiveAnswerSystemPrompt(prefs.selectedProfile || 'interview', prefs.customPrompt || '');
const firstTokens = new Map();
let cards = 0;
const pipeline = createAnswerPipeline({
    fetch: (...a) => fetch(...a),
    sendToRenderer: channel => {
        if (channel === 'new-response') cards++;
    },
    getSystemPrompt: () => system,
    getDeepSeekKey: () => process.env.DS_API_KEY,
    hasGeminiKey: () => false,
    onTurnFinal: () => null,
    logEvent: (type, d) => {
        if (type.endsWith('.first_token')) firstTokens.set(d.jobId, d.ms);
    },
});

(async () => {
    console.log(`Replaying ${fragments.length} fragments from ${file} (gaps capped at ${maxGap} ms)\n`);
    const jobs = [];
    const start = Date.now();
    let prev = fragments[0].t;
    for (const f of fragments) {
        await new Promise(r => setTimeout(r, Math.min(f.t - prev, maxGap)));
        prev = f.t;
        jobs.push({ at: Date.now() - start, text: f.text.trim(), job: pipeline.addFragment(f.text) });
    }
    for (const j of jobs) {
        const r = await j.job.promise;
        const outcome = r.aborted
            ? 'cancelled by newer speech'
            : r.waited
              ? 'WAIT (nothing shown)'
              : `ANSWER (first word ${firstTokens.get(j.job.id)} ms)`;
        console.log(`[${(j.at / 1000).toFixed(1)}s] HEARD: ${j.text.slice(0, 140)}\n   -> ${outcome}`);
        if (r.text) console.log(`   ${r.text.replace(/\n/g, '\n   ')}`);
    }
    console.log(`\nfragments=${jobs.length} answer cards=${cards}`);
})();
