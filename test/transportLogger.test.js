const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Point the data folder at a temp dir so the test never touches real logs.
const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'transport-logger-test-'));
process.env.HOME = tempHome;
process.env.MEETING_ASSIST_DATA_DIR = path.join(tempHome, 'data');
process.env.USERPROFILE = tempHome;

const { startTransportLog, logTransportEvent, closeTransportLog, stripAudioPayloads } = require('../src/utils/transportLogger');
const { getConfigDir } = require('../src/storage');

const AUDIO_BYTES = Buffer.alloc(9600, 7);
const AUDIO_BASE64 = AUDIO_BYTES.toString('base64');

function liveAudioMessage() {
    return {
        serverContent: {
            modelTurn: {
                parts: [{ inlineData: { data: AUDIO_BASE64, mimeType: 'audio/pcm;rate=24000' } }, { text: 'spoken words' }],
            },
            inputTranscription: { text: 'tell me about yourself' },
        },
        usageMetadata: { promptTokenCount: 12, totalTokenCount: 40 },
    };
}

test('replaces audio inlineData with its decoded byte length', () => {
    const result = stripAudioPayloads(liveAudioMessage());
    assert.deepEqual(result.serverContent.modelTurn.parts[0].inlineData, {
        mimeType: 'audio/pcm;rate=24000',
        data: { omittedAudioBytes: AUDIO_BYTES.length },
    });
    assert.deepEqual(result.serverContent.modelTurn.parts[1], { text: 'spoken words' });
    assert.deepEqual(result.serverContent.inputTranscription, { text: 'tell me about yourself' });
    assert.deepEqual(result.usageMetadata, { promptTokenCount: 12, totalTokenCount: 40 });
});

test('computes decoded length for padded and unpadded base64', () => {
    for (const size of [1, 2, 3, 4, 5, 6, 100, 101, 102]) {
        const b64 = Buffer.alloc(size).toString('base64');
        for (const data of [b64, b64.replace(/=+$/, '')]) {
            const out = stripAudioPayloads({ inlineData: { mimeType: 'audio/pcm', data } });
            assert.equal(out.inlineData.data.omittedAudioBytes, size, `size ${size}, data ${data}`);
        }
    }
});

test('does not mutate the caller object', () => {
    const message = liveAudioMessage();
    const snapshot = JSON.stringify(message);
    const result = stripAudioPayloads(message);
    assert.notEqual(result, message);
    assert.equal(JSON.stringify(message), snapshot);
    assert.equal(message.serverContent.modelTurn.parts[0].inlineData.data, AUDIO_BASE64);
    // Untouched branches are shared, not cloned.
    assert.equal(result.serverContent.inputTranscription, message.serverContent.inputTranscription);
    assert.equal(result.usageMetadata, message.usageMetadata);
    assert.equal(result.serverContent.modelTurn.parts[1], message.serverContent.modelTurn.parts[1]);
});

test('returns the same reference when there is nothing to strip', () => {
    const transcript = { serverContent: { inputTranscription: { text: 'why this company?' } } };
    assert.equal(stripAudioPayloads(transcript), transcript);

    const image = { inlineData: { mimeType: 'image/jpeg', data: 'abcd' } };
    assert.equal(stripAudioPayloads(image), image);

    const deepseek = { choices: [{ delta: { content: 'I led the migration' } }] };
    assert.equal(stripAudioPayloads(deepseek), deepseek);

    for (const primitive of [null, undefined, 'text', 42, true]) {
        assert.equal(stripAudioPayloads(primitive), primitive);
    }
});

async function readFinishedLog(logPath) {
    const deadline = Date.now() + 2000;
    for (;;) {
        const raw = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '';
        if (raw.endsWith(']\n') || Date.now() > deadline) return raw;
        await new Promise(resolve => setTimeout(resolve, 10));
    }
}

test('logTransportEvent writes stripped audio but full transcripts and DeepSeek events', async () => {
    const sessionId = 'test-session';
    startTransportLog(sessionId);
    const message = liveAudioMessage();
    logTransportEvent('gemini.live.message', message);
    logTransportEvent('deepseek.text.request', { transcription: 'tell me about yourself' });
    logTransportEvent('deepseek.stream_event', { choices: [{ delta: { content: 'Sure — I am a backend engineer.' } }] });
    closeTransportLog();

    // The original message is still intact for app logic after logging.
    assert.equal(message.serverContent.modelTurn.parts[0].inlineData.data, AUDIO_BASE64);

    const logPath = path.join(getConfigDir(), 'logs', `${sessionId}.json`);
    {
        const raw = await readFinishedLog(logPath);
        assert.ok(!raw.includes(AUDIO_BASE64), 'audio base64 must not be logged');
        const events = JSON.parse(raw);
        const types = events.map(e => e.type);
        assert.deepEqual(types, ['session.started', 'gemini.live.message', 'deepseek.text.request', 'deepseek.stream_event', 'session.closed']);
        assert.equal(events[1].data.serverContent.inputTranscription.text, 'tell me about yourself');
        assert.equal(events[1].data.serverContent.modelTurn.parts[0].inlineData.data.omittedAudioBytes, AUDIO_BYTES.length);
        assert.equal(events[1].data.serverContent.modelTurn.parts[1].text, 'spoken words');
        assert.deepEqual(events[2].data, { transcription: 'tell me about yourself' });
        assert.deepEqual(events[3].data, { choices: [{ delta: { content: 'Sure — I am a backend engineer.' } }] });
    }
});

test.after(() => {
    fs.rmSync(tempHome, { recursive: true, force: true });
});
