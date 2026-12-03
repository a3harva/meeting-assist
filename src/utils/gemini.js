const { GoogleGenAI, Modality } = require('@google/genai');
const { BrowserWindow, ipcMain } = require('electron');
const { spawn } = require('child_process');
const { saveDebugAudio } = require('../audioUtils');
const { getSystemPrompt, getLiveAnswerSystemPrompt } = require('./prompts');
const { getAvailableModel, getApiKey, getDeepSeekApiKey, getConfig, getConfigDir } = require('../storage');
const { startTransportLog, logTransportEvent, closeTransportLog } = require('./transportLogger');
const { createCallRecorder } = require('./callRecorder');
const path = require('path');
const { createAnswerPipeline } = require('./answerPipeline');

// Conversation tracking variables
let currentSessionId = null;
let currentTranscription = '';
let conversationHistory = [];
let screenAnalysisHistory = [];
let currentProfile = null;
let currentCustomPrompt = null;
let isInitializingSession = false;
let currentSystemPrompt = null;
// System prompt for the DeepSeek answer engine (live copilot rules + the user's context).
let currentAnswerPrompt = null;

function formatSpeakerResults(results) {
    let text = '';
    for (const result of results) {
        if (result.transcript && result.speakerId) {
            const speakerLabel = result.speakerId === 1 ? 'Interviewer' : 'Candidate';
            text += `[${speakerLabel}]: ${result.transcript}\n`;
        }
    }
    return text;
}

module.exports.formatSpeakerResults = formatSpeakerResults;

// Audio capture variables
let systemAudioProc = null;
let messageBuffer = '';
// Everything transcribed since the last manual send; Gemini turn events never clear it.
let pendingTranscription = '';

const GEMINI_FALLBACK_MODEL = 'gemini-3.5-flash-lite';

// Reconnection variables
let isUserClosing = false;
let sessionParams = null;
let reconnectAttempts = 0;
const MAX_RECONNECT_ATTEMPTS = 3;
// Delay before each reconnect attempt; the first one is immediate.
const RECONNECT_BACKOFF_MS = [0, 500, 1500];
// A session that stayed up this long gets a fresh reconnect budget when it drops.
const RECONNECT_BUDGET_RESET_MS = 60000;
const LIVE_SETUP_TIMEOUT_MS = 10000;
// After goAway the old session keeps this long to deliver transcripts for audio it already has.
const RETIRED_SESSION_DRAIN_MS = 3000;
const DEFAULT_VAD_SILENCE_MS = 200;

// When DeepSeek writes the answers, Gemini Live only transcribes; this keeps it from producing audio replies.
const LISTENER_SYSTEM_INSTRUCTION = 'You are a silent listener on a phone call. Never speak, never respond, never produce audio. Only listen.';

// Every Live connection gets an entry. Only `activeEntry` may trigger reconnects, so a late
// close from a replaced session can't clobber the current one.
let liveSessionCounter = 0;
let activeEntry = null;
// Bumped on every fresh start and user close; reconnects started under an older epoch abort.
let sessionEpoch = 0;
let reconnectPromise = null;
let reconnectPromiseEpoch = 0;
let resumptionHandle = null;
let resumptionHandleEntryId = 0;

// Audio that arrives while no Live session is open (reconnect gap), flushed in order once one is.
const GAP_AUDIO_MAX_BYTES = 24000 * 2 * 5; // ~5 s of 24 kHz 16-bit mono
let gapAudio = [];
let gapAudioBytes = 0;

// Called when Gemini's VAD reports that someone started speaking (lets the answer pipeline warm up).
let speechStartHook = null;
function setSpeechStartHook(fn) {
    speechStartHook = typeof fn === 'function' ? fn : null;
}

function sendToRenderer(channel, data) {
    const windows = BrowserWindow.getAllWindows();
    if (windows.length > 0) {
        windows[0].webContents.send(channel, data);
    }
}

// Build context message for session restoration
function buildContextMessage() {
    const lastTurns = conversationHistory.slice(-20);
    const validTurns = lastTurns.filter(turn => turn.transcription?.trim() && turn.ai_response?.trim());

    if (validTurns.length === 0) return null;

    const contextLines = validTurns.map(turn => `[Interviewer]: ${turn.transcription.trim()}\n[Your answer]: ${turn.ai_response.trim()}`);

    return `Session reconnected. Here's the conversation so far:\n\n${contextLines.join('\n\n')}\n\nContinue from here.`;
}

// Conversation management functions
// Call audio is saved to <data>/recordings unless the saveCallAudio setting is false.
let recordCallAudio = true;
const callRecorder = createCallRecorder({
    getRecordingsDir: () => path.join(getConfigDir(), 'recordings'),
    isEnabled: () => recordCallAudio,
    onError: error => console.error('Call recording error:', error.message),
});

function initializeNewSession(profile = null, customPrompt = null) {
    // Transcript the answer engine chose not to answer still belongs to the session that is ending.
    if (currentSessionId) answerPipeline.flush();
    currentSessionId = Date.now().toString();
    startTransportLog(currentSessionId);
    recordCallAudio = getConfig().saveCallAudio !== false;
    callRecorder.start(currentSessionId);
    currentTranscription = '';
    pendingTranscription = '';
    sendToRenderer('pending-transcription', '');
    conversationHistory = [];
    screenAnalysisHistory = [];
    answerPipeline.reset();
    currentProfile = profile;
    currentCustomPrompt = customPrompt;
    console.log('New conversation session started:', currentSessionId, 'profile:', profile);

    // Save initial session with profile context
    if (profile) {
        sendToRenderer('save-session-context', {
            sessionId: currentSessionId,
            profile: profile,
            customPrompt: customPrompt || '',
        });
    }
}

