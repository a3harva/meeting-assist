const fs = require('fs');
const path = require('path');
const os = require('os');
const { settingDefaults, applySettingChange, migrateSpeedSettings, PRESET_KEYS } = require('./settings');

const CONFIG_VERSION = 1;

// Default values
// Speed & answer settings (models, pause, presets, ...) are defined in settings.js.
const DEFAULT_CONFIG = {
    configVersion: CONFIG_VERSION,
    onboarded: false,
    layout: 'normal',
    ...settingDefaults(),
};

const DEFAULT_CREDENTIALS = {
    apiKey: '',
};

const DEFAULT_PREFERENCES = {
    customPrompt: '',
    selectedProfile: 'interview',
    selectedLanguage: 'en-US',
    selectedScreenshotInterval: '5',
    selectedImageQuality: 'medium',
    advancedMode: false,
    audioMode: 'speaker_only',
    fontSize: 'medium',
    backgroundTransparency: 0.8,
    googleSearchEnabled: false,
};

const DEFAULT_KEYBINDS = null; // null means use system defaults

const REPO_ROOT = path.resolve(__dirname, '..');

// Per-OS application data folder (used by the packaged app).
function osAppDataDir(name) {
    const platform = os.platform();
    if (platform === 'win32') return path.join(os.homedir(), 'AppData', 'Roaming', name);
    if (platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', name);
    return path.join(os.homedir(), '.config', name);
}

// One folder holds everything the app saves: settings, keys, call history and transcripts, session logs,
// call recordings, app logs and Chromium state. See "Data folder" in AGENTS.md for the layout.
// - MEETING_ASSIST_DATA_DIR overrides the location.
// - Running from source: <repo>/data (gitignored), so agents working in the repo can read it.
// - Packaged app: the OS application data folder.
function getConfigDir() {
    if (process.env.MEETING_ASSIST_DATA_DIR) return path.resolve(process.env.MEETING_ASSIST_DATA_DIR);
    if (!__dirname.includes('.asar')) return path.join(REPO_ROOT, 'data');
    return osAppDataDir('Meeting Assist');
}

// Entries inside the data folder that the app owns (used by "Delete all data"), including files written by earlier versions.
const DATA_ENTRIES = [
    'config.json',
    'credentials.json',
    'credentials.encrypted.json',
    'preferences.json',
    'keybinds.json',
    'limits.json',
    'updatePreferences.json',
    'history',
    'logs',
    'recordings',
    'electron',
    'debug-audio',
];

// File paths
function getConfigPath() {
    return path.join(getConfigDir(), 'config.json');
}

function getCredentialsPath() {
    return path.join(getConfigDir(), 'credentials.json');
}

function getPreferencesPath() {
    return path.join(getConfigDir(), 'preferences.json');
}

function getKeybindsPath() {
    return path.join(getConfigDir(), 'keybinds.json');
}

function getHistoryDir() {
    return path.join(getConfigDir(), 'history');
}

// Helper to read JSON file safely
function readJsonFile(filePath, defaultValue) {
    try {
        if (fs.existsSync(filePath)) {
            const data = fs.readFileSync(filePath, 'utf8');
            return JSON.parse(data);
        }
    } catch (error) {
        console.warn(`Error reading ${filePath}:`, error.message);
    }
    return defaultValue;
}

// Helper to write JSON file safely
function writeJsonFile(filePath, data) {
    try {
        const dir = path.dirname(filePath);
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }
        fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
        return true;
    } catch (error) {
        console.error(`Error writing ${filePath}:`, error.message);
        return false;
    }
}

// Check if we need to reset (no configVersion or wrong version)
function needsReset() {
    const configPath = getConfigPath();
    if (!fs.existsSync(configPath)) {
        return true;
    }

    try {
        const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        return !config.configVersion || config.configVersion !== CONFIG_VERSION;
    } catch {
        return true;
    }
}

