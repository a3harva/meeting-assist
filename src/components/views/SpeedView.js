import { html, css, LitElement } from '../../assets/lit-core-2.7.4.min.js';
import { unifiedPageStyles } from './sharedPageStyles.js';

// "Speed & Answers": every setting that trades speed for care, on one page.
// The main process (src/settings.js) validates each change and applies the preset rules: picking a preset fills in
// its values, and changing any of those values switches the preset to Custom. This view only displays the saved
// config it gets back.

const PRESET_INFO = [
    { id: 'fastest', label: 'Fastest', description: 'Answers as soon as possible. Long questions get split more often.' },
    { id: 'balanced', label: 'Balanced', description: 'Fast answers with few split questions. Recommended.' },
    { id: 'careful', label: 'Careful', description: 'Waits longer for slow speakers and gives fuller answers.' },
    { id: 'custom', label: 'Custom', description: 'Your own values. Changing any value below selects Custom.' },
];

const SENSITIVITY_LABELS = { high: 'High', low: 'Low' };
const LENGTH_LABELS = { short: 'Short', medium: 'Medium', detailed: 'Detailed' };

export class SpeedView extends LitElement {
    static styles = [
        unifiedPageStyles,
        css`
            .preset-grid {
                display: grid;
                grid-template-columns: repeat(4, minmax(0, 1fr));
                gap: var(--space-sm);
            }

            @media (max-width: 720px) {
                .preset-grid {
                    grid-template-columns: repeat(2, minmax(0, 1fr));
                }
            }

            .preset {
                display: flex;
                flex-direction: column;
                gap: 6px;
                text-align: left;
                padding: var(--space-sm) var(--space-md);
                border: 1px solid var(--border);
                border-radius: var(--radius-sm);
                background: var(--bg-elevated);
                color: var(--text-primary);
                cursor: pointer;
                font: inherit;
                transition:
                    border-color var(--transition),
                    box-shadow var(--transition);
            }

            .preset:hover {
                border-color: var(--border-strong);
            }

            .preset.active {
                border-color: var(--accent);
                box-shadow: 0 0 0 1px var(--accent);
            }

            .preset * {
                cursor: pointer;
            }

            .preset-name {
                font-size: var(--font-size-sm);
                font-weight: var(--font-weight-semibold);
                display: flex;
                align-items: center;
                gap: 8px;
                width: 100%;
            }

            .preset-check {
                margin-left: auto;
                font-size: var(--font-size-xs);
                font-weight: normal;
                color: var(--text-secondary);
            }

            .preset-values {
                font-family: var(--font-mono);
                font-size: var(--font-size-xs);
                color: var(--text-secondary);
            }

            .preset-description {
                font-size: var(--font-size-xs);
                color: var(--text-muted);
                line-height: 1.35;
            }

            .field-text {
                display: flex;
                flex-direction: column;
                gap: 2px;
                min-width: 0;
            }

            .tag {
                display: inline-block;
                margin-left: 6px;
                padding: 0 6px;
                border: 1px solid var(--border);
                border-radius: 999px;
                font-size: 10px;
                color: var(--text-muted);
                vertical-align: 1px;
            }

            .switch {
                position: relative;
                width: 34px;
                height: 20px;
                flex-shrink: 0;
            }

            .switch input {
                position: absolute;
                inset: 0;
                opacity: 0;
                margin: 0;
                cursor: pointer;
            }

            .switch-track {
                position: absolute;
                inset: 0;
                border-radius: 999px;
                background: var(--bg-elevated);
                border: 1px solid var(--border-strong);
                transition:
                    background var(--transition),
                    border-color var(--transition);
                pointer-events: none;
            }

            .switch-track::after {
                content: '';
                position: absolute;
                top: 3px;
                left: 3px;
                width: 12px;
                height: 12px;
                border-radius: 50%;
                background: var(--text-muted);
                transition:
                    transform var(--transition),
                    background var(--transition);
            }

            .switch input:checked + .switch-track {
                background: var(--accent);
                border-color: var(--accent);
            }

            .switch input:checked + .switch-track::after {
                background: var(--bg-app);
            }

            .switch input:checked + .switch-track::after {
                transform: translateX(14px);
            }

            .switch input:focus-visible + .switch-track {
                box-shadow: 0 0 0 2px var(--accent);
            }

            .range-wrap {
                display: flex;
                align-items: center;
                gap: var(--space-sm);
                width: 200px;
            }

            .range-wrap input {
                flex: 1;
                accent-color: var(--accent);
            }

            .range-value {
                font-family: var(--font-mono);
                font-size: var(--font-size-xs);
                color: var(--text-secondary);
                min-width: 28px;
                text-align: right;
            }

            .prompt-actions {
                display: flex;
                justify-content: flex-end;
                margin-top: var(--space-xs);
            }

            .text-button {
                background: none;
                border: 1px solid var(--border);
                border-radius: var(--radius-sm);
                color: var(--text-secondary);
                font: inherit;
                font-size: var(--font-size-xs);
                padding: 4px 10px;
                cursor: pointer;
            }

            .text-button:hover {
                border-color: var(--border-strong);
                color: var(--text-primary);
            }

            .error-banner {
                border: 1px solid var(--danger);
                border-radius: var(--radius-sm);
                color: var(--danger);
                font-size: var(--font-size-xs);
                padding: 8px 12px;
            }

            .note {
                color: var(--text-muted);
                font-size: var(--font-size-xs);
            }
        `,
    ];