// Saves a turn and returns it. Pass the turn returned earlier as `replaces` to swap in the final answer for a
// question that grew after it was answered (the renderer stores fullHistory wholesale, so the old entry is gone).
function saveConversationTurn(transcription, aiResponse, replaces = null) {
    if (!currentSessionId) {
        initializeNewSession();
    }

    const conversationTurn = {
        timestamp: Date.now(),
        transcription: transcription.trim(),
        ai_response: aiResponse.trim(),
    };

    const replaceIndex = replaces ? conversationHistory.indexOf(replaces) : -1;
    if (replaceIndex !== -1) {
        conversationHistory[replaceIndex] = conversationTurn;
        console.log('Replaced conversation turn:', conversationTurn);
    } else {
        conversationHistory.push(conversationTurn);
        console.log('Saved conversation turn:', conversationTurn);
    }

    // Send to the renderer, which saves the session file in <data>/history
    sendToRenderer('save-conversation-turn', {
        sessionId: currentSessionId,
        turn: conversationTurn,
        fullHistory: conversationHistory,
    });
    return conversationTurn;
}

function saveScreenAnalysis(prompt, response, model) {
    if (!currentSessionId) {
        initializeNewSession();
    }

    const analysisEntry = {
        timestamp: Date.now(),
        prompt: prompt,
        response: response.trim(),
        model: model,
    };

    screenAnalysisHistory.push(analysisEntry);
    console.log('Saved screen analysis:', analysisEntry);

    // Send to renderer to save
    sendToRenderer('save-screen-analysis', {
        sessionId: currentSessionId,
        analysis: analysisEntry,
        fullHistory: screenAnalysisHistory,
        profile: currentProfile,
        customPrompt: currentCustomPrompt,
    });
}

function getCurrentSessionData() {
    return {
        sessionId: currentSessionId,
        history: conversationHistory,
    };
}

async function getEnabledTools() {
    const tools = [];

    // Check if Google Search is enabled (default: true)
    const googleSearchEnabled = await getStoredSetting('googleSearchEnabled', 'true');
    console.log('Google Search enabled:', googleSearchEnabled);

    if (googleSearchEnabled === 'true') {
        tools.push({ googleSearch: {} });
        console.log('Added Google Search tool');
    } else {
        console.log('Google Search tool disabled');
    }

    return tools;
}

async function getStoredSetting(key, defaultValue) {
    try {
        const windows = BrowserWindow.getAllWindows();
        if (windows.length > 0) {
            // Try to get setting from renderer process localStorage
            const value = await windows[0].webContents.executeJavaScript(`
                (function() {
                    try {
                        if (typeof localStorage === 'undefined') {
                            console.log('localStorage not available yet for ${key}');
                            return '${defaultValue}';
                        }
                        const stored = localStorage.getItem('${key}');
                        console.log('Retrieved setting ${key}:', stored);
                        return stored || '${defaultValue}';
                    } catch (e) {
                        console.error('Error accessing localStorage for ${key}:', e);
                        return '${defaultValue}';
                    }
                })()
            `);
            return value;
        }
    } catch (error) {
        console.error('Error getting stored setting for', key, ':', error.message);
    }
    console.log('Using default value for', key, ':', defaultValue);
    return defaultValue;
}

function hasDeepSeekKey() {
    return getDeepSeekApiKey() !== '';
}

// DeepSeek answers when DS_API_KEY is set and the "Answer engine" setting is DeepSeek; otherwise Gemini Live
// answers by voice.
function useDeepSeek() {
    return hasDeepSeekKey() && getConfig().answerEngine !== 'gemini';
}

// Answer-pipeline settings from "Speed & Answers", read for every answer so changes apply immediately.
function answerSettings() {
    const config = getConfig();
    return {
        transcriptWindowMs: config.contextMinutes * 60 * 1000,
        answersShown: config.previousAnswers,
        temperature: config.temperature,
        firstTokenTimeoutMs: config.firstTokenTimeoutSec * 1000,
        thinking: config.deepseekThinking === true,
        stayQuiet: config.stayQuietOnFiller !== false,
    };
}

// Keeps the newest messages that fit in maxChars; the newest message is always kept.
function trimHistoryForGemini(history, maxChars = 42000) {
    if (!history || history.length === 0) return [];
    let totalChars = 0;
    const trimmed = [];

    for (let i = history.length - 1; i >= 0; i--) {
        const content = history[i].content;
        const turnChars = typeof content === 'string' ? content.length : JSON.stringify(content || '').length;

        if (trimmed.length > 0 && totalChars + turnChars > maxChars) break;
        totalChars += turnChars;
        trimmed.unshift(history[i]);
    }
    return trimmed;
}

function toGeminiParts(content) {
    if (typeof content === 'string') return [{ text: content }];
    return (content || [])
        .map(part => {
            if (part.type === 'text') return { text: part.text };
            const match = part.type === 'image_url' && /^data:([^;]+);base64,(.*)$/s.exec(part.image_url?.url || '');
            return match ? { inlineData: { mimeType: match[1], data: match[2] } } : null;
        })
        .filter(Boolean);
}

// Gemini text fallback for the answer pipeline (DeepSeek failed before showing a token). Returns null without a key.
async function answerWithGeminiFallback(messages, onToken, signal) {
    const apiKey = getApiKey();
    if (!apiKey) return null;

    const systemPrompt = messages[0]?.role === 'system' ? messages[0].content : currentSystemPrompt || 'You are a helpful assistant.';
    const conversation = trimHistoryForGemini(messages[0]?.role === 'system' ? messages.slice(1) : messages, 42000);
    const contents = [
        { role: 'user', parts: [{ text: systemPrompt }] },
        { role: 'model', parts: [{ text: 'Understood. I will follow these instructions.' }] },
        ...conversation.map(msg => ({ role: msg.role === 'assistant' ? 'model' : 'user', parts: toGeminiParts(msg.content) })),
    ];

    const ai = new GoogleGenAI({ apiKey });
    const response = await ai.models.generateContentStream({
        model: GEMINI_FALLBACK_MODEL,
        contents,
        config: { abortSignal: signal },
    });

    let fullText = '';
    for await (const chunk of response) {
        if (signal?.aborted) break;
        const chunkText = chunk.text;
        if (chunkText) {
            fullText += chunkText;
            onToken(chunkText);
        }
    }

    return { answer: fullText.trim(), model: GEMINI_FALLBACK_MODEL };
}

