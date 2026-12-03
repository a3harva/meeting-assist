// Saves the call audio the app hears to WAV files in <data>/recordings, one file per session and channel
// ("system" = the other side of the call, "mic" = the user's microphone when mic capture is on).
// Chunks are streamed to disk as they arrive; the WAV header sizes are patched when the recording stops.
const fs = require('fs');
const path = require('path');

const HEADER_BYTES = 44;

function wavHeader(sampleRate, dataBytes) {
    const header = Buffer.alloc(HEADER_BYTES);
    header.write('RIFF', 0);
    header.writeUInt32LE(36 + dataBytes, 4);
    header.write('WAVE', 8);
    header.write('fmt ', 12);
    header.writeUInt32LE(16, 16); // PCM chunk size
    header.writeUInt16LE(1, 20); // PCM
    header.writeUInt16LE(1, 22); // mono
    header.writeUInt32LE(sampleRate, 24);
    header.writeUInt32LE(sampleRate * 2, 28); // byte rate (16-bit mono)
    header.writeUInt16LE(2, 32); // block align
    header.writeUInt16LE(16, 34); // bits per sample
    header.write('data', 36);
    header.writeUInt32LE(dataBytes, 40);
    return header;
}

function sampleRateFrom(mimeType) {
    const match = /rate=(\d+)/.exec(mimeType || '');
    return match ? Number(match[1]) : 24000;
}

function createCallRecorder({ getRecordingsDir, isEnabled = () => true, onError = () => {} }) {
    let sessionId = null;
    const channels = new Map(); // channel -> { file, stream, sampleRate, bytes }

    function open(channel, sampleRate) {
        const dir = getRecordingsDir();
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `${sessionId}-${channel}.wav`);
        const stream = fs.createWriteStream(file);
        stream.on('error', error => onError(error));
        stream.write(wavHeader(sampleRate, 0));
        const entry = { file, stream, sampleRate, bytes: 0 };
        channels.set(channel, entry);
        return entry;
    }

    function finalize(entry) {
        return new Promise(resolve => {
            entry.stream.end(() => {
                try {
                    const fd = fs.openSync(entry.file, 'r+');
                    fs.writeSync(fd, wavHeader(entry.sampleRate, entry.bytes), 0, HEADER_BYTES, 0);
                    fs.closeSync(fd);
                } catch (error) {
                    onError(error);
                }
                resolve(entry.file);
            });
        });
    }

    // New session: close the previous session's files and record into new ones.
    function start(id) {
        if (sessionId && sessionId !== id) stop();
        sessionId = id;
    }

    // Raw 16-bit mono PCM.
    function writePcm(channel, pcm, sampleRate = 24000) {
        if (!sessionId || !isEnabled() || !Buffer.isBuffer(pcm) || pcm.length === 0) return;
        try {
            const entry = channels.get(channel) || open(channel, sampleRate);
            entry.bytes += pcm.length;
            entry.stream.write(pcm);
        } catch (error) {
            onError(error);
        }
    }

    // Base64 PCM as sent to Gemini, with its "audio/pcm;rate=N" mime type.
    function write(channel, base64Data, mimeType) {
        if (!sessionId || !isEnabled() || typeof base64Data !== 'string') return;
        writePcm(channel, Buffer.from(base64Data, 'base64'), sampleRateFrom(mimeType));
    }

    function stop() {
        const entries = [...channels.values()];
        channels.clear();
        sessionId = null;
        return Promise.all(entries.map(finalize));
    }

    return { start, write, writePcm, stop, files: () => [...channels.values()].map(e => e.file) };
}

module.exports = { createCallRecorder, wavHeader, sampleRateFrom };
