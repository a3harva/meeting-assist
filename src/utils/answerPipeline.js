// Answer pipeline: turns live transcript fragments, typed messages and screenshots into streamed DeepSeek answers.
// Electron-free and dependency-injected so it runs (and is tested) in plain Node.
//
// Every request carries the recent call transcript (new lines marked) plus the answers already on screen, and the
// model decides what to do (see getLiveAnswerSystemPrompt in prompts.js):
// - a real question gets a ready-to-say answer;
// - filler, the user's own speech or an unfinished question gets WAIT_TOKEN, which is never shown.
// A new fragment cancels an answer that is still streaming (its card is reused); finished answers are never touched.
// Saved turns pair all transcript fragments since the previous saved turn with the answer they produced, so no
// transcript is lost even when the model waited.

const DEFAULTS = {
    apiUrl: 'https://api.deepseek.com/chat/completions',
    modelsUrl: 'https://api.deepseek.com/models',
    maxTokens: 16384,
    temperature: 0.4,
    firstTokenTimeoutMs: 6000,
    overallTimeoutMs: 30000,
    warmUpIntervalMs: 3000,
    warmUpTimeoutMs: 5000,
    // Transcript context sent with every request.
    transcriptWindowMs: 4 * 60 * 1000,
    transcriptMaxChars: 6000,
    answersShown: 3,
    answerShownMaxChars: 500,
    waitToken: '[[WAIT]]',
};

class PipelineError extends Error {
    constructor(message, { kind, status = null, retryable = false } = {}) {
        super(message);
        this.name = 'PipelineError';
        this.kind = kind;
        this.status = status;
        this.retryable = retryable;
    }
}

function httpError(status) {
    if (status === 402) return new PipelineError('DeepSeek balance is empty', { kind: 'http', status });
    if (status === 401 || status === 403) return new PipelineError('DeepSeek rejected the API key', { kind: 'http', status });
    if (status === 429) return new PipelineError('DeepSeek rate limit hit', { kind: 'http', status, retryable: true });
    if (status >= 500) return new PipelineError(`DeepSeek server error (${status})`, { kind: 'http', status, retryable: true });
    return new PipelineError(`DeepSeek error (${status})`, { kind: 'http', status });
}

// Joins transcript pieces without doubling or losing the space between them.
function joinText(a, b) {
    if (!a) return b.trim();
    const needsSpace = !/\s$/.test(a) && !/^\s/.test(b);
    return (a + (needsSpace ? ' ' : '') + b).trim();
}