// All DeepSeek answers (spoken fragments, typed questions, "Answer now", screenshots) go through this pipeline.
const answerPipeline = createAnswerPipeline({
    fetch: (...args) => fetch(...args),
    sendToRenderer: (channel, data) => sendToRenderer(channel, data),
    logEvent: (type, data) => logTransportEvent(type, data),
    getSystemPrompt: () => currentAnswerPrompt || currentSystemPrompt || 'You are a helpful assistant.',
    getDeepSeekKey: () => getDeepSeekApiKey(),
    getDeepSeekModel: () => getConfig().deepseekModel || 'deepseek-flash',
    hasGeminiKey: () => Boolean(getApiKey()) && getConfig().geminiFallback !== false,
    getSettings: answerSettings,
    geminiFallback: answerWithGeminiFallback,
    imageFallback: (base64Data, prompt) => sendImageToGeminiHttp(base64Data, prompt),
    onTurnFinal: (question, answer, { previous } = {}) => saveConversationTurn(question, answer, previous || null),
    onScreenAnalysis: (prompt, answer, model) => saveScreenAnalysis(prompt, answer, model),
});

// Gemini's VAD reports speech start ~0.5 s before the transcript: pre-open the DeepSeek connection then
// ("Pre-warm the connection" setting).
setSpeechStartHook(() => {
    if (useDeepSeek() && getConfig().prewarmConnection !== false) answerPipeline.warmUp();
});

// Called for every transcript fragment. When DeepSeek answers, the pipeline decides on each fragment right away.
// The session's mode is fixed when it starts (Gemini Live is configured for it).
function appendTranscription(text) {
    pendingTranscription += text;
    sendToRenderer('pending-transcription', pendingTranscription);
    if (sessionParams ? sessionParams.listenerMode : useDeepSeek()) {
        answerPipeline.addFragment(text);
    } else {
        // Only the Gemini-answers path pairs the transcript with Gemini's reply on generationComplete.
        currentTranscription += text;
    }
}

// Answers a typed question with DeepSeek. Resolves to { success, text, model } or { success: false, error }.
function sendToDeepSeek(transcription) {
    if (!useDeepSeek() || !transcription || transcription.trim() === '') {
        return Promise.resolve({ success: false, error: 'Nothing to send' });
    }
    return answerPipeline.answerText(transcription).promise;
}

function sendImageToDeepSeek(base64Data, prompt) {
    return answerPipeline.answerImage(base64Data, prompt || getConfig().screenshotPrompt);
}

function getVadSilenceMs() {
    const raw = getConfig().vadSilenceMs;
    const value = raw === null || raw === '' ? NaN : Number(raw);
    if (!Number.isFinite(value)) return DEFAULT_VAD_SILENCE_MS;
    return Math.min(2000, Math.max(100, Math.round(value)));
}

function getEndOfSpeechSensitivity() {
    return getConfig().endOfSpeechSensitivity === 'low' ? 'END_SENSITIVITY_LOW' : 'END_SENSITIVITY_HIGH';
}

function buildLiveConfig(params, handle) {
    const config = {
        responseModalities: [Modality.AUDIO],
        inputAudioTranscription: {},
        realtimeInputConfig: {
            automaticActivityDetection: {
                disabled: false,
                endOfSpeechSensitivity: getEndOfSpeechSensitivity(),
                silenceDurationMs: getVadSilenceMs(),
                prefixPaddingMs: 20,
            },
        },
        sessionResumption: handle ? { handle } : {},
        contextWindowCompression: { slidingWindow: {} },
        speechConfig: { languageCode: params.language },
        systemInstruction: {
            parts: [{ text: params.liveInstruction }],
        },
    };

    if (params.listenerMode) {
        // The silent-listener instruction wears off after a few minutes of questions (measured: replies
        // from ~3 min on). A one-token cap stops audio replies entirely; input transcripts are unaffected.
        config.maxOutputTokens = 1;
    } else {
        // Gemini answers by voice: show its words and let it ground with search.
        config.outputAudioTranscription = {};
        config.tools = params.tools;
    }

    return config;
}

function isLiveSessionOpen(session) {
    const readyState = session?.conn?.ws?.readyState;
    return readyState === undefined || readyState === 1;
}

function clearGapAudio() {
    gapAudio = [];
    gapAudioBytes = 0;
}

function bufferGapAudio(data, mimeType) {
    const bytes = Math.floor((data.length * 3) / 4);
    gapAudio.push({ data, mimeType, bytes });
    gapAudioBytes += bytes;
    while (gapAudioBytes > GAP_AUDIO_MAX_BYTES && gapAudio.length > 1) {
        gapAudioBytes -= gapAudio.shift().bytes;
    }
}

function flushGapAudio(session) {
    if (gapAudio.length === 0) return;

    const chunks = gapAudio;
    const bytes = gapAudioBytes;
    clearGapAudio();
    // sendRealtimeInput writes synchronously, so these go out before any newer chunk.
    for (const chunk of chunks) {
        session.sendRealtimeInput({ audio: { data: chunk.data, mimeType: chunk.mimeType } });
    }
    logTransportEvent('gemini.live.gap_audio_flushed', { chunks: chunks.length, bytes });
}

