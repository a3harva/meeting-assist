const fs = require('fs');
const path = require('path');
const { getConfigDir } = require('../storage');

let logStream = null;
let isFirstEvent = true;
let currentLogPath = null;

function startTransportLog(sessionId) {
    closeTransportLog();

    const logsDirectory = path.join(getConfigDir(), 'logs');
    fs.mkdirSync(logsDirectory, { recursive: true });

    currentLogPath = path.join(logsDirectory, `${sessionId}.json`);
    logStream = fs.createWriteStream(currentLogPath, { flags: 'w' });
    logStream.on('error', function (error) {
        console.error('Transport log stream error:', error.message);
    });
    isFirstEvent = true;
    logStream.write('[\n');

    logTransportEvent('session.started', { sessionId });
    console.log('Transport log:', currentLogPath);
}

const MAX_SANITIZE_DEPTH = 32;

function decodedBase64Length(data) {
    if (typeof data !== 'string') {
        return data && typeof data.byteLength === 'number' ? data.byteLength : 0;
    }
    let length = data.length;
    while (length > 0 && data.charCodeAt(length - 1) === 61 /* '=' */) {
        length--;
    }
    return Math.floor((length * 3) / 4);
}

function isAudioInlineData(value) {
    return (
        value !== null &&
        typeof value === 'object' &&
        typeof value.mimeType === 'string' &&
        value.mimeType.startsWith('audio/') &&
        value.data !== undefined &&
        value.data !== null
    );
}

// Returns `value` itself when it holds no audio payload, otherwise a copy where only the
// objects on the path to each audio `inlineData` are shallow-copied. The caller's object is
// never mutated: Gemini Live messages are reused by app logic after logging.
function stripAudioPayloads(value, depth = 0) {
    if (value === null || typeof value !== 'object' || depth > MAX_SANITIZE_DEPTH) {
        return value;
    }

    if (Array.isArray(value)) {
        let copy = null;
        for (let i = 0; i < value.length; i++) {
            const item = stripAudioPayloads(value[i], depth + 1);
            if (item !== value[i]) {
                if (!copy) copy = value.slice();
                copy[i] = item;
            }
        }
        return copy || value;
    }

    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
        return value;
    }

    let copy = null;
    for (const key of Object.keys(value)) {
        const child = value[key];
        let next;
        if (key === 'inlineData' && isAudioInlineData(child)) {
            next = { ...child, data: { omittedAudioBytes: decodedBase64Length(child.data) } };
        } else {
            next = stripAudioPayloads(child, depth + 1);
        }
        if (next !== child) {
            if (!copy) copy = { ...value };
            copy[key] = next;
        }
    }
    return copy || value;
}

function logTransportEvent(type, data) {
    if (!logStream) {
        return;
    }

    try {
        const event = {
            timestamp: Date.now(),
            type,
            data: stripAudioPayloads(data),
        };
        const prefix = isFirstEvent ? '' : ',\n';
        logStream.write(prefix + JSON.stringify(event));
        isFirstEvent = false;
    } catch (error) {
        console.error('Failed to write transport log event:', error.message);
    }
}

function closeTransportLog() {
    if (!logStream) {
        return;
    }

    logTransportEvent('session.closed', {});
    logStream.end('\n]\n');
    logStream = null;
    currentLogPath = null;
    isFirstEvent = true;
}

module.exports = {
    startTransportLog,
    logTransportEvent,
    closeTransportLog,
    stripAudioPayloads,
};