function formatClock(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    const m = Math.floor(total / 60);
    const s = total % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function createAnswerPipeline(deps) {
    const {
        fetch,
        now = Date.now,
        sendToRenderer,
        logEvent = () => {},
        getSystemPrompt = () => 'You are a helpful assistant.',
        getDeepSeekKey,
        getDeepSeekModel = () => 'deepseek-flash',
        geminiFallback = async () => null,
        hasGeminiKey = () => true,
        imageFallback = null,
        onTurnFinal = () => undefined,
        onScreenAnalysis = () => {},
        // Per-answer overrides of DEFAULTS (Speed & Answers settings), read when each answer starts.
        getSettings = () => ({}),
        ...options
    } = deps;
    const cfg = { ...DEFAULTS, ...options };
    const WAIT = cfg.waitToken;
    // Settings for one answer: the defaults plus the user's current Speed & Answers settings.
    const jobConfig = () => ({ ...cfg, ...(getSettings() || {}) });

    let sessionStartedAt = now();
    let fragments = []; // { at, text } for the whole session (trimmed to the context window when sent)
    let seenUpTo = 0; // fragments before this index were covered by a finished reply (answer or wait)
    let savedUpTo = 0; // fragments before this index are already in a saved turn
    let shown = []; // { at, text } answers on screen, newest last
    let cardCounter = 0; // id of the latest response card on screen
    let jobSeq = 0;
    let latestJobId = 0; // only the newest job may create or update a card / the status line
    const inFlight = new Set();
    let lastWarmUpAt = -Infinity;

    // ── Rendering ──

    function isLatest(job) {
        return job.id === latestJobId && !job.controller.signal.aborted;
    }

    // Holds output back while it could still turn out to be the wait token, so "[[WAIT]]" never flashes on screen.
    function waitState(text) {
        const t = text.trimStart();
        if (t.startsWith(WAIT)) return 'wait';
        if (WAIT.startsWith(t)) return 'undecided';
        return 'answer';
    }

    function render(job) {
        if (!isLatest(job) || waitState(job.text) !== 'answer') return;
        if (job.cardId === null) {
            if (job.reuseCardId !== null && job.reuseCardId === cardCounter) {
                job.cardId = cardCounter;
                sendToRenderer('update-response', job.text);
            } else {
                job.cardId = ++cardCounter;
                sendToRenderer('new-response', job.text);
            }
        } else if (job.cardId === cardCounter) {
            sendToRenderer('update-response', job.text);
        }
        // Otherwise another card took the screen: keep streaming headless, the answer is still saved.
    }

    function setStatus(job, text) {
        if (isLatest(job)) sendToRenderer('update-status', text);
    }

    // ── Request context ──

    function contextBlock(job) {
        const c = job.cfg;
        const cutoff = now() - c.transcriptWindowMs;
        const lines = [];
        let chars = 0;
        for (let i = job.coverEnd - 1; i >= 0; i--) {
            const f = fragments[i];
            if (f.at < cutoff && lines.length > 0) break;
            const line = `[${formatClock(f.at - sessionStartedAt)}]${i >= job.newFrom ? ' NEW' : ''} ${f.text.trim()}`;
            if (chars + line.length > c.transcriptMaxChars && lines.length > 0) break;
            chars += line.length + 1;
            lines.unshift(line);
        }
        const answers = shown
            .slice(c.answersShown > 0 ? -c.answersShown : shown.length)
            .map(a => {
                const text = a.text.length > c.answerShownMaxChars ? `${a.text.slice(0, c.answerShownMaxChars)}…` : a.text;
                return `[${formatClock(a.at - sessionStartedAt)}] ${text}`;
            })
            .join('\n\n');
        return `<transcript>\n${lines.join('\n') || '(nothing heard yet)'}\n</transcript>\n\n<answers_shown>\n${answers || '(none)'}\n</answers_shown>`;
    }

    function instructionFor(job) {
        switch (job.origin) {
            case 'fragment':
                return job.cfg.stayQuiet
                    ? 'Trigger: new speech (the NEW lines). Answer the question it asks or completes, or reply ' + WAIT + '.'
                    : `Trigger: new speech (the NEW lines). Respond to it with the most useful thing to say. Do not reply ${WAIT}.`;
            case 'manual':
                return `Trigger: the user pressed "Answer now" for this speech:\n"${job.question}"\nAnswer the question in it now, even if it is incomplete. Do not reply ${WAIT}.`;
            case 'text':
                return `Trigger: the user typed to you:\n"${job.question}"`;
            default:
                return `Trigger: the user sent a screenshot with this request:\n"${job.question}"\nAnswer it. Do not reply ${WAIT}.`;
        }
    }

    function buildMessages(job) {
        const text = `${contextBlock(job)}\n\n${instructionFor(job)}`;
        const content =
            job.kind === 'image'
                ? [
                      { type: 'text', text },
                      { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${job.base64}` } },
                  ]
                : text;
        return [
            { role: 'system', content: getSystemPrompt() },
            { role: 'user', content },
        ];
    }

    // ── DeepSeek streaming ──

    function abortedError(job) {
        const err = new PipelineError('aborted', { kind: 'aborted' });
        err.reason = job.controller.signal.reason;
        return err;
    }

    async function streamDeepSeek(job, messages, attempt) {
        const prefix = `deepseek.${job.kind === 'image' ? 'image' : 'text'}`;
        const model = getDeepSeekModel();
        const attemptCtl = new AbortController();
        let deadlineError = null;
        const failWith = err => {
            if (!deadlineError) {
                deadlineError = err;
                attemptCtl.abort(err);
            }
        };
        const onJobAbort = () => attemptCtl.abort(job.controller.signal.reason);
        job.controller.signal.addEventListener('abort', onJobAbort, { once: true });
        const firstTokenTimer = setTimeout(
            () => failWith(new PipelineError('DeepSeek is not responding', { kind: 'timeout', retryable: true })),
            job.cfg.firstTokenTimeoutMs
        );
        const overallTimer = setTimeout(
            () => failWith(new PipelineError('DeepSeek answer timed out', { kind: 'timeout', retryable: true })),
            job.cfg.overallTimeoutMs
        );
        const startedAt = now();
        let reader = null;

        // Turns any thrown error into the reason the attempt really ended.
        const explain = err => {
            if (job.controller.signal.aborted) return abortedError(job);
            if (deadlineError) return deadlineError;
            if (err instanceof PipelineError) return err;
            return new PipelineError(`Cannot reach DeepSeek (${err && err.message})`, { kind: 'network', retryable: true });
        };

        try {
            let response;
            try {
                response = await fetch(cfg.apiUrl, {
                    method: 'POST',
                    headers: { Authorization: `Bearer ${getDeepSeekKey()}`, 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        model,
                        messages,
                        stream: true,
                        temperature: job.cfg.temperature,
                        max_tokens: job.cfg.maxTokens,
                        thinking: { type: job.cfg.thinking ? 'enabled' : 'disabled' },
                    }),
                    signal: attemptCtl.signal,
                });
            } catch (err) {
                throw explain(err);
            }

            if (!response.ok) {
                let body = '';
                try {
                    body = await response.text();
                } catch (err) {
                    // Body is only for the log.
                }
                logEvent(`${prefix}.http_error`, { jobId: job.id, attempt, status: response.status, body });
                throw explain(httpError(response.status));
            }
            logEvent(`${prefix}.http_response`, { jobId: job.id, attempt, status: response.status, ms: now() - startedAt });

            reader = response.body.getReader();
            const decoder = new TextDecoder();
            let pendingLine = '';
            let finishReason = null;
            let gotToken = false;
            let thinking = false;

            while (true) {
                let read;
                try {
                    read = await reader.read();
                } catch (err) {
                    throw explain(err);
                }
                if (deadlineError || job.controller.signal.aborted) throw explain(null);
                if (read.done) break;

                // SSE events can be split across network chunks; keep the trailing partial line for the next read.
                const parts = (pendingLine + decoder.decode(read.value, { stream: true })).split('\n');
                pendingLine = parts.pop();

                for (const line of parts) {
                    if (!line.startsWith('data: ')) continue; // keep-alive blank lines and comments
                    const data = line.slice(6).trim();
                    if (data === '[DONE]') continue;
                    let json;
                    try {
                        json = JSON.parse(data);
                    } catch (parseError) {
                        logEvent(`${prefix}.stream_parse_error`, { jobId: job.id, data, error: parseError.message });
                        continue;
                    }
                    finishReason = json.choices?.[0]?.finish_reason || finishReason;
                    // With DeepSeek thinking on, reasoning streams before the answer: it counts as progress, not as text.
                    if (json.choices?.[0]?.delta?.reasoning_content && !gotToken) {
                        if (!thinking) {
                            thinking = true;
                            clearTimeout(firstTokenTimer);
                            setStatus(job, 'Thinking…');
                            logEvent(`${prefix}.thinking`, { jobId: job.id, attempt, ms: now() - startedAt });
                        }
                        continue;
                    }
                    const token = json.choices?.[0]?.delta?.content || '';
                    if (!token) continue;
                    if (!gotToken) {
                        gotToken = true;
                        clearTimeout(firstTokenTimer);
                        logEvent(`${prefix}.first_token`, { jobId: job.id, attempt, ms: now() - startedAt });
                    }
                    job.text += token;
                    render(job);
                }
            }

            const answer = job.text.trim();
            if (!answer) {
                throw new PipelineError(`DeepSeek returned an empty answer (finish reason: ${finishReason || 'unknown'})`, {
                    kind: 'empty',
                    retryable: true,
                });
            }
            logEvent(`${prefix}.completed`, { jobId: job.id, attempt, model, ms: now() - startedAt, response: answer });
            return { answer, model };
        } finally {
            clearTimeout(firstTokenTimer);
            clearTimeout(overallTimer);
            job.controller.signal.removeEventListener('abort', onJobAbort);
            if (reader) reader.cancel().catch(() => {});
            attemptCtl.abort();
        }
    }

    async function runGeminiFallback(job, messages) {
        const ctl = new AbortController();
        const onJobAbort = () => ctl.abort(job.controller.signal.reason);
        job.controller.signal.addEventListener('abort', onJobAbort, { once: true });
        const timer = setTimeout(() => ctl.abort(new Error('Gemini fallback timed out')), job.cfg.overallTimeoutMs);
        const explain = err => {
            if (job.controller.signal.aborted) return abortedError(job);
            if (ctl.signal.aborted) return new PipelineError('Gemini fallback timed out', { kind: 'timeout' });
            return err;
        };
        try {
            let result;
            try {
                result = await geminiFallback(
                    messages,
                    token => {
                        if (job.controller.signal.aborted || ctl.signal.aborted) return;
                        job.text += token;
                        render(job);
                    },
                    ctl.signal
                );
            } catch (err) {
                throw explain(err);
            }
            const stopped = explain(null);
            if (stopped) throw stopped;
            return result;
        } finally {
            clearTimeout(timer);
            job.controller.signal.removeEventListener('abort', onJobAbort);
        }
    }

    // ── Jobs ──

    function newJob(kind, origin, question) {
        const job = {
            id: ++jobSeq,
            kind, // 'question' | 'image'
            origin, // 'fragment' | 'text' | 'manual' | 'image'
            question,
            controller: new AbortController(),
            cardId: null,
            reuseCardId: null,
            text: '',
            done: false,
            cfg: jobConfig(),
            newFrom: seenUpTo, // first transcript line marked NEW
            coverEnd: fragments.length, // transcript lines this request saw
            promise: null,
        };
        latestJobId = job.id;
        return job;
    }

    function abortJob(job, reason) {
        if (!job || job.done || job.controller.signal.aborted) return;
        job.controller.abort(reason);
        logEvent(`deepseek.${job.kind === 'image' ? 'image' : 'text'}.aborted`, { jobId: job.id, reason, shownChars: job.text.length });
    }

    async function runJob(job, messages) {
        const prefix = `deepseek.${job.kind === 'image' ? 'image' : 'text'}`;
        inFlight.add(job);
        try {
            let result = null;
            let lastError = null;

            for (let attempt = 1; attempt <= 2 && !result; attempt++) {
                try {
                    result = await streamDeepSeek(job, messages, attempt);
                } catch (err) {
                    if (err.kind === 'aborted') throw err;
                    lastError = err;
                    logEvent(`${prefix}.error`, { jobId: job.id, attempt, kind: err.kind, status: err.status, error: err.message });
                    // Once tokens are on screen a retry would rewrite them; keep the partial answer instead.
                    if (job.cardId !== null || attempt === 2 || !err.retryable) break;
                    job.text = '';
                    setStatus(job, `${err.message} — retrying…`);
                }
            }

            if (!result && job.cardId === null && job.kind === 'question' && hasGeminiKey()) {
                job.text = '';
                setStatus(job, `${lastError.message} — using Gemini fallback`);
                logEvent(`${prefix}.fallback`, { jobId: job.id, reason: lastError.message });
                try {
                    const fallback = await runGeminiFallback(job, messages);
                    if (fallback && fallback.answer) result = fallback;
                    else if (fallback) lastError = new PipelineError('Gemini fallback returned no answer', { kind: 'empty' });
                } catch (err) {
                    if (err.kind === 'aborted') throw err;
                    lastError =
                        err instanceof PipelineError ? err : new PipelineError(`Gemini fallback failed (${err.message})`, { kind: 'fallback' });
                    logEvent(`${prefix}.fallback_error`, { jobId: job.id, error: lastError.message });
                }
            }

            if (!result && job.cardId === null && job.kind === 'image' && imageFallback && hasGeminiKey()) {
                setStatus(job, `${lastError.message} — using Gemini fallback`);
                logEvent(`${prefix}.fallback`, { jobId: job.id, reason: lastError.message });
                const imageResult = await imageFallback(job.base64, job.question);
                cardCounter++; // the fallback (or the renderer's error message) put a card on screen
                job.done = true;
                if (imageResult && imageResult.success) setStatus(job, 'Listening...');
                return imageResult;
            }

            if (job.controller.signal.aborted) throw abortedError(job);
            job.done = true;
            return finishJob(job, result, lastError);
        } catch (err) {
            job.done = true;
            if (err.kind === 'aborted') return { success: false, aborted: true, error: 'Cancelled' };
            throw err;
        } finally {
            inFlight.delete(job);
        }
    }

    // A bug in a callback must not become an unhandled rejection in the main process.
    function internalError(job, err) {
        logEvent('answer_pipeline.internal_error', { jobId: job.id, error: err && err.message, stack: err && err.stack });
        setStatus(job, `Error: ${err && err.message}`);
        return { success: false, error: err && err.message };
    }

    // Transcript fragments since the last saved turn that this job saw, as one block of text.
    function takeUnsavedTranscript(job) {
        const end = Math.max(savedUpTo, job.coverEnd);
        const text = fragments
            .slice(savedUpTo, end)
            .map(f => f.text.trim())
            .filter(Boolean)
            .join(' ');
        savedUpTo = end;
        return text;
    }

    // Spoken answers take the transcript they covered; a typed message is saved as itself and leaves the transcript
    // for the next spoken turn. A spoken answer whose lines were already saved still keeps its own fragment.
    function saveTurn(job, answer) {
        const question = job.origin === 'text' ? job.question : takeUnsavedTranscript(job) || job.question;
        if (!question) return null;
        return onTurnFinal(question, answer, { replacesPrevious: false });
    }

    function finishJob(job, result, lastError) {
        const answerText = result ? result.answer : job.text.trim();

        if (result && waitState(answerText) === 'wait' && job.kind === 'question') {
            // Nothing to show. Mark the lines as seen; they are saved with the next real answer.
            if (job.origin === 'fragment') seenUpTo = Math.max(seenUpTo, job.coverEnd);
            logEvent('deepseek.text.wait', { jobId: job.id, origin: job.origin });
            setStatus(job, 'Listening...');
            return { success: true, text: '', waited: true, model: result.model };
        }

        if (job.kind === 'image') {
            if (!result) {
                cardCounter++; // the renderer shows its own error card for a failed screenshot
                setStatus(job, `Error: ${lastError.message}`);
                return { success: false, error: lastError.message };
            }
            shown.push({ at: now(), text: result.answer });
            onScreenAnalysis(job.question, result.answer, result.model);
            setStatus(job, 'Listening...');
            return { success: true, text: result.answer, model: result.model };
        }

        if (job.origin === 'fragment' || job.origin === 'manual') seenUpTo = Math.max(seenUpTo, job.coverEnd);

        if (result) {
            shown.push({ at: now(), text: result.answer });
            setStatus(job, 'Listening...');
            saveTurn(job, result.answer);
            return { success: true, text: result.answer, model: result.model };
        }
        if (job.text.trim() && waitState(job.text) === 'answer') {
            // The stream died after tokens were shown: keep what the user saw, marked as cut off.
            shown.push({ at: now(), text: job.text.trim() });
            setStatus(job, `Error: ${lastError.message} (answer cut off)`);
            saveTurn(job, `${job.text.trim()}\n\n[answer cut off: ${lastError.message}]`);
            return { success: false, error: lastError.message };
        }
        setStatus(job, `Error: ${lastError.message}`);
        // Keep what was heard for interview prep.
        saveTurn(job, `[no answer: ${lastError.message}]`);
        return { success: false, error: lastError.message };
    }

    function startJob(kind, origin, question, { base64 = null } = {}) {
        const job = newJob(kind, origin, question);
        if (base64) job.base64 = base64;
        const messages = buildMessages(job);
        logEvent(`deepseek.${kind === 'image' ? 'image' : 'text'}.request`, {
            jobId: job.id,
            origin,
            transcriptLines: job.coverEnd,
            newLines: job.coverEnd - job.newFrom,
            ...(kind === 'image' ? { prompt: question, imageChars: base64.length } : { transcription: question }),
        });
        job.promise = runJob(job, messages).catch(err => internalError(job, err));
        return job;
    }

    // Cancels spoken-answer jobs that are still streaming; returns the card the newest one was using.
    function supersedeSpokenJobs(reason) {
        let card = null;
        for (const job of inFlight) {
            if (job.kind !== 'question' || job.origin === 'text') continue;
            if (job.cardId !== null || job.reuseCardId !== null) card = job.cardId !== null ? job.cardId : job.reuseCardId;
            abortJob(job, reason);
        }
        return card;
    }

    // ── Public API ──

    // A finalized transcript fragment from the call. Always asks the model; it answers or waits.
    function addFragment(text) {
        if (typeof text !== 'string' || !text.trim()) return null;
        fragments.push({ at: now(), text: text.trim() });
        const reuse = supersedeSpokenJobs('new-speech');
        const job = startJob('question', 'fragment', text.trim());
        job.reuseCardId = reuse;
        return job;
    }

    // A typed message to the assistant: its own card; an in-flight spoken answer finishes headless and is saved.
    function answerText(text) {
        if (typeof text !== 'string' || !text.trim()) return null;
        return startJob('question', 'text', text.trim());
    }

    // "Answer now": drop the in-flight spoken answer and answer the heard text even if it looks incomplete.
    function answerNow(text) {
        if (typeof text !== 'string' || !text.trim()) return null;
        const reuse = supersedeSpokenJobs('manual-send');
        const job = startJob('question', 'manual', text.trim());
        job.reuseCardId = reuse;
        return job;
    }

    // A screenshot question. Resolves to the IPC result shape { success, text, model } or { success: false, error }.
    function answerImage(base64Data, prompt) {
        return startJob('image', 'image', prompt, { base64: base64Data }).promise;
    }

    // Speech-start hook: warms the TLS keep-alive connection to DeepSeek before the transcript arrives.
    function warmUp() {
        const at = now();
        if (at - lastWarmUpAt < cfg.warmUpIntervalMs) return false;
        const key = getDeepSeekKey();
        if (!key) return false;
        lastWarmUpAt = at;
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), cfg.warmUpTimeoutMs);
        Promise.resolve()
            .then(() => fetch(cfg.modelsUrl, { headers: { Authorization: `Bearer ${key}` }, signal: ctl.signal }))
            .then(response => response.arrayBuffer()) // drain the body so the connection goes back to the pool
            .catch(() => {})
            .finally(() => clearTimeout(timer));
        return true;
    }

    // Another component put a card on screen; the next answer must not overwrite it.
    function noteExternalCard() {
        cardCounter++;
    }

    // Saves transcript that never got an answer (the model waited), so no call text is lost. Call before the
    // session ends or a new one starts.
    function flush() {
        if (savedUpTo >= fragments.length) return null;
        const text = fragments
            .slice(savedUpTo)
            .map(f => f.text.trim())
            .filter(Boolean)
            .join(' ');
        savedUpTo = fragments.length;
        return text ? onTurnFinal(text, '[no answer needed]', { replacesPrevious: false }) : null;
    }

    // New session: abort everything and forget the context.
    function reset() {
        for (const job of inFlight) abortJob(job, 'reset');
        fragments = [];
        seenUpTo = 0;
        savedUpTo = 0;
        shown = [];
        sessionStartedAt = now();
        latestJobId = ++jobSeq;
        cardCounter++;
    }

    return {
        addFragment,
        answerText,
        answerNow,
        answerImage,
        warmUp,
        noteExternalCard,
        flush,
        reset,
        getTranscript: () => fragments.slice(),
        getShown: () => shown.slice(),
        inFlightCount: () => inFlight.size,
    };
}

module.exports = { createAnswerPipeline, PipelineError, joinText, formatClock, DEFAULTS };