// Sends a chunk to the open Live session, or buffers it while a session is being (re)opened.
// Returns false when there is no session and none is expected.
function sendLiveAudio(geminiSessionRef, data, mimeType) {
    const session = geminiSessionRef?.current;
    if (session && isLiveSessionOpen(session)) {
        session.sendRealtimeInput({ audio: { data, mimeType } });
        return true;
    }
    if (sessionParams && !isUserClosing) {
        bufferGapAudio(data, mimeType);
        return true;
    }
    return false;
}

// Closes an entry without triggering reconnect logic.
function closeLiveEntry(entry) {
    entry.retired = true;
    if (entry.closed || !entry.session) return;
    try {
        entry.session.close();
    } catch (error) {
        console.error('Error closing Live session:', error.message);
    }
}

// Lets a replaced session finish transcribing audio it already received, then closes it.
function retireLiveEntry(entry) {
    if (entry.retired) return;
    entry.retired = true;
    if (entry.closed || !entry.session) return;
    try {
        entry.session.sendRealtimeInput({ audioStreamEnd: true });
    } catch (error) {
        // The socket is already going away; nothing to drain.
    }
    setTimeout(() => closeLiveEntry(entry), RETIRED_SESSION_DRAIN_MS);
}

function activateLiveEntry(entry) {
    const previous = activeEntry;
    activeEntry = entry;
    entry.activatedAt = Date.now();

    const ref = global.geminiSessionRef;
    flushGapAudio(entry.session);
    if (ref) ref.current = entry.session;

    if (previous && previous !== entry) {
        retireLiveEntry(previous);
    }
}

// SDK 1.2.0 drops `voiceActivity` while parsing server messages, so read it from the raw socket.
function tapVoiceActivity(entry) {
    const ws = entry.session?.conn?.ws;
    if (!ws || typeof ws.addEventListener !== 'function') return;

    ws.addEventListener('message', event => {
        const data = event.data;
        const hasVoiceActivity =
            typeof data === 'string' ? data.includes('"voiceActivity"') : Buffer.isBuffer(data) && data.includes('"voiceActivity"');
        if (!hasVoiceActivity) return;

        let voiceActivity;
        try {
            voiceActivity = JSON.parse(data.toString()).voiceActivity;
        } catch (error) {
            return;
        }
        handleVoiceActivity(entry, voiceActivity);
    });
}

function handleVoiceActivity(entry, voiceActivity) {
    if (!voiceActivity) return;
    // The wire format is { type: 'ACTIVITY_START' | 'ACTIVITY_END', audioOffset: '1.120s' }; newer SDKs name it voiceActivityType.
    const type = voiceActivity.type || voiceActivity.voiceActivityType;
    if (type === 'ACTIVITY_START') entry.speaking = true;
    if (type === 'ACTIVITY_END') {
        entry.speaking = false;
        entry.onSpeechEnd?.();
    }
    if (entry.retired || entry.epoch !== sessionEpoch) return;

    logTransportEvent('gemini.live.voice_activity', { session: entry.id, type, audioOffset: voiceActivity.audioOffset });
    if (type === 'ACTIVITY_START' && speechStartHook) {
        try {
            speechStartHook();
        } catch (error) {
            console.error('Speech start hook failed:', error);
        }
    }
}

function handleLiveMessage(entry, message) {
    if (entry.epoch !== sessionEpoch) return;

    // voiceActivity messages parse to {} in SDK 1.2.0; they are logged by tapVoiceActivity instead.
    if (Object.keys(message).length === 0) return;
    logTransportEvent('gemini.live.message', message);

    const resumption = message.sessionResumptionUpdate;
    if (resumption?.resumable && resumption.newHandle && !entry.retired && entry.id >= resumptionHandleEntryId) {
        resumptionHandle = resumption.newHandle;
        resumptionHandleEntryId = entry.id;
    }

    if (message.goAway) {
        logTransportEvent('gemini.live.go_away', { session: entry.id, timeLeft: message.goAway.timeLeft });
        const timeLeftMs = parseFloat(message.goAway.timeLeft) * 1000;
        entry.goAwayDeadline = Date.now() + (Number.isFinite(timeLeftMs) ? timeLeftMs : 5000);
        if (entry === activeEntry && !entry.retired && sessionParams) {
            attemptReconnect({ graceful: true });
        }
    }

    const serverContent = message.serverContent;
    if (!serverContent) return;

    // Handle input transcription (what was spoken)
    if (serverContent.inputTranscription) {
        let text = serverContent.inputTranscription.text;
        if (text && text.trim() !== '') {
            // A fresh replacement session starts its first fragment without the separating space.
            if (entry.isReplacement && !entry.sawTranscript && !/^\s/.test(text)) {
                text = ' ' + text;
            }
            entry.sawTranscript = true;
            appendTranscription(text);
        }
    }

    // The rest only applies when Gemini answers by voice (no DeepSeek key).
    if (entry.listenerMode) return;

    if (serverContent.outputTranscription?.text) {
        const isFirstChunk = messageBuffer === '';
        messageBuffer += serverContent.outputTranscription.text;
        sendToRenderer(isFirstChunk ? 'new-response' : 'update-response', messageBuffer);
    }

    if (serverContent.generationComplete) {
        if (currentTranscription.trim() !== '') {
            if (messageBuffer.trim() !== '') {
                saveConversationTurn(currentTranscription, messageBuffer);
            }
            currentTranscription = '';
        }
        messageBuffer = '';
    }

    if (serverContent.turnComplete) {
        currentTranscription = '';
        messageBuffer = '';
        sendToRenderer('update-status', 'Listening...');
    }
}

