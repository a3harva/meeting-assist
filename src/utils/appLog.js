// Mirrors the main process console to <data>/logs/app-YYYY-MM-DD.log so crashes, API errors and status
// messages can be read after a call (by you or by an agent improving the app).
const fs = require('fs');
const path = require('path');
const util = require('util');

let installed = false;

function installAppLog(dataDir) {
    if (installed) return null;
    installed = true;

    const logsDir = path.join(dataDir, 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const now = new Date();
    const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const file = path.join(logsDir, `app-${day}.log`);
    const stream = fs.createWriteStream(file, { flags: 'a' });
    stream.on('error', () => {}); // never let logging break the app

    for (const level of ['log', 'info', 'warn', 'error']) {
        const original = console[level].bind(console);
        console[level] = (...args) => {
            original(...args);
            try {
                stream.write(`${new Date().toISOString()} ${level.toUpperCase()} ${util.format(...args)}\n`);
            } catch {
                // ignore
            }
        };
    }

    process.on('uncaughtException', error => console.error('Uncaught exception:', error));
    process.on('unhandledRejection', reason => console.error('Unhandled rejection:', reason));
    console.log(`App log: ${file}`);
    return file;
}

module.exports = { installAppLog };
