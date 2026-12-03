const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createAnswerPipeline, joinText, formatClock } = require('../src/utils/answerPipeline');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function sse(token) {
    return `data: ${JSON.stringify({ choices: [{ delta: { content: token } }] })}\n\n`;
}
const DONE = 'data: [DONE]\n\n';

// A fake fetch whose responses follow a script: { status, headerDelay, chunks: [{ delay, text }], hang }.
// It honours AbortSignal like real fetch: a pending fetch or body read rejects with an AbortError.
function fakeFetch(scriptFor) {
    const calls = [];
    const fetch = (url, init = {}) => {
        const call = { url, init, body: init.body ? JSON.parse(init.body) : null, aborted: false };
        calls.push(call);
        const script = scriptFor(call, calls.length - 1);
        const signal = init.signal;
        const abortError = () => Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
        if (signal) signal.addEventListener('abort', () => (call.aborted = true), { once: true });

        return new Promise((resolve, reject) => {
            if (signal?.aborted) return reject(abortError());
            const timer = setTimeout(() => {
                if (script.networkError) return reject(new TypeError('fetch failed'));
                const encoder = new TextEncoder();
                let index = 0;
                const stream = new ReadableStream({
                    start(controller) {
                        signal?.addEventListener('abort', () => controller.error(abortError()), { once: true });
                    },
                    async pull(controller) {
                        const chunks = script.chunks || [];
                        if (index >= chunks.length) {
                            if (script.hang) {
                                // DeepSeek keep-alive: blank lines forever until aborted.
                                await sleep(10);
                                if (!signal?.aborted) controller.enqueue(encoder.encode('\n'));
                                return;
                            }
                            if (script.errorAtEnd) return controller.error(new TypeError('terminated'));
                            return controller.close();
                        }
                        const chunk = chunks[index++];
                        await sleep(chunk.delay || 0);
                        if (!signal?.aborted) controller.enqueue(encoder.encode(chunk.text));
                    },
                });
                resolve(new Response(stream, { status: script.status || 200 }));
            }, script.headerDelay || 0);
            signal?.addEventListener(
                'abort',
                () => {
                    clearTimeout(timer);
                    reject(abortError());
                },
                { once: true }
            );
        });
    };
    return { fetch, calls };
}

function answerScript(tokens, delay = 1) {
    return { chunks: [...tokens.map(t => ({ delay, text: sse(t) })), { delay, text: DONE }] };
}

function lastUserMessage(call) {
    return call.body.messages[call.body.messages.length - 1].content;
}

function setup(scriptFor, overrides = {}) {
    let clock = 1000;
    const events = [];
    const turns = [];
    const analyses = [];
    const { fetch, calls } = fakeFetch(scriptFor);
    const pipeline = createAnswerPipeline({
        fetch,
        now: () => clock,
        sendToRenderer: (channel, data) => events.push([channel, data]),
        getSystemPrompt: () => 'SYSTEM',
        getDeepSeekKey: () => 'test-key',
        geminiFallback: async () => null,
        hasGeminiKey: () => false,
        onTurnFinal: (question, answer, opts) => {
            const turn = { question, answer, opts };
            turns.push(turn);
            return turn;
        },
        onScreenAnalysis: (prompt, answer, model) => analyses.push({ prompt, answer, model }),
        firstTokenTimeoutMs: 1000,
        overallTimeoutMs: 3000,
        ...overrides,
    });
    return {
        pipeline,
        events,
        turns,
        analyses,
        calls,
        advance: ms => (clock += ms),
        cards: () => events.filter(([c]) => c === 'new-response').length,
        rendered: () => events.filter(([c]) => c === 'new-response' || c === 'update-response'),
        statuses: () => events.filter(([c]) => c === 'update-status').map(([, d]) => d),
    };
}

test('joinText and formatClock helpers', () => {
    assert.equal(joinText('So tell me', 'about a time.'), 'So tell me about a time.');
    assert.equal(joinText('', '  hi '), 'hi');
    assert.equal(formatClock(0), '00:00');
    assert.equal(formatClock(125400), '02:05');
});

