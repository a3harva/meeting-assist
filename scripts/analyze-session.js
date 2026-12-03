#!/usr/bin/env node
// Summarizes one recorded session: timeline of speech, transcripts and answers, plus latency stats.
// Usage: node scripts/analyze-session.js [sessionId | path/to/log.json] [--timeline]
// Without an argument it analyzes the newest session log in <data>/logs.
const fs = require('fs');
const path = require('path');
const { getDataDir } = require('../src/storage');

function resolveLog(arg) {
    const logsDir = path.join(getDataDir(), 'logs');
    if (arg && fs.existsSync(arg)) return arg;
    if (arg) return path.join(logsDir, `${arg}.json`);
    const logs = fs
        .readdirSync(logsDir)
        .filter(f => /^\d+\.json$/.test(f))
        .sort();
    if (!logs.length) throw new Error(`No session logs in ${logsDir}`);
    return path.join(logsDir, logs[logs.length - 1]);
}

// Session logs are JSON arrays with one event per line; a crashed session may lack the closing bracket.
function readEvents(file) {
    const events = [];
    for (let line of fs.readFileSync(file, 'utf8').split('\n')) {
        line = line.trim().replace(/^,/, '').replace(/,$/, '');
        if (!line.startsWith('{')) continue;
        try {
            events.push(JSON.parse(line));
        } catch {
            // partial last line
        }
    }
    return events;
}

function stats(values) {
    const v = values.filter(x => typeof x === 'number').sort((a, b) => a - b);
    if (!v.length) return '-';
    const at = p => v[Math.min(v.length - 1, Math.floor((v.length - 1) * p))];
    return `n=${v.length} p50=${at(0.5)}ms p90=${at(0.9)}ms max=${v[v.length - 1]}ms`;
}

const args = process.argv.slice(2);
const file = resolveLog(args.find(a => !a.startsWith('--')));
const showTimeline = args.includes('--timeline');
const events = readEvents(file);
if (!events.length) throw new Error(`No events in ${file}`);

const t0 = events[0].timestamp;
const clock = t => `${((t - t0) / 1000).toFixed(1).padStart(7)}s`;
const jobs = new Map();
const counts = {};
let transcripts = 0;

for (const e of events) {
    counts[e.type] = (counts[e.type] || 0) + 1;
    const d = e.data || {};
    const kind = e.type.startsWith('deepseek.image') ? 'screenshot' : 'text';
    if (e.type.endsWith('.request') && d.jobId)
        jobs.set(d.jobId, { kind, origin: d.origin || kind, at: e.timestamp, q: d.transcription || d.prompt || '' });
    const job = d.jobId && jobs.get(d.jobId);
    if (job && e.type.endsWith('.first_token')) job.firstToken = d.ms;
    if (job && e.type.endsWith('.completed')) {
        job.total = d.ms;
        job.answer = d.response || '';
    }
    if (job && e.type === 'deepseek.text.wait') job.waited = true;
    if (job && e.type.endsWith('.aborted')) job.aborted = true;
    if (job && e.type.endsWith('.error')) job.error = d.error;

    if (!showTimeline) {
        if (e.data?.serverContent?.inputTranscription?.text) transcripts++;
        continue;
    }
    if (e.type === 'gemini.live.voice_activity') console.log(`${clock(e.timestamp)} speech ${d.type === 'ACTIVITY_START' ? 'start' : 'end'}`);
    const heard = e.data?.serverContent?.inputTranscription?.text;
    if (heard) {
        transcripts++;
        console.log(`${clock(e.timestamp)} HEARD  ${heard.trim().slice(0, 120)}`);
    }
    if (e.type.endsWith('.request') && job) console.log(`${clock(e.timestamp)} ASK    job ${d.jobId} (${job.origin})`);
    if (e.type.endsWith('.first_token')) console.log(`${clock(e.timestamp)} FIRST  job ${d.jobId} after ${d.ms}ms`);
    if (e.type === 'deepseek.text.wait') console.log(`${clock(e.timestamp)} WAIT   job ${d.jobId} (nothing shown)`);
    if (e.type.endsWith('.aborted')) console.log(`${clock(e.timestamp)} CANCEL job ${d.jobId} (${d.reason})`);
    if (e.type.endsWith('.completed'))
        console.log(`${clock(e.timestamp)} DONE   job ${d.jobId} after ${d.ms}ms: ${(d.response || '').replace(/\s+/g, ' ').slice(0, 100)}`);
    if (e.type.endsWith('.error') || e.type === 'gemini.live.error') console.log(`${clock(e.timestamp)} ERROR  ${d.error || JSON.stringify(d)}`);
    if (['gemini.live.reconnect', 'gemini.live.go_away', 'gemini.live.closed'].includes(e.type))
        console.log(`${clock(e.timestamp)} LIVE   ${e.type} ${JSON.stringify(d)}`);
}

const all = [...jobs.values()];
const answered = all.filter(j => !j.waited && !j.aborted && j.total != null);
console.log(`\nSession log: ${file}`);
console.log(`Duration: ${((events[events.length - 1].timestamp - t0) / 60000).toFixed(1)} min, transcript fragments: ${transcripts}`);
console.log(
    `Requests: ${all.length} (answered ${answered.length}, waited ${all.filter(j => j.waited).length}, cancelled ${all.filter(j => j.aborted).length}, errors ${all.filter(j => j.error).length})`
);
for (const origin of ['fragment', 'text', 'manual', 'screenshot']) {
    const group = answered.filter(j => j.origin === origin);
    if (!group.length) continue;
    console.log(`  ${origin.padEnd(10)} first word ${stats(group.map(j => j.firstToken))} | full answer ${stats(group.map(j => j.total))}`);
}
console.log('Speech end -> transcript is not in the log; it is ~0.5 s with the default 300 ms pause (see docs/latency-plan.md).');
if (!showTimeline) console.log('Run with --timeline for the event-by-event view.');
