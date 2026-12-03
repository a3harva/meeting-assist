const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-assist-settings-'));
process.env.HOME = tempRoot;
process.env.MEETING_ASSIST_DATA_DIR = path.join(tempRoot, 'data');

const settings = require('../src/settings');
const storage = require('../src/storage');
const { getLiveAnswerSystemPrompt } = require('../src/utils/prompts');

const { SPEED_PRESETS, applySettingChange, settingDefaults } = settings;

test('defaults start on Balanced with a 200 ms pause', () => {
    const d = settingDefaults();
    assert.equal(d.speedPreset, 'balanced');
    assert.equal(d.vadSilenceMs, 200);
    assert.deepEqual(SPEED_PRESETS.balanced, { vadSilenceMs: 200, endOfSpeechSensitivity: 'high', answerLength: 'short', deepseekThinking: false });
});

test('choosing a preset fills in its values', () => {
    let c = settingDefaults();
    c = applySettingChange(c, 'speedPreset', 'careful');
    assert.equal(c.speedPreset, 'careful');
    assert.equal(c.vadSilenceMs, 400);
    assert.equal(c.endOfSpeechSensitivity, 'low');
    assert.equal(c.answerLength, 'medium');
    c = applySettingChange(c, 'speedPreset', 'fastest');
    assert.equal(c.vadSilenceMs, 150);
    assert.equal(c.answerLength, 'short');
});

test('changing any preset-controlled value switches to Custom and remembers it', () => {
    for (const [key, value] of [
        ['vadSilenceMs', 350],
        ['endOfSpeechSensitivity', 'low'],
        ['answerLength', 'detailed'],
        ['deepseekThinking', true],
    ]) {
        const c = applySettingChange(settingDefaults(), key, value);
        assert.equal(c.speedPreset, 'custom', key);
        assert.equal(c[key], value, key);
        assert.equal(c.customSpeed[key], value, key);
    }
});

test('Custom restores its own values after trying a preset', () => {
    let c = applySettingChange(settingDefaults(), 'vadSilenceMs', 600);
    c = applySettingChange(c, 'answerLength', 'medium');
    c = applySettingChange(c, 'speedPreset', 'fastest');
    assert.equal(c.vadSilenceMs, 150);
    c = applySettingChange(c, 'speedPreset', 'custom');
    assert.equal(c.speedPreset, 'custom');
    assert.equal(c.vadSilenceMs, 600);
    assert.equal(c.answerLength, 'medium');
});

test('choosing Custom without saved custom values keeps the current values', () => {
    const c = applySettingChange(applySettingChange(settingDefaults(), 'speedPreset', 'careful'), 'speedPreset', 'custom');
    assert.equal(c.speedPreset, 'custom');
    assert.equal(c.vadSilenceMs, 400);
    assert.deepEqual(c.customSpeed, SPEED_PRESETS.careful);
});

test('settings outside the speed profile do not change the preset', () => {
    const c = applySettingChange(settingDefaults(), 'prewarmConnection', false);
    assert.equal(c.speedPreset, 'balanced');
    assert.equal(c.prewarmConnection, false);
});

test('values are validated and normalized', () => {
    const d = settingDefaults();
    assert.equal(applySettingChange(d, 'vadSilenceMs', '333').vadSilenceMs, 350);
    assert.equal(applySettingChange(d, 'vadSilenceMs', 5).vadSilenceMs, 100);
    assert.equal(applySettingChange(d, 'temperature', '0.73').temperature, 0.7);
    assert.equal(applySettingChange(d, 'contextMinutes', 99).contextMinutes, 10);
    assert.equal(applySettingChange(d, 'screenshotPrompt', '   ').screenshotPrompt, settings.DEFAULT_SCREENSHOT_PROMPT);
    assert.throws(() => applySettingChange(d, 'answerEngine', 'other'), /answerEngine/);
    assert.throws(() => applySettingChange(d, 'prewarmConnection', 'yes'), /prewarmConnection/);
    assert.throws(() => applySettingChange(d, 'speedPreset', 'turbo'), /speedPreset/);
    assert.throws(() => applySettingChange(d, 'deepseekModel', ''), /deepseekModel/);
    assert.throws(() => applySettingChange(d, 'vadSilenceMs', 'fast'), /vadSilenceMs/);
});

test('unknown config keys pass through unchanged', () => {
    const c = applySettingChange(settingDefaults(), 'onboarded', true);
    assert.equal(c.onboarded, true);
    assert.equal(c.speedPreset, 'balanced');
});

test('storage: configs saved before presets move to Balanced (200 ms) once', () => {
    const dir = storage.getDataDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ configVersion: 1, vadSilenceMs: 300, onboarded: true }));
    const c = storage.getConfig();
    assert.equal(c.speedPreset, 'balanced');
    assert.equal(c.vadSilenceMs, 200);
    assert.equal(c.onboarded, true);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
    assert.equal(saved.speedPreset, 'balanced');

    // After that, a user's own choice sticks.
    storage.updateConfig('vadSilenceMs', 500);
    assert.equal(storage.getConfig().vadSilenceMs, 500);
    assert.equal(storage.getConfig().speedPreset, 'custom');
});

test('storage: updateConfig returns the saved config and rejects bad values', () => {
    const saved = storage.updateConfig('speedPreset', 'fastest');
    assert.equal(saved.vadSilenceMs, 150);
    assert.throws(() => storage.updateConfig('temperature', 'hot'), /temperature/);
    assert.equal(storage.getConfig().vadSilenceMs, 150);
});

test('answer length changes the word budget and bullets in the prompt', () => {
    assert.match(getLiveAnswerSystemPrompt('interview', '', { answerLength: 'short' }), /under ~60 words[\s\S]*|Then 2–3 bullets/);
    const medium = getLiveAnswerSystemPrompt('interview', '', { answerLength: 'medium' });
    assert.match(medium, /Then 3–5 bullets/);
    assert.match(medium, /under ~120 words/);
    assert.match(getLiveAnswerSystemPrompt('sales', '', { answerLength: 'detailed' }), /up to 6 short bullets/);
    assert.doesNotMatch(getLiveAnswerSystemPrompt('meeting', ''), /\{bullets\}/);
});

test('storage: setConfig applies an explicit preset last', () => {
    storage.setConfig({ speedPreset: 'careful', vadSilenceMs: 150, layout: 'compact' });
    const c = storage.getConfig();
    assert.equal(c.speedPreset, 'careful');
    assert.equal(c.vadSilenceMs, 400);
    assert.equal(c.layout, 'compact');
    storage.setConfig({ vadSilenceMs: 300 });
    assert.equal(storage.getConfig().speedPreset, 'custom');
});