    static properties = {
        _config: { state: true },
        _presets: { state: true },
        _error: { state: true },
    };

    constructor() {
        super();
        this._config = null;
        this._presets = {};
        this._error = '';
        this._load();
    }

    async _load() {
        try {
            const [config, presetData] = await Promise.all([meetingAssist.storage.getConfig(), meetingAssist.storage.getSpeedPresets()]);
            this._config = config;
            this._presets = presetData.presets || {};
        } catch (error) {
            this._error = `Could not load settings: ${error.message}`;
        }
    }

    // Saves one setting; the main process returns the full saved config (including any preset switch).
    async _set(key, value) {
        try {
            const result = await meetingAssist.storage.updateConfig(key, value);
            if (result && result.success) {
                this._config = result.data;
                this._error = '';
            } else {
                this._error = (result && result.error) || 'Could not save the setting';
                this._config = await meetingAssist.storage.getConfig();
            }
        } catch (error) {
            this._error = error.message;
        }
    }

    _presetSummary(id) {
        const values = id === 'custom' ? this._config.customSpeed || this._config : this._presets[id];
        if (!values) return '';
        const thinking = values.deepseekThinking ? ' · thinking' : '';
        return `${values.vadSilenceMs} ms · ${SENSITIVITY_LABELS[values.endOfSpeechSensitivity] || ''} · ${LENGTH_LABELS[values.answerLength] || ''}${thinking}`;
    }

    _renderPresets() {
        const active = this._config.speedPreset;
        return html`
            <section class="surface">
                <div class="surface-title">Speed profile</div>
                <div class="surface-subtitle">Pick a preset to fill in the four speed settings below. Changing any of them selects Custom.</div>
                <div class="preset-grid" role="radiogroup" aria-label="Speed profile">
                    ${PRESET_INFO.map(
                        preset => html`
                            <button
                                class="preset ${active === preset.id ? 'active' : ''}"
                                role="radio"
                                aria-checked=${active === preset.id ? 'true' : 'false'}
                                data-preset=${preset.id}
                                @click=${() => this._set('speedPreset', preset.id)}
                            >
                                <span class="preset-name">
                                    ${preset.label} ${active === preset.id ? html`<span class="preset-check">Selected</span>` : ''}
                                </span>
                                <span class="preset-values">${this._presetSummary(preset.id)}</span>
                                <span class="preset-description">${preset.description}</span>
                            </button>
                        `
                    )}
                </div>
            </section>
        `;
    }