function handleLiveClose(entry, e) {
    console.log(`Live session ${entry.id} closed:`, e.reason);
    logTransportEvent('gemini.live.closed', {
        session: entry.id,
        code: e.code,
        reason: e.reason,
        retired: entry.retired,
    });

    // Replaced, aborted, or never-activated sessions don't affect the current one.
    if (entry.retired || entry !== activeEntry) return;

    activeEntry = null;
    const ref = global.geminiSessionRef;
    if (ref && ref.current === entry.session) {
        ref.current = null;
    }

    // Don't reconnect if user intentionally closed
    if (isUserClosing || !sessionParams) {
        isUserClosing = false;
        clearGapAudio();
        closeTransportLog();
        sendToRenderer('update-status', 'Session closed');
        return;
    }

    if (entry.activatedAt && Date.now() - entry.activatedAt > RECONNECT_BUDGET_RESET_MS) {
        reconnectAttempts = 0;
    }
    attemptReconnect();
}

// Resolves once the entry's VAD reports end of speech (immediately if nobody is speaking), it closes, or the deadline passes.
function waitForSpeechEnd(entry, deadline) {
    if (!entry.speaking || entry.closed) return Promise.resolve();
    return new Promise(resolve => {
        const done = () => {
            clearTimeout(timer);
            entry.onSpeechEnd = null;
            resolve();
        };
        const timer = setTimeout(done, Math.max(0, deadline - Date.now()));
        entry.onSpeechEnd = done;
        entry.closedPromise.then(done);
    });
}

// Opens a Live connection and resolves once the server confirmed setup (null on failure).
async function openLiveSession(params, handle, isReplacement = false) {
    const entry = {
        id: ++liveSessionCounter,
        epoch: sessionEpoch,
        listenerMode: params.listenerMode,
        isReplacement,
        speaking: false,
        sawTranscript: false,
        session: null,
        closed: false,
        retired: false,
        activatedAt: 0,
    };
    entry.closedPromise = new Promise(resolve => (entry.resolveClosed = resolve));

    let resolveSetup;
    const setupDone = new Promise(resolve => (resolveSetup = resolve));

    const client = new GoogleGenAI({
        vertexai: false,
        apiKey: params.apiKey,
        httpOptions: { apiVersion: 'v1alpha' },
    });

    client.live
        .connect({
            model: getConfig().geminiLiveModel,
            callbacks: {
                onopen: function () {
                    logTransportEvent('gemini.live.opened', { session: entry.id, resumed: Boolean(handle) });
                },
                onmessage: function (message) {
                    if (message.setupComplete) resolveSetup(true);
                    handleLiveMessage(entry, message);
                },
                onerror: function (e) {
                    console.log('Session error:', e.message);
                    logTransportEvent('gemini.live.error', {
                        session: entry.id,
                        error: e.message,
                    });
                    if (entry === activeEntry) {
                        sendToRenderer('update-status', 'Error: ' + e.message);
                    }
                },
                onclose: function (e) {
                    entry.closed = true;
                    entry.resolveClosed();
                    resolveSetup(false);
                    handleLiveClose(entry, e);
                },
            },
            config: buildLiveConfig(params, handle),
        })
        .then(session => {
            entry.session = session;
            tapVoiceActivity(entry);
            if (entry.retired) closeLiveEntry(entry);
        })
        .catch(error => {
            console.error('Failed to connect Gemini Live session:', error);
            resolveSetup(false);
        });

    let timer;
    const timeout = new Promise(resolve => (timer = setTimeout(() => resolve(false), LIVE_SETUP_TIMEOUT_MS)));
    const ok = await Promise.race([setupDone, timeout]);
    clearTimeout(timer);

    if (!ok || !entry.session) {
        logTransportEvent('gemini.live.setup_failed', { session: entry.id, resumed: Boolean(handle) });
        closeLiveEntry(entry);
        return null;
    }
    return entry;
}

async function initializeGeminiSession(apiKey, customPrompt = '', profile = 'interview', language = 'en-US') {
    if (isInitializingSession) {
        console.log('Session initialization already in progress');
        return false;
    }

    isInitializingSession = true;
    sendToRenderer('session-initializing', true);

    // A fresh start supersedes any previous session and any reconnect still in flight.
    sessionEpoch++;
    const epoch = sessionEpoch;
    isUserClosing = false;
    reconnectAttempts = 0;
    resumptionHandle = null;
    resumptionHandleEntryId = 0;
    clearGapAudio();
    if (activeEntry) {
        closeLiveEntry(activeEntry);
        activeEntry = null;
    }
    if (global.geminiSessionRef) global.geminiSessionRef.current = null;

    const listenerMode = useDeepSeek();

    // Tools only matter when Gemini answers; skip the renderer round trip otherwise.
    const tools = listenerMode ? [] : await getEnabledTools();
    const googleSearchEnabled = tools.some(tool => tool.googleSearch);

    const systemPrompt = getSystemPrompt(profile, customPrompt, googleSearchEnabled);
    currentSystemPrompt = systemPrompt; // Gemini answers with this when there is no DeepSeek key
    currentAnswerPrompt = getLiveAnswerSystemPrompt(profile, customPrompt, { answerLength: getConfig().answerLength });

    // Store params for reconnection
    sessionParams = {
        apiKey,
        customPrompt,
        profile,
        language,
        listenerMode,
        tools,
        liveInstruction: listenerMode ? LISTENER_SYSTEM_INSTRUCTION : systemPrompt,
    };

    initializeNewSession(profile, customPrompt);

    const entry = await openLiveSession(sessionParams, null);

    isInitializingSession = false;
    sendToRenderer('session-initializing', false);

    if (epoch !== sessionEpoch) {
        if (entry) closeLiveEntry(entry);
        return null;
    }
    if (!entry) {
        console.error('Failed to initialize Gemini session');
        sessionParams = null;
        clearGapAudio();
        return null;
    }

    activateLiveEntry(entry);
    sendToRenderer('update-status', 'Live session connected');
    return entry.session;
}