test('a fragment is sent with the transcript and answered on one card', async () => {
    const t = setup(() => answerScript(['Hel', 'lo']));
    const result = await t.pipeline.addFragment('What is your name?').promise;

    assert.deepEqual(result, { success: true, text: 'Hello', model: 'deepseek-flash' });
    assert.deepEqual(t.rendered(), [
        ['new-response', 'Hel'],
        ['update-response', 'Hello'],
    ]);
    const body = t.calls[0].body;
    assert.equal(body.stream, true);
    assert.deepEqual(body.thinking, { type: 'disabled' });
    assert.equal(body.messages.length, 2);
    assert.equal(body.messages[0].content, 'SYSTEM');
    const user = lastUserMessage(t.calls[0]);
    assert.match(user, /<transcript>\n\[00:00\] NEW What is your name\?\n<\/transcript>/);
    assert.match(user, /<answers_shown>\n\(none\)\n<\/answers_shown>/);
    assert.match(user, /Trigger: new speech/);
    assert.deepEqual(
        t.turns.map(turn => [turn.question, turn.answer]),
        [['What is your name?', 'Hello']]
    );
    assert.equal(t.statuses().at(-1), 'Listening...');
});

test('[[WAIT]] shows nothing and saves no turn; the next answer saves both fragments', async () => {
    const t = setup((call, i) => (i === 0 ? answerScript(['[[', 'WA', 'IT]]']) : answerScript(['Answer'])));
    const waited = await t.pipeline.addFragment('Okay.').promise;
    assert.deepEqual(waited, { success: true, text: '', waited: true, model: 'deepseek-flash' });
    assert.equal(t.rendered().length, 0);
    assert.equal(t.turns.length, 0);

    t.advance(5000);
    await t.pipeline.addFragment('What is a thread?').promise;
    const user = lastUserMessage(t.calls[1]);
    assert.match(user, /\[00:00\] Okay\.\n\[00:05\] NEW What is a thread\?/);
    assert.deepEqual(t.rendered(), [['new-response', 'Answer']]);
    assert.deepEqual(
        t.turns.map(turn => [turn.question, turn.answer]),
        [['Okay. What is a thread?', 'Answer']]
    );
});

test('an answer that merely starts with "[" is shown once it differs from the wait token', async () => {
    const t = setup(() => answerScript(['[', '1] first']));
    await t.pipeline.addFragment('List them').promise;
    assert.deepEqual(t.rendered(), [['new-response', '[1] first']]);
});

test('a new fragment cancels a streaming answer and the restart reuses its card', async () => {
    const t = setup((call, i) =>
        i === 0 ? { chunks: [{ delay: 1, text: sse('Partial') }, { delay: 300, text: sse(' old') }, { text: DONE }] } : answerScript(['Full answer'])
    );
    const first = t.pipeline.addFragment('So tell me about a time');
    await sleep(40);
    t.advance(2000);
    const second = t.pipeline.addFragment('you led a team.');
    const [r1, r2] = await Promise.all([first.promise, second.promise]);

    assert.equal(r1.aborted, true);
    assert.equal(r2.text, 'Full answer');
    assert.equal(t.calls[0].aborted, true);
    assert.equal(t.cards(), 1);
    assert.deepEqual(t.rendered(), [
        ['new-response', 'Partial'],
        ['update-response', 'Full answer'],
    ]);
    assert.match(lastUserMessage(t.calls[1]), /\[00:00\] NEW So tell me about a time\n\[00:02\] NEW you led a team\./);
    assert.deepEqual(
        t.turns.map(turn => [turn.question, turn.answer]),
        [['So tell me about a time you led a team.', 'Full answer']]
    );
});

test('a fragment after a finished answer leaves it alone and opens a new card', async () => {
    const t = setup((call, i) => answerScript([`A${i}`]));
    await t.pipeline.addFragment('First question?').promise;
    t.advance(1000);
    await t.pipeline.addFragment('Second question?').promise;

    assert.equal(t.cards(), 2);
    const user = lastUserMessage(t.calls[1]);
    assert.match(user, /\[00:00\] First question\?\n\[00:01\] NEW Second question\?/);
    assert.match(user, /<answers_shown>\n\[00:00\] A0\n<\/answers_shown>/);
    assert.deepEqual(
        t.turns.map(turn => turn.question),
        ['First question?', 'Second question?']
    );
});

test('only recent transcript lines are sent', async () => {
    const t = setup(() => answerScript(['ok']), { transcriptWindowMs: 60000 });
    t.pipeline.addFragment('very old line');
    t.advance(120000);
    await t.pipeline.addFragment('fresh question?').promise;
    const user = lastUserMessage(t.calls.at(-1));
    assert.doesNotMatch(user, /very old line/);
    assert.match(user, /NEW fresh question\?/);
});

