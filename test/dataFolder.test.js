const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-assist-data-'));
process.env.HOME = tempRoot; // keep the test away from the real home folder
process.env.MEETING_ASSIST_DATA_DIR = path.join(tempRoot, 'data');

const storage = require('../src/storage');
const { createCallRecorder, wavHeader, sampleRateFrom } = require('../src/utils/callRecorder');

test('MEETING_ASSIST_DATA_DIR sets the data folder', () => {
    assert.equal(storage.getDataDir(), path.join(tempRoot, 'data'));
    assert.equal(storage.getConfigDir(), storage.getDataDir());
});

test('a settings reset keeps history, logs and recordings', () => {
    storage.initializeStorage();
    const dir = storage.getDataDir();
    for (const sub of ['history', 'logs', 'recordings']) {
        fs.mkdirSync(path.join(dir, sub), { recursive: true });
        fs.writeFileSync(path.join(dir, sub, 'keep.json'), '{}');
    }
    fs.writeFileSync(path.join(dir, 'unrelated.txt'), 'not ours');
    fs.rmSync(path.join(dir, 'config.json')); // forces needsReset on next start
    storage.initializeStorage();

    for (const sub of ['history', 'logs', 'recordings']) assert.ok(fs.existsSync(path.join(dir, sub, 'keep.json')), sub);
    assert.ok(fs.existsSync(path.join(dir, 'config.json')));
});

test('Delete all data removes only the app entries', () => {
    const dir = storage.getDataDir();
    storage.clearAllData();
    assert.equal(fs.existsSync(path.join(dir, 'history', 'keep.json')), false);
    assert.equal(fs.existsSync(path.join(dir, 'recordings')), false);
    assert.ok(fs.existsSync(path.join(dir, 'unrelated.txt')));
    assert.ok(fs.existsSync(path.join(dir, 'config.json')));
});

test('call recorder writes valid WAV files per channel and patches sizes on stop', async () => {
    const dir = path.join(tempRoot, 'rec');
    const recorder = createCallRecorder({ getRecordingsDir: () => dir });
    recorder.start('123');
    const pcm = Buffer.alloc(4800, 1); // 100 ms at 24 kHz
    recorder.writePcm('system', pcm, 24000);
    recorder.write('system', pcm.toString('base64'), 'audio/pcm;rate=24000');
    recorder.write('mic', Buffer.alloc(3200, 2).toString('base64'), 'audio/pcm;rate=16000');
    const files = await recorder.stop();

    assert.deepEqual(files.map(f => path.basename(f)).sort(), ['123-mic.wav', '123-system.wav']);
    const system = fs.readFileSync(path.join(dir, '123-system.wav'));
    assert.equal(system.length, 44 + 9600);
    assert.equal(system.toString('ascii', 0, 4), 'RIFF');
    assert.equal(system.readUInt32LE(24), 24000);
    assert.equal(system.readUInt32LE(40), 9600);
    const mic = fs.readFileSync(path.join(dir, '123-mic.wav'));
    assert.equal(mic.readUInt32LE(24), 16000);
    assert.equal(mic.readUInt32LE(40), 3200);
});

test('call recorder does nothing when disabled or without a session', async () => {
    const dir = path.join(tempRoot, 'rec-off');
    const recorder = createCallRecorder({ getRecordingsDir: () => dir, isEnabled: () => false });
    recorder.writePcm('system', Buffer.alloc(10));
    recorder.start('1');
    recorder.writePcm('system', Buffer.alloc(10));
    await recorder.stop();
    assert.equal(fs.existsSync(dir), false);
});

test('helpers', () => {
    assert.equal(sampleRateFrom('audio/pcm;rate=16000'), 16000);
    assert.equal(sampleRateFrom(undefined), 24000);
    assert.equal(wavHeader(24000, 10).readUInt32LE(4), 46);
});