    _field(label, help, control, { nextSession = false } = {}) {
        return html`
            <div class="form-group">
                <div class="field-text">
                    <label class="form-label">${label}${nextSession ? html`<span class="tag">next session</span>` : ''}</label>
                    ${help ? html`<div class="form-help">${help}</div>` : ''}
                </div>
                ${control}
            </div>
        `;
    }

    _switch(key, label) {
        return html`
            <label class="switch">
                <input type="checkbox" aria-label=${label} .checked=${Boolean(this._config[key])} @change=${e => this._set(key, e.target.checked)} />
                <span class="switch-track"></span>
            </label>
        `;
    }

    _select(key, options, label) {
        return html`
            <select class="control" aria-label=${label} @change=${e => this._set(key, options.find(o => String(o.value) === e.target.value).value)}>
                ${options.map(o => html`<option value=${String(o.value)} ?selected=${this._config[key] === o.value}>${o.label}</option>`)}
            </select>
        `;
    }

    _renderSpeed() {
        const c = this._config;
        return html`
            <section class="surface">
                <div class="surface-title">Speed</div>
                <div class="surface-subtitle">Set by the speed profile above.</div>
                <div class="form-grid">
                    ${this._field(
                        'Pause before answering',
                        'Silence that ends a question. Lower is faster; a question split by a pause is still answered as one.',
                        html`<input
                            class="control"
                            type="number"
                            aria-label="Pause before answering in milliseconds"
                            min="100"
                            max="2000"
                            step="50"
                            .value=${String(c.vadSilenceMs)}
                            @change=${e => this._set('vadSilenceMs', e.target.value)}
                        />`,
                        { nextSession: true }
                    )}
                    ${this._field(
                        'End-of-speech sensitivity',
                        'High ends a turn on shorter pauses. Low waits longer for slow speakers.',
                        this._select(
                            'endOfSpeechSensitivity',
                            [
                                { value: 'high', label: 'High (faster)' },
                                { value: 'low', label: 'Low (more patient)' },
                            ],
                            'End-of-speech sensitivity'
                        ),
                        { nextSession: true }
                    )}
                    ${this._field(
                        'Answer length',
                        'Shorter answers finish sooner.',
                        this._select(
                            'answerLength',
                            [
                                { value: 'short', label: 'Short (~60 words)' },
                                { value: 'medium', label: 'Medium (~120 words)' },
                                { value: 'detailed', label: 'Detailed (~250 words)' },
                            ],
                            'Answer length'
                        ),
                        { nextSession: true }
                    )}
                    ${this._field(
                        'DeepSeek thinking',
                        'More careful answers, but adds about 1–3 s before the first word.',
                        this._switch('deepseekThinking', 'DeepSeek thinking')
                    )}
                </div>
            </section>
        `;
    }