test('typed messages get their own card; a typed message without a request can wait', async () => {
    const t = setup((call, i) => (i === 1 ? answerScript(['[[WAIT]]']) : answerScript([`A${i}`])));
    await t.pipeline.answerText('Give me the code').promise;
    assert.match(lastUserMessage(t.calls[0]), /Trigger: the user typed to you:\n"Give me the code"/);
    assert.equal(t.cards(), 1);
    assert.equal(t.turns[0].question, 'Give me the code');

    const waited = await t.pipeline.answerText('bro').promise;
    assert.equal(waited.waited, true);
    assert.equal(t.cards(), 1);
    assert.equal(t.turns.length, 1);
});

test('Answer now cancels the streaming answer and answers the heard text', async () => {
    const t = setup((call, i) => (i === 0 ? { chunks: [{ delay: 300, text: sse('x') }, { text: DONE }] } : answerScript(['All'])));
    const first = t.pipeline.addFragment('part one');
    await sleep(10);
    const manual = t.pipeline.answerNow('part zero part one');
    const [firstResult, manualResult] = await Promise.all([first.promise, manual.promise]);

    assert.equal(firstResult.aborted, true);
    assert.equal(manualResult.text, 'All');
    assert.match(lastUserMessage(t.calls[1]), /pressed "Answer now" for this speech:\n"part zero part one"/);
    assert.equal(t.turns.length, 1);
    assert.equal(t.turns[0].question, 'part one');
});

test('flush saves transcript the model waited on', async () => {
    const t = setup(() => answerScript(['[[WAIT]]']));
    await t.pipeline.addFragment('Yeah.').promise;
    await t.pipeline.addFragment('Right.').promise;
    t.pipeline.flush();
    assert.deepEqual(
        t.turns.map(turn => [turn.question, turn.answer]),
        [['Yeah. Right.', '[no answer needed]']]
    );
    assert.equal(t.pipeline.flush(), null);
});

test('503 before the first token is retried once', async () => {
    const t = setup((call, i) => (i === 0 ? { status: 503, chunks: [{ text: 'busy' }] } : answerScript(['ok'])));
    const result = await t.pipeline.addFragment('Q?').promise;

    assert.equal(result.text, 'ok');
    assert.equal(t.calls.length, 2);
    assert.ok(t.statuses().some(s => s.includes('DeepSeek server error (503) — retrying')));
    assert.equal(t.turns.length, 1);
});

test('network error is retried once', async () => {
    const t = setup((call, i) => (i === 0 ? { networkError: true } : answerScript(['ok'])));
    const result = await t.pipeline.addFragment('Q?').promise;
    assert.equal(result.text, 'ok');
    assert.equal(t.calls.length, 2);
});

test('402 goes straight to the Gemini fallback with a clear status', async () => {
    const fallbackCalls = [];
    const t = setup(() => ({ status: 402, chunks: [{ text: '{"error":"Insufficient Balance"}' }] }), {
        hasGeminiKey: () => true,
        geminiFallback: async (messages, onToken, signal) => {
            fallbackCalls.push({ messages, signal });
            onToken('From ');
            onToken('Gemini');
            return { answer: 'From Gemini', model: 'gemini-3.5-flash-lite' };
        },
    });
    const result = await t.pipeline.addFragment('Q?').promise;

    assert.equal(t.calls.length, 1); // 402 is not retried
    assert.equal(fallbackCalls.length, 1);
    assert.match(fallbackCalls[0].messages.at(-1).content, /NEW Q\?/);
    assert.ok(t.statuses().includes('DeepSeek balance is empty — using Gemini fallback'));
    assert.deepEqual(result, { success: true, text: 'From Gemini', model: 'gemini-3.5-flash-lite' });
    assert.deepEqual(t.rendered(), [
        ['new-response', 'From '],
        ['update-response', 'From Gemini'],
    ]);
    assert.equal(t.turns[0].answer, 'From Gemini');
});

test('failure without any fallback keeps the question with a no-answer marker', async () => {
    const t = setup(() => ({ status: 402, chunks: [] }));
    const result = await t.pipeline.addFragment('Q?').promise;
    assert.equal(result.success, false);
    assert.equal(t.statuses().at(-1), 'Error: DeepSeek balance is empty');
    assert.deepEqual(
        t.turns.map(turn => [turn.question, turn.answer]),
        [['Q?', '[no answer: DeepSeek balance is empty]']]
    );
    assert.deepEqual(t.pipeline.getShown(), []);
});