// Reinitialize the settings files. History, logs and recordings are kept: call data is never deleted here.
function resetConfigDir() {
    const configDir = getConfigDir();

    console.log('Resetting settings in', configDir);

    // Create fresh directory structure
    fs.mkdirSync(configDir, { recursive: true });
    fs.mkdirSync(getHistoryDir(), { recursive: true });

    // Initialize with defaults
    writeJsonFile(getConfigPath(), DEFAULT_CONFIG);
    writeJsonFile(getCredentialsPath(), DEFAULT_CREDENTIALS);
    writeJsonFile(getPreferencesPath(), DEFAULT_PREFERENCES);

    console.log('Config directory initialized with defaults');
}

// Initialize storage - call this on app startup
function initializeStorage() {
    if (needsReset()) {
        resetConfigDir();
    } else {
        // Ensure history directory exists
        const historyDir = getHistoryDir();
        if (!fs.existsSync(historyDir)) {
            fs.mkdirSync(historyDir, { recursive: true });
        }
    }
}

// ============ CONFIG ============

// Model IDs that have been retired by the providers. Existing installs keep
// their config across upgrades, so rewrite these instead of leaving the app
// pointed at a model that no longer exists.
const LEGACY_MODEL_IDS = {
    'gemini-3.1-flash-live-preview': 'gemini-4-live',
    'gemini-3.8-live': 'gemini-4-live',
};

const MODEL_CONFIG_KEYS = ['geminiLiveModel'];

function migrateConfigModels(config) {
    let changed = false;

    for (const key of MODEL_CONFIG_KEYS) {
        const replacement = LEGACY_MODEL_IDS[config[key]];
        if (replacement) {
            config[key] = replacement;
            changed = true;
        }
    }

    return changed;
}

function getConfig() {
    const saved = readJsonFile(getConfigPath(), {});
    const config = { ...DEFAULT_CONFIG, ...saved };

    const migratedSpeed = migrateSpeedSettings(saved, config);
    if (migrateConfigModels(config) || migratedSpeed) {
        writeJsonFile(getConfigPath(), { ...config, configVersion: CONFIG_VERSION });
    }

    return config;
}

// Saves several values at once. Order matters for the preset rules: other settings first, then preset-controlled
// values (which select Custom), then an explicit speedPreset, which wins.
function setConfig(config) {
    let updated = getConfig();
    const entries = Object.entries(config || {});
    const rank = ([key]) => (key === 'speedPreset' ? 2 : PRESET_KEYS.includes(key) ? 1 : 0);
    for (const [key, value] of entries.sort((a, b) => rank(a) - rank(b))) updated = applySettingChange(updated, key, value);
    updated.configVersion = CONFIG_VERSION;
    migrateConfigModels(updated);
    return writeJsonFile(getConfigPath(), updated);
}

// Validates speed & answer settings and applies the preset rules (see settings.js). Throws on invalid values.
// Returns the saved config so the UI can show preset changes.
function updateConfig(key, value) {
    const updated = applySettingChange(getConfig(), key, value);
    writeJsonFile(getConfigPath(), updated);
    return updated;
}

// ============ CREDENTIALS ============

function getCredentials() {
    return readJsonFile(getCredentialsPath(), DEFAULT_CREDENTIALS);
}

function setCredentials(credentials) {
    const current = getCredentials();
    const updated = { ...current, ...credentials };
    return writeJsonFile(getCredentialsPath(), updated);
}

// GEMINI_API_KEY from .env wins over a key saved in the settings UI.
function getApiKey() {
    return (process.env.GEMINI_API_KEY || '').trim() || getCredentials().apiKey || '';
}

function setApiKey(apiKey) {
    return setCredentials({ apiKey });
}

function getDeepSeekApiKey() {
    return (process.env.DS_API_KEY || '').trim();
}

// ============ PREFERENCES ============

function getPreferences() {
    const saved = readJsonFile(getPreferencesPath(), {});
    return { ...DEFAULT_PREFERENCES, ...saved };
}

function setPreferences(preferences) {
    const current = getPreferences();
    const updated = { ...current, ...preferences };
    return writeJsonFile(getPreferencesPath(), updated);
}

function updatePreference(key, value) {
    const preferences = getPreferences();
    preferences[key] = value;
    return writeJsonFile(getPreferencesPath(), preferences);
}

// ============ KEYBINDS ============

function getKeybinds() {
    return readJsonFile(getKeybindsPath(), DEFAULT_KEYBINDS);
}

function setKeybinds(keybinds) {
    return writeJsonFile(getKeybindsPath(), keybinds);
}