// Opens a replacement Live session, resuming the server-side state when a handle is available.
// `graceful` is used for goAway. The server refuses to resume a handle while the old connection is
// still open, so: in listener mode (transcription only, no history worth keeping) a fresh session is
// opened alongside the old one, which stays current until the new one is ready (no gap); when Gemini
// answers, the old session is closed first and the new one resumes its state (audio is buffered meanwhile).
function attemptReconnect(options = {}) {
    // A reconnect left over from an earlier start or close is about to abort; don't wait on it.
    if (!reconnectPromise || reconnectPromiseEpoch !== sessionEpoch) {
        const promise = runReconnect(options).finally(() => {
            if (reconnectPromise === promise) reconnectPromise = null;
        });
        reconnectPromise = promise;
        reconnectPromiseEpoch = sessionEpoch;
    }
    return reconnectPromise;
}

async function runReconnect({ graceful = false } = {}) {
    const epoch = sessionEpoch;
    const isStale = () => epoch !== sessionEpoch || !sessionParams;

    // After an unexpected drop a cut-off Gemini answer is not resumed. In listener mode the transcript
    // belongs to the answer pipeline, and after goAway the conversation simply continues.
    if (!graceful && sessionParams && !sessionParams.listenerMode) {
        messageBuffer = '';
        currentTranscription = '';
    }

    const resumeAfterGoAway = graceful && !sessionParams?.listenerMode && Boolean(resumptionHandle);
    if (resumeAfterGoAway && activeEntry) {
        const old = activeEntry;
        activeEntry = null;
        if (global.geminiSessionRef?.current === old.session) global.geminiSessionRef.current = null;
        closeLiveEntry(old);
        await Promise.race([old.closedPromise, new Promise(resolve => setTimeout(resolve, 1000))]);
    }
    const useHandle = !graceful || resumeAfterGoAway;

    const budget = graceful ? MAX_RECONNECT_ATTEMPTS : MAX_RECONNECT_ATTEMPTS - reconnectAttempts;
    for (let attempt = 0; attempt < budget; attempt++) {
        if (!graceful) {
            reconnectAttempts++;
            console.log(`Reconnection attempt ${reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS}`);
            sendToRenderer('update-status', `Reconnecting... (${reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})`);
        }

        const delay = RECONNECT_BACKOFF_MS[Math.min(attempt, RECONNECT_BACKOFF_MS.length - 1)];
        if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
        if (isStale()) return false;

        const handle = useHandle ? resumptionHandle : null;
        logTransportEvent('gemini.live.reconnect', { graceful, attempt: attempt + 1, resumed: Boolean(handle) });
        let entry = await openLiveSession(sessionParams, handle, true);

        // After goAway (listener mode) the old session keeps the audio until the current utterance ends,
        // so a question isn't split across two sessions. The server's deadline still wins.
        const old = activeEntry;
        if (entry && graceful && old && old !== entry) {
            const deadline = Math.min(old.goAwayDeadline ?? Infinity, Date.now() + 8000) - 1000;
            await waitForSpeechEnd(old, deadline);
            if (entry.closed) entry = null;
        }

        if (isStale()) {
            if (entry) closeLiveEntry(entry);
            return false;
        }

        if (entry) {
            activateLiveEntry(entry);

            // Without a handle the server lost the conversation; restore it as text (Gemini-answers mode only,
            // a silent listener needs no history).
            const contextMessage = handle || sessionParams.listenerMode ? null : buildContextMessage();
            if (contextMessage) {
                try {
                    console.log('Restoring conversation context...');
                    entry.session.sendRealtimeInput({ text: contextMessage });
                } catch (contextError) {
                    console.error('Failed to restore context:', contextError);
                }
            }

            if (!graceful) {
                sendToRenderer('update-status', 'Reconnected! Listening...');
            }
            console.log(`Live session ${entry.id} ${handle ? 'resumed' : 'reconnected'}${graceful ? ' after goAway' : ''}`);
            return true;
        }

        // The handle may have expired or been rejected; the next attempt starts a fresh session.
        if (handle && resumptionHandle === handle) {
            resumptionHandle = null;
        }
    }

    if (graceful) {
        // The old session is still up; its eventual close starts a regular reconnect.
        if (activeEntry && !activeEntry.closed) return false;
        return runReconnect({ graceful: false });
    }

    // Max attempts reached - notify frontend
    console.log('Max reconnection attempts reached');
    sendToRenderer('reconnect-failed', {
        message: "Couldn't reconnect to Gemini Live after 3 tries. Check your network and API key, then start a new session.",
    });
    sessionParams = null;
    clearGapAudio();
    closeTransportLog();
    return false;
}

function killExistingSystemAudioDump() {
    return new Promise(resolve => {
        console.log('Checking for existing SystemAudioDump processes...');

        // Kill any existing SystemAudioDump processes
        const killProc = spawn('pkill', ['-f', 'SystemAudioDump'], {
            stdio: 'ignore',
        });

        killProc.on('close', code => {
            if (code === 0) {
                console.log('Killed existing SystemAudioDump processes');
            } else {
                console.log('No existing SystemAudioDump processes found');
            }
            resolve();
        });

        killProc.on('error', err => {
            console.log('Error checking for existing processes (this is normal):', err.message);
            resolve();
        });

        // Timeout after 2 seconds
        setTimeout(() => {
            killProc.kill();
            resolve();
        }, 2000);
    });
}