test('first-token deadline aborts a hanging stream and retries', async () => {
    const t = setup((call, i) => (i === 0 ? { hang: true } : answerScript(['late but fine'])), { firstTokenTimeoutMs: 60 });
    const started = Date.now();
    const result = await t.pipeline.addFragment('Q?').promise;

    assert.equal(result.text, 'late but fine');
    assert.equal(t.calls[0].aborted, true);
    assert.ok(Date.now() - started < 1000);
    assert.ok(t.statuses().some(s => s.startsWith('DeepSeek is not responding — retrying')));
});

test('two hanging attempts fall back to Gemini', async () => {
    const t = setup(() => ({ hang: true }), {
        firstTokenTimeoutMs: 40,
        hasGeminiKey: () => true,
        geminiFallback: async (messages, onToken) => {
            onToken('fallback');
            return { answer: 'fallback', model: 'gemini-3.5-flash-lite' };
        },
    });
    const result = await t.pipeline.addFragment('Q?').promise;
    assert.equal(t.calls.length, 2);
    assert.equal(result.text, 'fallback');
    assert.ok(t.statuses().includes('DeepSeek is not responding — using Gemini fallback'));
});

test('stream dying after tokens keeps the partial answer, marked as cut off, without retrying', async () => {
    const t = setup(() => ({ chunks: [{ delay: 1, text: sse('Half an') }], errorAtEnd: true }));
    const result = await t.pipeline.addFragment('Q?').promise;
    assert.equal(result.success, false);
    assert.equal(t.calls.length, 1);
    assert.match(t.turns[0].answer, /^Half an\n\n\[answer cut off: Cannot reach DeepSeek/);
});

test('a typed message while a spoken answer streams: the spoken one finishes headless and is still saved', async () => {
    const t = setup((call, i) =>
        i === 0 ? { chunks: [{ delay: 1, text: sse('Old') }, { delay: 150, text: sse(' answer') }, { text: DONE }] } : answerScript(['Typed answer'])
    );
    const spoken = t.pipeline.addFragment('Spoken question?');
    await sleep(30);
    const typed = t.pipeline.answerText('typed request');
    await Promise.all([spoken.promise, typed.promise]);

    assert.deepEqual(t.rendered(), [
        ['new-response', 'Old'],
        ['new-response', 'Typed answer'],
    ]);
    assert.deepEqual(t.turns.map(turn => turn.answer).sort(), ['Old answer', 'Typed answer']);
});

test('screenshot answers stream on their own card and keep the IPC result shape', async () => {
    const t = setup(() => answerScript(['Screen', ' answer']));
    const result = await t.pipeline.answerImage('QUJD', 'What is on screen?');

    assert.deepEqual(result, { success: true, text: 'Screen answer', model: 'deepseek-flash' });
    const content = lastUserMessage(t.calls[0]);
    assert.match(content[0].text, /Trigger: the user sent a screenshot with this request:\n"What is on screen\?"/);
    assert.equal(content[1].image_url.url, 'data:image/jpeg;base64,QUJD');
    assert.deepEqual(t.analyses, [{ prompt: 'What is on screen?', answer: 'Screen answer', model: 'deepseek-flash' }]);
    assert.equal(t.turns.length, 0);
    assert.equal(t.pipeline.getShown()[0].text, 'Screen answer');
});

test('screenshot falls back to the Gemini HTTP image path, and the next answer opens a new card', async () => {
    const imageCalls = [];
    const t = setup((call, i) => (i < 2 ? { status: 402, chunks: [] } : answerScript(['next'])), {
        hasGeminiKey: () => true,
        imageFallback: async (data, prompt) => {
            imageCalls.push({ data, prompt });
            return { success: true, text: 'gemini sees', model: 'gemini-3.5-flash-lite' };
        },
    });
    await t.pipeline.addFragment('before').promise; // 402, geminiFallback returns null
    const result = await t.pipeline.answerImage('QUJD', 'p');
    assert.deepEqual(imageCalls, [{ data: 'QUJD', prompt: 'p' }]);
    assert.equal(result.text, 'gemini sees');

    t.advance(100);
    await t.pipeline.addFragment('after').promise;
    assert.match(lastUserMessage(t.calls.at(-1)), /NEW after/);
    assert.deepEqual(t.rendered().at(-1), ['new-response', 'next']);
});

test('warmUp hits the models endpoint at most once per interval', async () => {
    const t = setup(() => ({ chunks: [{ text: '{}' }] }));
    assert.equal(t.pipeline.warmUp(), true);
    assert.equal(t.pipeline.warmUp(), false);
    t.advance(3500);
    assert.equal(t.pipeline.warmUp(), true);
    await sleep(10);
    assert.equal(t.calls.length, 2);
    assert.equal(t.calls[0].url, 'https://api.deepseek.com/models');
    assert.equal(t.calls[0].init.headers.Authorization, 'Bearer test-key');
});

test('reset aborts in-flight answers without saving them and clears the transcript', async () => {
    const t = setup(() => ({ chunks: [{ delay: 200, text: sse('x') }, { text: DONE }] }));
    const job = t.pipeline.addFragment('Q?');
    await sleep(10);
    t.pipeline.reset();
    const result = await job.promise;
    assert.equal(result.aborted, true);
    assert.equal(t.turns.length, 0);
    assert.equal(t.pipeline.inFlightCount(), 0);
    assert.deepEqual(t.pipeline.getTranscript(), []);
});

test('Gemini fallback that hangs is cut off by the overall deadline', async () => {
    const t = setup(() => ({ status: 402, chunks: [] }), {
        overallTimeoutMs: 60,
        hasGeminiKey: () => true,
        geminiFallback: (messages, onToken, signal) =>
            new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(new Error('sdk aborted')), { once: true })),
    });
    const result = await t.pipeline.addFragment('Q?').promise;
    assert.equal(result.success, false);
    assert.equal(t.statuses().at(-1), 'Error: Gemini fallback timed out');
    assert.equal(t.turns[0].answer, '[no answer: Gemini fallback timed out]');
});