// Model for the HTTP screenshot fallback (used only when there is no DeepSeek key).
const SCREENSHOT_FALLBACK_MODEL = 'gemini-3.5-flash-lite';

function getAvailableModel() {
    return SCREENSHOT_FALLBACK_MODEL;
}

// ============ HISTORY ============

function getSessionPath(sessionId) {
    return path.join(getHistoryDir(), `${sessionId}.json`);
}

function saveSession(sessionId, data) {
    const sessionPath = getSessionPath(sessionId);

    // Load existing session to preserve metadata
    const existingSession = readJsonFile(sessionPath, null);

    const sessionData = {
        sessionId,
        createdAt: existingSession?.createdAt || parseInt(sessionId),
        lastUpdated: Date.now(),
        // Profile context - set once when session starts
        profile: data.profile || existingSession?.profile || null,
        customPrompt: data.customPrompt || existingSession?.customPrompt || null,
        // Conversation data
        conversationHistory: data.conversationHistory || existingSession?.conversationHistory || [],
        screenAnalysisHistory: data.screenAnalysisHistory || existingSession?.screenAnalysisHistory || [],
    };
    return writeJsonFile(sessionPath, sessionData);
}

function getSession(sessionId) {
    return readJsonFile(getSessionPath(sessionId), null);
}

function getAllSessions() {
    const historyDir = getHistoryDir();

    try {
        if (!fs.existsSync(historyDir)) {
            return [];
        }

        const files = fs
            .readdirSync(historyDir)
            .filter(f => f.endsWith('.json'))
            .sort((a, b) => {
                // Sort by timestamp descending (newest first)
                const tsA = parseInt(a.replace('.json', ''));
                const tsB = parseInt(b.replace('.json', ''));
                return tsB - tsA;
            });

        return files
            .map(file => {
                const sessionId = file.replace('.json', '');
                const data = readJsonFile(path.join(historyDir, file), null);
                if (data) {
                    return {
                        sessionId,
                        createdAt: data.createdAt,
                        lastUpdated: data.lastUpdated,
                        messageCount: data.conversationHistory?.length || 0,
                        screenAnalysisCount: data.screenAnalysisHistory?.length || 0,
                        profile: data.profile || null,
                        customPrompt: data.customPrompt || null,
                    };
                }
                return null;
            })
            .filter(Boolean);
    } catch (error) {
        console.error('Error reading sessions:', error.message);
        return [];
    }
}

function deleteSession(sessionId) {
    const sessionPath = getSessionPath(sessionId);
    try {
        if (fs.existsSync(sessionPath)) {
            fs.unlinkSync(sessionPath);
            return true;
        }
    } catch (error) {
        console.error('Error deleting session:', error.message);
    }
    return false;
}

function deleteAllSessions() {
    const historyDir = getHistoryDir();
    try {
        if (fs.existsSync(historyDir)) {
            const files = fs.readdirSync(historyDir).filter(f => f.endsWith('.json'));
            files.forEach(file => {
                fs.unlinkSync(path.join(historyDir, file));
            });
        }
        return true;
    } catch (error) {
        console.error('Error deleting all sessions:', error.message);
        return false;
    }
}

// ============ CLEAR ALL DATA ============

// "Delete all data" (user-confirmed): removes only the entries the app owns inside the data folder.
function clearAllData() {
    const configDir = getConfigDir();
    for (const entry of DATA_ENTRIES) {
        fs.rmSync(path.join(configDir, entry), { recursive: true, force: true });
    }
    resetConfigDir();
    return true;
}

module.exports = {
    // Initialization
    initializeStorage,
    getConfigDir,
    getDataDir: getConfigDir,

    // Config
    getConfig,
    setConfig,
    updateConfig,

    // Credentials
    getCredentials,
    setCredentials,
    getApiKey,
    setApiKey,
    getDeepSeekApiKey,

    // Preferences
    getPreferences,
    setPreferences,
    updatePreference,

    // Keybinds
    getKeybinds,
    setKeybinds,

    // Models
    getAvailableModel,

    // History
    saveSession,
    getSession,
    getAllSessions,
    deleteSession,
    deleteAllSessions,

    // Clear all
    clearAllData,
};
