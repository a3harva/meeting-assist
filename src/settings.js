// Speed & answer settings: schema, validation and speed presets.
// Runs in the main process; every change from the renderer goes through applySettingChange(), so values are
// validated here and the preset logic lives in one place.
//
// Presets: choosing Fastest / Balanced / Careful writes that preset's values. Changing any preset-controlled
// value switches the preset to "custom" and remembers the values in customSpeed; choosing "custom" again
// restores them.

const DEFAULT_SCREENSHOT_PROMPT = `Answer what is on this screen, completely and directly.
- Coding problem: the approach in a few bullets, then the complete code, then anything else I need to know.
- Multiple-choice question: the correct option first, then a one-line reason.
- Anything else: the direct answer first, then the key details.`;

// Values each preset sets. Keys listed here are the "preset-controlled" settings.
const SPEED_PRESETS = {
    fastest: { vadSilenceMs: 150, endOfSpeechSensitivity: 'high', answerLength: 'short', deepseekThinking: false },
    balanced: { vadSilenceMs: 200, endOfSpeechSensitivity: 'high', answerLength: 'short', deepseekThinking: false },
    careful: { vadSilenceMs: 400, endOfSpeechSensitivity: 'low', answerLength: 'medium', deepseekThinking: false },
};
const PRESET_KEYS = Object.keys(SPEED_PRESETS.balanced);
const DEFAULT_PRESET = 'balanced';

const oneOf = values => value => {
    if (!values.includes(value)) throw new Error(`must be one of: ${values.join(', ')}`);
    return value;
};
const bool = value => {
    if (typeof value !== 'boolean') throw new Error('must be true or false');
    return value;
};
const intRange =
    (min, max, step = 1) =>
    value => {
        const n = Number(value);
        if (value === '' || value === null || !Number.isFinite(n)) throw new Error('must be a number');
        return Math.min(max, Math.max(min, Math.round(n / step) * step));
    };
const numRange = (min, max, decimals) => value => {
    const n = Number(value);
    if (value === '' || value === null || !Number.isFinite(n)) throw new Error('must be a number');
    return Number(Math.min(max, Math.max(min, n)).toFixed(decimals));
};
const text = (maxLength, fallback) => value => {
    if (typeof value !== 'string') throw new Error('must be text');
    const trimmed = value.trim();
    if (trimmed.length > maxLength) throw new Error(`must be at most ${maxLength} characters`);
    if (!trimmed) {
        if (fallback === undefined) throw new Error('must not be empty');
        return fallback;
    }
    return trimmed;
};

// Every configurable speed & answer setting: default and validator.
const SETTINGS = {
    speedPreset: { default: DEFAULT_PRESET, validate: oneOf([...Object.keys(SPEED_PRESETS), 'custom']) },
    vadSilenceMs: { default: SPEED_PRESETS[DEFAULT_PRESET].vadSilenceMs, validate: intRange(100, 2000, 50) },
    endOfSpeechSensitivity: { default: SPEED_PRESETS[DEFAULT_PRESET].endOfSpeechSensitivity, validate: oneOf(['high', 'low']) },
    answerLength: { default: SPEED_PRESETS[DEFAULT_PRESET].answerLength, validate: oneOf(['short', 'medium', 'detailed']) },
    deepseekThinking: { default: SPEED_PRESETS[DEFAULT_PRESET].deepseekThinking, validate: bool },
    prewarmConnection: { default: true, validate: bool },
    stayQuietOnFiller: { default: true, validate: bool },
    answerEngine: { default: 'deepseek', validate: oneOf(['deepseek', 'gemini']) },
    saveCallAudio: { default: true, validate: bool },
    contextMinutes: { default: 4, validate: intRange(1, 10) },
    previousAnswers: { default: 3, validate: intRange(0, 5) },
    temperature: { default: 0.4, validate: numRange(0, 1, 1) },
    geminiFallback: { default: true, validate: bool },
    firstTokenTimeoutSec: { default: 6, validate: intRange(2, 20) },
    screenshotPrompt: { default: DEFAULT_SCREENSHOT_PROMPT, validate: text(2000, DEFAULT_SCREENSHOT_PROMPT) },
    geminiLiveModel: { default: 'gemini-4-live', validate: text(100) },
    deepseekModel: { default: 'deepseek-flash', validate: text(100) },
};

function settingDefaults() {
    const defaults = {};
    for (const [key, spec] of Object.entries(SETTINGS)) defaults[key] = spec.default;
    defaults.customSpeed = null;
    return defaults;
}

function validateSetting(key, value) {
    const spec = SETTINGS[key];
    if (!spec) throw new Error(`Unknown setting: ${key}`);
    try {
        return spec.validate(value);
    } catch (error) {
        throw new Error(`Invalid value for ${key}: ${error.message}`);
    }
}

function pickPresetValues(config) {
    const values = {};
    for (const key of PRESET_KEYS) values[key] = config[key];
    return values;
}

// Returns a new config with the change applied (validation + preset rules). Unknown keys pass through, so
// other config values (onboarding, layout, ...) keep working.
function applySettingChange(config, key, value) {
    const next = { ...config };
    if (!SETTINGS[key]) {
        next[key] = value;
        return next;
    }

    const clean = validateSetting(key, value);
    if (key === 'speedPreset') {
        next.speedPreset = clean;
        const values = clean === 'custom' ? next.customSpeed || pickPresetValues(next) : SPEED_PRESETS[clean];
        Object.assign(next, values);
        if (clean === 'custom') next.customSpeed = pickPresetValues(next);
        return next;
    }

    next[key] = clean;
    if (PRESET_KEYS.includes(key)) {
        next.speedPreset = 'custom';
        next.customSpeed = pickPresetValues(next);
    }
    return next;
}

// Configs saved before presets existed: start on Balanced (which also moves the pause to 200 ms).
function migrateSpeedSettings(saved, config) {
    if (saved.speedPreset) return false;
    Object.assign(config, SPEED_PRESETS[DEFAULT_PRESET], { speedPreset: DEFAULT_PRESET });
    return true;
}

module.exports = {
    SETTINGS,
    SPEED_PRESETS,
    PRESET_KEYS,
    DEFAULT_PRESET,
    DEFAULT_SCREENSHOT_PROMPT,
    settingDefaults,
    validateSetting,
    applySettingChange,
    migrateSpeedSettings,
};