async function startMacOSAudioCapture(geminiSessionRef) {
    if (process.platform !== 'darwin') return false;

    // Kill any existing SystemAudioDump processes first
    await killExistingSystemAudioDump();

    console.log('Starting macOS audio capture with SystemAudioDump...');

    const { app } = require('electron');
    const path = require('path');

    let systemAudioPath;
    if (app.isPackaged) {
        systemAudioPath = path.join(process.resourcesPath, 'SystemAudioDump');
    } else {
        systemAudioPath = path.join(__dirname, '../assets', 'SystemAudioDump');
    }

    console.log('SystemAudioDump path:', systemAudioPath);

    const spawnOptions = {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
            ...process.env,
        },
    };

    systemAudioProc = spawn(systemAudioPath, [], spawnOptions);

    if (!systemAudioProc.pid) {
        console.error('Failed to start SystemAudioDump');
        return false;
    }

    console.log('SystemAudioDump started with PID:', systemAudioProc.pid);

    const CHUNK_DURATION = 0.1;
    const SAMPLE_RATE = 24000;
    const BYTES_PER_SAMPLE = 2;
    const CHANNELS = 2;
    const CHUNK_SIZE = SAMPLE_RATE * BYTES_PER_SAMPLE * CHANNELS * CHUNK_DURATION;

    let audioBuffer = Buffer.alloc(0);

    systemAudioProc.stdout.on('data', data => {
        audioBuffer = Buffer.concat([audioBuffer, data]);

        while (audioBuffer.length >= CHUNK_SIZE) {
            const chunk = audioBuffer.slice(0, CHUNK_SIZE);
            audioBuffer = audioBuffer.slice(CHUNK_SIZE);

            const monoChunk = CHANNELS === 2 ? convertStereoToMono(chunk) : chunk;
            callRecorder.writePcm('system', monoChunk, SAMPLE_RATE);

            sendAudioToGemini(monoChunk.toString('base64'), geminiSessionRef);

            if (process.env.DEBUG_AUDIO) {
                console.log(`Processed audio chunk: ${chunk.length} bytes`);
                saveDebugAudio(monoChunk, 'system_audio');
            }
        }

        const maxBufferSize = SAMPLE_RATE * BYTES_PER_SAMPLE * 1;
        if (audioBuffer.length > maxBufferSize) {
            audioBuffer = audioBuffer.slice(-maxBufferSize);
        }
    });

    systemAudioProc.stderr.on('data', data => {
        console.error('SystemAudioDump stderr:', data.toString());
    });

    systemAudioProc.on('close', code => {
        console.log('SystemAudioDump process closed with code:', code);
        systemAudioProc = null;
    });

    systemAudioProc.on('error', err => {
        console.error('SystemAudioDump process error:', err);
        systemAudioProc = null;
    });

    return true;
}

function convertStereoToMono(stereoBuffer) {
    const samples = stereoBuffer.length / 4;
    const monoBuffer = Buffer.alloc(samples * 2);

    for (let i = 0; i < samples; i++) {
        const leftSample = stereoBuffer.readInt16LE(i * 4);
        monoBuffer.writeInt16LE(leftSample, i * 2);
    }

    return monoBuffer;
}

function stopMacOSAudioCapture() {
    if (systemAudioProc) {
        console.log('Stopping SystemAudioDump...');
        systemAudioProc.kill('SIGTERM');
        systemAudioProc = null;
    }
}

async function sendAudioToGemini(base64Data, geminiSessionRef) {
    try {
        sendLiveAudio(geminiSessionRef, base64Data, 'audio/pcm;rate=24000');
    } catch (error) {
        console.error('Error sending audio to Gemini:', error);
    }
}

async function sendImageToGeminiHttp(base64Data, prompt) {
    // Screenshot fallback model (used only without a DeepSeek key)
    const model = getAvailableModel();

    const apiKey = getApiKey();
    if (!apiKey) {
        return { success: false, error: 'No API key configured' };
    }

    try {
        const ai = new GoogleGenAI({ apiKey: apiKey });

        const contents = [
            {
                inlineData: {
                    mimeType: 'image/jpeg',
                    data: base64Data,
                },
            },
            { text: prompt },
        ];

        console.log(`Sending image to ${model} (streaming)...`);
        const response = await ai.models.generateContentStream({
            model: model,
            contents: contents,
        });

        // Stream the response
        let fullText = '';
        let isFirst = true;
        for await (const chunk of response) {
            const chunkText = chunk.text;
            if (chunkText) {
                fullText += chunkText;
                // Send to renderer - new response for first chunk, update for subsequent
                sendToRenderer(isFirst ? 'new-response' : 'update-response', fullText);
                isFirst = false;
            }
        }

        console.log(`Image response completed from ${model}`);

        // Save screen analysis to history
        saveScreenAnalysis(prompt, fullText, model);

        return { success: true, text: fullText, model: model };
    } catch (error) {
        console.error('Error sending image to Gemini HTTP:', error);
        return { success: false, error: error.message };
    }
}