    _renderAnswers() {
        const c = this._config;
        const range = (from, to, unit) => Array.from({ length: to - from + 1 }, (_, i) => ({ value: from + i, label: `${from + i}${unit}` }));
        return html`
            <section class="surface">
                <div class="surface-title">Answers</div>
                <div class="surface-subtitle">Not part of the speed profile.</div>
                <div class="form-grid">
                    ${this._field(
                        'Answer engine',
                        'DeepSeek writes answers (needs DS_API_KEY). Gemini Live answers by voice instead.',
                        this._select(
                            'answerEngine',
                            [
                                { value: 'deepseek', label: 'DeepSeek' },
                                { value: 'gemini', label: 'Gemini Live (voice)' },
                            ],
                            'Answer engine'
                        ),
                        { nextSession: true }
                    )}
                    ${this._field(
                        'Stay quiet on filler and your own voice',
                        'Off: every transcript fragment gets an answer.',
                        this._switch('stayQuietOnFiller', 'Stay quiet on filler and your own voice')
                    )}
                    ${this._field(
                        'Pre-warm the connection',
                        'Opens the DeepSeek connection when someone starts speaking.',
                        this._switch('prewarmConnection', 'Pre-warm the connection')
                    )}
                    ${this._field(
                        'Fall back to Gemini when DeepSeek fails',
                        'Uses gemini-3.5-flash-lite after one failed retry.',
                        this._switch('geminiFallback', 'Fall back to Gemini when DeepSeek fails')
                    )}
                    ${this._field(
                        'Conversation context',
                        'How much of the call is sent with each question.',
                        this._select('contextMinutes', range(1, 10, ' min'), 'Conversation context')
                    )}
                    ${this._field(
                        'Previous answers included',
                        'Helps keep follow-up answers consistent.',
                        this._select('previousAnswers', range(0, 5, ''), 'Previous answers included')
                    )}
                    ${this._field(
                        'Temperature',
                        'Lower is more consistent, higher more varied.',
                        html`<div class="range-wrap">
                            <input
                                type="range"
                                aria-label="Temperature"
                                min="0"
                                max="1"
                                step="0.1"
                                .value=${String(c.temperature)}
                                @change=${e => this._set('temperature', e.target.value)}
                            />
                            <span class="range-value">${Number(c.temperature).toFixed(1)}</span>
                        </div>`
                    )}
                    ${this._field(
                        'First-word timeout',
                        'After this, the answer is retried or sent to the fallback.',
                        this._select('firstTokenTimeoutSec', range(2, 20, ' s'), 'First-word timeout')
                    )}
                </div>
            </section>
        `;
    }

    _renderModels() {
        const c = this._config;
        const textInput = (key, label) => html`
            <input class="control" type="text" aria-label=${label} .value=${c[key]} @change=${e => this._set(key, e.target.value)} />
        `;
        return html`
            <section class="surface">
                <div class="surface-title">Models</div>
                <div class="form-grid">
                    ${this._field('Gemini Live model', 'Transcribes the call.', textInput('geminiLiveModel', 'Gemini Live model'), { nextSession: true })}
                    ${this._field('DeepSeek model', 'Writes the answers.', textInput('deepseekModel', 'DeepSeek model'))}
                </div>
            </section>
        `;
    }

    _renderScreenshots() {
        return html`
            <section class="surface">
                <div class="surface-title">Screenshots</div>
                <div class="surface-subtitle">Instruction sent with every screenshot.</div>
                <textarea
                    class="control"
                    aria-label="Screenshot prompt"
                    .value=${this._config.screenshotPrompt}
                    @change=${e => this._set('screenshotPrompt', e.target.value)}
                ></textarea>
                <div class="prompt-actions">
                    <button class="text-button" @click=${() => this._set('screenshotPrompt', '')}>Reset to default</button>
                </div>
            </section>
        `;
    }

    _renderRecording() {
        return html`
            <section class="surface">
                <div class="surface-title">Recording</div>
                <div class="form-grid">
                    ${this._field(
                        'Save call audio',
                        'WAV files in data/recordings, one per session.',
                        this._switch('saveCallAudio', 'Save call audio'),
                        { nextSession: true }
                    )}
                </div>
            </section>
        `;
    }

    render() {
        if (!this._config) {
            return html`<div class="unified-page">
                <div class="unified-wrap"><div class="page-title">Speed & Answers</div></div>
            </div>`;
        }
        return html`
            <div class="unified-page">
                <div class="unified-wrap">
                    <div>
                        <div class="page-title">Speed & Answers</div>
                        <div class="page-subtitle">How fast the app answers and how it answers. Saved as you change them.</div>
                    </div>
                    ${this._error ? html`<div class="error-banner" role="alert">${this._error}</div>` : ''} ${this._renderPresets()}
                    ${this._renderSpeed()} ${this._renderAnswers()} ${this._renderModels()} ${this._renderScreenshots()} ${this._renderRecording()}
                    <div class="note">Settings marked "next session" apply when you next press Start Session. The rest apply to the next answer.</div>
                </div>
            </div>
        `;
    }
}

customElements.define('speed-view', SpeedView);