function sseReasoning(text) {
    return `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: text } }] })}\n\n`;
}

test('per-answer settings: temperature, context window and previous answers come from getSettings', async () => {
    let current = { temperature: 0.9, answersShown: 0, transcriptWindowMs: 60000 };
    const t = setup((call, i) => answerScript([`A${i}`]), { getSettings: () => current });
    await t.pipeline.addFragment('old line').promise;
    t.advance(120000);
    await t.pipeline.addFragment('Second question?').promise;

    const body = t.calls[1].body;
    assert.equal(body.temperature, 0.9);
    const user = lastUserMessage(t.calls[1]);
    assert.doesNotMatch(user, /old line/);
    assert.match(user, /<answers_shown>\n\(none\)\n<\/answers_shown>/);

    current = { temperature: 0.2, answersShown: 3, transcriptWindowMs: 600000 };
    t.advance(1000);
    await t.pipeline.addFragment('Third question?').promise;
    assert.equal(t.calls[2].body.temperature, 0.2);
    assert.match(lastUserMessage(t.calls[2]), /old line/);
    assert.match(lastUserMessage(t.calls[2]), /<answers_shown>\n\[00:00\] A0/);
});

test('stay quiet off: speech fragments are always answered', async () => {
    const t = setup(() => answerScript(['ok']), { getSettings: () => ({ stayQuiet: false }) });
    await t.pipeline.addFragment('Okay.').promise;
    const user = lastUserMessage(t.calls[0]);
    assert.match(user, /Respond to it with the most useful thing to say\. Do not reply \[\[WAIT\]\]\./);
    assert.doesNotMatch(user, /or reply \[\[WAIT\]\]/);
});

test('DeepSeek thinking: enabled in the request, reasoning keeps the first-word timer from firing', async () => {
    const t = setup(
        () => ({
            chunks: [
                { delay: 1, text: sseReasoning('Let me think') },
                { delay: 120, text: sseReasoning(' more') },
                { delay: 1, text: sse('Answer') },
                { delay: 1, text: DONE },
            ],
        }),
        { firstTokenTimeoutMs: 60, getSettings: () => ({ thinking: true }) }
    );
    const result = await t.pipeline.addFragment('Hard question?').promise;
    assert.deepEqual(t.calls[0].body.thinking, { type: 'enabled' });
    assert.equal(t.calls.length, 1);
    assert.equal(result.text, 'Answer');
    assert.ok(t.statuses().includes('Thinking…'));
    assert.deepEqual(t.rendered(), [['new-response', 'Answer']]);
});

test('thinking off by default', async () => {
    const t = setup(() => answerScript(['ok']));
    await t.pipeline.addFragment('Q?').promise;
    assert.deepEqual(t.calls[0].body.thinking, { type: 'disabled' });
    assert.equal(t.calls[0].body.temperature, 0.4);
});