function setupGeminiIpcHandlers(geminiSessionRef) {
    // Store the geminiSessionRef globally for reconnection access
    global.geminiSessionRef = geminiSessionRef;

    ipcMain.handle('initialize-gemini', async (event, apiKey, customPrompt, profile = 'interview', language = 'en-US') => {
        const session = await initializeGeminiSession(apiKey, customPrompt, profile, language);
        if (session) {
            geminiSessionRef.current = session;
            return true;
        }
        return false;
    });

    ipcMain.handle('send-audio-content', async (event, { data, mimeType }) => {
        callRecorder.write('system', data, mimeType);
        if (typeof data !== 'string') return { success: false, error: 'Invalid audio data' };
        try {
            if (!sendLiveAudio(geminiSessionRef, data, typeof mimeType === 'string' ? mimeType : 'audio/pcm;rate=24000')) {
                return { success: false, error: 'No active Gemini session' };
            }
            return { success: true };
        } catch (error) {
            console.error('Error sending system audio:', error);
            return { success: false, error: error.message };
        }
    });

    // Handle microphone audio on a separate channel
    ipcMain.handle('send-mic-audio-content', async (event, { data, mimeType }) => {
        callRecorder.write('mic', data, mimeType);
        if (typeof data !== 'string') return { success: false, error: 'Invalid audio data' };
        try {
            if (!sendLiveAudio(geminiSessionRef, data, typeof mimeType === 'string' ? mimeType : 'audio/pcm;rate=24000')) {
                return { success: false, error: 'No active Gemini session' };
            }
            return { success: true };
        } catch (error) {
            console.error('Error sending mic audio:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('send-image-content', async (event, { data, prompt }) => {
        try {
            if (!data || typeof data !== 'string') {
                console.error('Invalid image data received');
                return { success: false, error: 'Invalid image data' };
            }

            const buffer = Buffer.from(data, 'base64');

            if (buffer.length < 1000) {
                console.error(`Image buffer too small: ${buffer.length} bytes`);
                return { success: false, error: 'Image buffer too small' };
            }

            process.stdout.write('!');

            // The screenshot prompt is a Speed & Answers setting unless the caller passes its own.
            const finalPrompt = typeof prompt === 'string' && prompt.trim() ? prompt.trim() : getConfig().screenshotPrompt;
            const result = useDeepSeek() ? await sendImageToDeepSeek(data, finalPrompt) : await sendImageToGeminiHttp(data, finalPrompt);
            return result;
        } catch (error) {
            console.error('Error sending image:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('send-text-message', async (event, text) => {
        if (!text || typeof text !== 'string' || text.trim().length === 0) {
            return { success: false, error: 'Invalid text message' };
        }

        // When DeepSeek answers, only DeepSeek gets the text; sending it to Gemini Live too would start a wasted turn.
        if (useDeepSeek()) {
            console.log('Sending text message to DeepSeek');
            sendToDeepSeek(text.trim());
            return { success: true };
        }

        if (!geminiSessionRef.current) return { success: false, error: 'No active Gemini session' };

        try {
            console.log('Sending text message:', text);
            await geminiSessionRef.current.sendRealtimeInput({ text: text.trim() });
            return { success: true };
        } catch (error) {
            console.error('Error sending text:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('get-pending-transcription', async () => pendingTranscription);

    // Manual "send now": answers everything heard since the last manual send, regardless of Gemini's turn detection.
    ipcMain.handle('send-pending-transcription', async () => {
        const transcription = pendingTranscription.trim();
        if (!transcription) {
            return { success: false, error: 'Nothing transcribed yet' };
        }
        if (!useDeepSeek()) {
            return { success: false, error: hasDeepSeekKey() ? 'Answer now needs DeepSeek as the answer engine' : 'DS_API_KEY is not set in .env' };
        }

        pendingTranscription = '';
        sendToRenderer('pending-transcription', '');
        answerPipeline.answerNow(transcription);
        return { success: true };
    });

    ipcMain.handle('clear-pending-transcription', async () => {
        pendingTranscription = '';
        sendToRenderer('pending-transcription', '');
        return { success: true };
    });

    ipcMain.handle('start-macos-audio', async event => {
        if (process.platform !== 'darwin') {
            return {
                success: false,
                error: 'macOS audio capture only available on macOS',
            };
        }

        try {
            const success = await startMacOSAudioCapture(geminiSessionRef);
            return { success };
        } catch (error) {
            console.error('Error starting macOS audio capture:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('stop-macos-audio', async event => {
        try {
            stopMacOSAudioCapture();
            return { success: true };
        } catch (error) {
            console.error('Error stopping macOS audio capture:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('close-session', async event => {
        try {
            stopMacOSAudioCapture();
            if (currentSessionId) answerPipeline.flush();
            callRecorder.stop();

            // Set flag to prevent reconnection attempts; bumping the epoch aborts any reconnect in flight.
            isUserClosing = true;
            sessionParams = null;
            sessionEpoch++;
            resumptionHandle = null;
            clearGapAudio();

            // Cleanup session; its onclose closes the transport log.
            const entry = activeEntry;
            geminiSessionRef.current = null;
            if (entry && !entry.closed) {
                entry.session.close();
            } else {
                activeEntry = null;
                isUserClosing = false;
                closeTransportLog();
            }

            return { success: true };
        } catch (error) {
            console.error('Error closing session:', error);
            return { success: false, error: error.message };
        }
    });

    // Conversation history IPC handlers
    ipcMain.handle('get-current-session', async event => {
        try {
            return { success: true, data: getCurrentSessionData() };
        } catch (error) {
            console.error('Error getting current session:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('start-new-session', async event => {
        try {
            initializeNewSession();
            return { success: true, sessionId: currentSessionId };
        } catch (error) {
            console.error('Error starting new session:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('update-google-search-setting', async (event, enabled) => {
        try {
            console.log('Google Search setting updated to:', enabled);
            // The setting is already saved in localStorage by the renderer
            // This is just for logging/confirmation
            return { success: true };
        } catch (error) {
            console.error('Error updating Google Search setting:', error);
            return { success: false, error: error.message };
        }
    });
}

module.exports = {
    initializeGeminiSession,
    getEnabledTools,
    getStoredSetting,
    sendToRenderer,
    initializeNewSession,
    saveConversationTurn,
    getCurrentSessionData,
    killExistingSystemAudioDump,
    startMacOSAudioCapture,
    convertStereoToMono,
    stopMacOSAudioCapture,
    sendAudioToGemini,
    sendImageToGeminiHttp,
    sendToDeepSeek,
    setupGeminiIpcHandlers,
    formatSpeakerResults,
    setSpeechStartHook,
    stopCallRecording: () => callRecorder.stop(),
};
