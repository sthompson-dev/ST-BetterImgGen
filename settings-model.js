// ============================================================
// Settings model: universal settings + named Configurations.
//
// Pure module, no SillyTavern imports, so the shape and the v1 → v2
// migration can be tested with `node --test tests/`.
//
// Stored shape (v2):
//   { _version: 2, <universal keys>, activeConfigId, configs: [Config] }
//   Config = { id, name, dialect: 'tags' | 'prose', <per-config keys>, modes: [Mode] }
//   Mode   = { id, name, instruction, fixedKey, needsCharacter, needsFreeText, usesChatContext }
//   Lora   = { id, model, on, mode: 'always' | 'keyword', keywords, useWhen, sm, sc, linked, triggers }
//   configLinks = { "<card avatar filename>": { configId, label } }
// ============================================================

import { normalizeConfigLinks, pruneConfigLinks } from './config-links.js';

export const SETTINGS_VERSION = 2;

export const DIALECTS = ['tags', 'prose'];

/**
 * What a config's checkpoint was built from. Stored as a bare id and nothing
 * else: display names live in the UI, and no architecture or compatibility
 * data is kept here.
 *
 * It cannot be detected from the checkpoint — Illustrious, NoobAI, Pony and
 * base SDXL share one architecture, and the hash lookup that would tell them
 * apart is unavailable — so the user picks it.
 */
export const BASE_MODELS = [
    'sd15', 'sdxl', 'pony', 'illustrious', 'noobai', 'anima', 'flux1', 'flux2', 'chroma',
    'qwen_image', 'hidream', 'z_image', 'moss_image', 'nano_banana', 'gpt_image',
    'seedream', 'krea2', 'krea3', 'other',
];
const BASE_MODEL_SET = new Set(BASE_MODELS);

/** How a LoRA row decides whether it applies to a generation. */
export const LORA_MODES = ['always', 'keyword'];

/**
 * Strength bounds. ComfyUI itself accepts a far wider range, but values outside
 * this one are almost always a typo or a stray slider, and a runaway strength
 * costs a whole generation to discover.
 */
export const LORA_STRENGTH_MIN = -4;
export const LORA_STRENGTH_MAX = 4;

/** Keys stored on each config rather than at the top level. */
export const PER_CONFIG_KEYS = [
    'model', 'baseModel', 'vae', 'sampler', 'scheduler',
    'steps', 'cfgScale', 'width', 'height', 'denoisingStrength', 'seed', 'clipSkip',
    'workflowJson', 'stylePrefix', 'negativePrompt', 'loraRules',
];
const PER_CONFIG_KEY_SET = new Set(PER_CONFIG_KEYS);

/** v1 keys that no longer exist anywhere. */
const OBSOLETE_KEYS = ['generationModes'];

// ── Defaults ──────────────────────────────────────────────

const TAG_NEGATIVE_PROMPT = 'lowres, bad anatomy, bad hands, text, error, missing fingers, extra digit, '
    + 'fewer digits, cropped, worst quality, low quality, jpeg artifacts, signature, watermark, blurry';

/** Values seeded once, when a config is created, by its dialect (Q14). */
const DIALECT_SEEDS = {
    tags: { stylePrefix: 'masterpiece, best quality, ', negativePrompt: TAG_NEGATIVE_PROMPT },
    prose: { stylePrefix: '', negativePrompt: '' },
};

/** Per-config values that do not depend on dialect. */
const CONFIG_VALUE_DEFAULTS = {
    model: '',
    // Unset rather than guessed: a wrong base is worse than none, and every
    // config that existed before this key did has no answer to give.
    baseModel: 'other',
    vae: '',
    sampler: '',
    scheduler: '',
    steps: 20,
    cfgScale: 7,
    width: 512,
    height: 512,
    denoisingStrength: 0.7,
    seed: -1,
    clipSkip: 1,
    workflowJson: '',
    loraRules: [],
};

/**
 * The fixed spine present in every config. Behaviour comes from these flags,
 * never from matching on the name.
 */
export const FIXED_MODES = [
    { fixedKey: 'current-scene', name: 'Current Scene', needsCharacter: false, needsFreeText: false, usesChatContext: true },
    { fixedKey: 'custom', name: 'Custom', needsCharacter: false, needsFreeText: true, usesChatContext: true },
    { fixedKey: 'no-context', name: 'No Context', needsCharacter: false, needsFreeText: true, usesChatContext: false },
    { fixedKey: 'portraits', name: 'Portraits', needsCharacter: true, needsFreeText: false, usesChatContext: true },
];

/**
 * Default mode texts, one set per dialect (Q23). `[[prompt]]` and
 * `[[CharacterName]]` are filled in before the LLM call; `[[Name]]` is only an
 * example of the bracket form the model should write in its output.
 */
const DEFAULT_MODE_TEXTS = {
    tags: {
        'current-scene': 'Describe the current scene in the following chat as a comma-separated list of Danbooru tags for an image generator. Cover the setting, lighting, mood and framing, and what each character is doing: pose, expression and clothing. Write each character as their name wrapped in double square brackets, like [[Name]]. Return only the tags.',
        'custom': 'Write a comma-separated list of Danbooru tags for an image generator, based on the chat context and this request: [[prompt]]. Write each character as their name wrapped in double square brackets, like [[Name]]. Return only the tags.',
        'no-context': 'Write a comma-separated list of Danbooru tags for an image generator showing: [[prompt]]. Do not use any chat history. Write each named character as their name wrapped in double square brackets, like [[Name]]. Return only the tags.',
        'portraits': 'Write a comma-separated list of Danbooru tags for a portrait of [[CharacterName]], using the chat context for their current situation. Cover clothing, pose, expression, framing and background only. Do not describe their physical appearance; it is added separately. Write the character as their name wrapped in double square brackets, like [[Name]]. Return only the tags.',
    },
    prose: {
        'current-scene': 'Describe the current scene in the following chat as a natural-language image prompt of two to four sentences. Cover the setting, lighting, mood and framing, and each character\'s appearance, pose, expression and clothing. Return only the description.',
        'custom': 'Write a natural-language image prompt of two to four sentences, based on the chat context and this request: [[prompt]]. Return only the description.',
        'no-context': 'Write a natural-language image prompt of two to four sentences showing: [[prompt]]. Do not use any chat history. Return only the description.',
        'portraits': 'Write a natural-language image prompt of two to four sentences for a portrait of [[CharacterName]], using the chat context for their current situation. Describe their appearance, expression, clothing, pose and background. Return only the description.',
    },
};

/** Universal (shared) settings. */
const UNIVERSAL_DEFAULTS = {
    comfyuiUrl: '',
    editBeforeGenerate: false,

    // Prompt template library. Loading a template into a mode copies its text.
    promptTemplates: [
        {
            name: 'Current Scene',
            instruction: 'Describe the current scene in the following chat as a Stable Diffusion prompt. Focus on the setting, mood, and any characters mentioned. Use [[CharacterName]] to refer to each character by their name in brackets.',
            locked: true,
        },
        {
            name: 'Custom',
            instruction: 'Generate a Stable Diffusion prompt based on the chat context. Additional instruction: [[prompt]]',
            locked: true,
        },
        {
            name: 'No Context',
            instruction: 'Generate a Stable Diffusion prompt based solely on your knowledge, without using any chat history. Additional instruction: [[prompt]]',
            locked: true,
        },
        {
            name: 'Portraits',
            instruction: 'Generate a Stable Diffusion prompt of a character portrait for [[CharacterName]]. Describe their appearance, expression, and any notable features.',
            locked: true,
        },
    ],

    // Character store
    characterTagGenPrompt: 'The source material below may describe several characters. Generate Stable Diffusion tags describing the visual appearance of the target character only: physical features, hair, eyes, build, clothing, and expression. Ignore every other character. Return only the comma-separated tags, no explanation.',
    characterTags: {},

    // Which config generates for a given character card, keyed by the card's
    // avatar filename. See config-links.js.
    configLinks: {},

    // Cached ComfyUI data
    cachedModels: [],
    cachedVAEs: [],
    cachedSamplers: [],
    cachedSchedulers: [],
    cachedLoRAs: [],
    cacheTimestamp: 0,
};

// ── Helpers ───────────────────────────────────────────────

const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export function makeId(prefix) {
    const random = globalThis.crypto?.randomUUID?.()
        ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    return `${prefix}_${random}`;
}

function normalizeDialect(dialect) {
    return DIALECTS.includes(dialect) ? dialect : 'tags';
}

/** Default for one per-config key, taking dialect seeds into account. */
function configDefault(key, dialect) {
    if (key in DIALECT_SEEDS[dialect]) return DIALECT_SEEDS[dialect][key];
    return clone(CONFIG_VALUE_DEFAULTS[key]);
}

// ── LoRA rows ─────────────────────────────────────────────

/** Split a comma-separated field into trimmed, non-empty parts. */
export function splitLoraList(value) {
    if (Array.isArray(value)) return value.map(v => String(v).trim()).filter(Boolean);
    return String(value ?? '').split(',').map(v => v.trim()).filter(Boolean);
}

function clampStrength(value, fallback) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(LORA_STRENGTH_MAX, Math.max(LORA_STRENGTH_MIN, n));
}

/** A new, empty row. Always-on is the common case, so it is the default. */
export function createLoraRule(overrides = {}) {
    return normalizeLoraRule({ mode: 'always', on: true, sm: 1, sc: 1, ...overrides });
}

/**
 * Bring one stored row up to the current shape.
 *
 * Three generations of data land here:
 *   v1          { keywords, lora, strength }
 *   early v2    { keywords, model, replacement }
 *   current     { id, model, on, mode, keywords, useWhen, sm, sc, linked, triggers }
 *
 * `lora` → `model` and `strength` → `sm`/`sc` recover v1 rows, which the
 * earlier normaliser never converted — it only checked that `loraRules` was an
 * array, so a v1 user's rules silently lost their LoRA and strength. The old
 * `replacement` text becomes `triggers`: it was swapped into the prompt in
 * place of the keyword, which in practice is what people put there.
 */
export function normalizeLoraRule(input) {
    const raw = isPlainObject(input) ? input : {};
    const keywords = typeof raw.keywords === 'string' ? raw.keywords : splitLoraList(raw.keywords).join(', ');
    const triggers = raw.triggers !== undefined
        ? (typeof raw.triggers === 'string' ? raw.triggers : splitLoraList(raw.triggers).join(', '))
        : (typeof raw.replacement === 'string' ? raw.replacement : '');

    // A row with keywords but no explicit mode came from the keyword-only era.
    const mode = LORA_MODES.includes(raw.mode) ? raw.mode : (keywords.trim() ? 'keyword' : 'always');

    const legacyStrength = raw.strength !== undefined ? clampStrength(raw.strength, 1) : undefined;
    const sm = clampStrength(raw.sm, legacyStrength ?? 1);
    const sc = clampStrength(raw.sc, legacyStrength ?? sm);

    return {
        id: typeof raw.id === 'string' && raw.id ? raw.id : makeId('lora'),
        model: typeof raw.model === 'string' && raw.model
            ? raw.model
            : (typeof raw.lora === 'string' ? raw.lora : ''),
        on: raw.on !== false,
        mode,
        keywords,
        // The condition this row is described to the LLM by, in the user's own
        // words. Empty — which is what every row stored before this existed
        // normalises to — keeps the row out of the [[loras]] list entirely.
        useWhen: typeof raw.useWhen === 'string' ? raw.useWhen : '',
        sm,
        sc,
        // Linked means "one strength drives both". Mismatched stored values say
        // otherwise, whatever the stored flag claims.
        linked: raw.linked === undefined ? sm === sc : raw.linked !== false && sm === sc,
        triggers,
    };
}

// ── Modes ─────────────────────────────────────────────────

function createFixedMode(spec, instruction) {
    return {
        id: makeId('mode'),
        name: spec.name,
        instruction,
        fixedKey: spec.fixedKey,
        needsCharacter: spec.needsCharacter,
        needsFreeText: spec.needsFreeText,
        usesChatContext: spec.usesChatContext,
    };
}

/** The four fixed modes with the default texts for a dialect. */
export function createFixedModes(dialect) {
    const texts = DEFAULT_MODE_TEXTS[normalizeDialect(dialect)];
    return FIXED_MODES.map(spec => createFixedMode(spec, texts[spec.fixedKey]));
}

/**
 * Q24: the migrated config's modes copy the user's current templates verbatim.
 * The four fixed modes take the template of the same name; every other
 * template becomes an extra mode, so nothing disappears from the generate
 * dialog. A fixed mode with no matching template (renamed or deleted) falls
 * back to the tags default.
 */
function modesFromTemplates(templates) {
    const list = Array.isArray(templates) ? templates.filter(isPlainObject) : [];
    const fixedNames = new Set(FIXED_MODES.map(spec => spec.name));

    const fixed = FIXED_MODES.map(spec => {
        const template = list.find(t => t.name === spec.name);
        const instruction = typeof template?.instruction === 'string'
            ? template.instruction
            : DEFAULT_MODE_TEXTS.tags[spec.fixedKey];
        return createFixedMode(spec, instruction);
    });

    const extras = list
        .filter(t => !fixedNames.has(t.name))
        .map(t => {
            const instruction = typeof t.instruction === 'string' ? t.instruction : '';
            return {
                id: makeId('mode'),
                name: typeof t.name === 'string' && t.name.trim() ? t.name : 'Untitled',
                instruction,
                fixedKey: null,
                needsCharacter: /\[\[CharacterName\]\]/.test(instruction),
                needsFreeText: /\[\[prompt\]\]/.test(instruction),
                usesChatContext: true,
            };
        });

    return [...fixed, ...extras];
}

/** Ensure every fixed mode exists once, with canonical name and flags, first in order. */
function normalizeModes(modes, dialect) {
    const list = Array.isArray(modes) ? modes.filter(isPlainObject) : [];
    const texts = DEFAULT_MODE_TEXTS[dialect];

    const fixed = FIXED_MODES.map(spec => {
        const existing = list.find(m => m.fixedKey === spec.fixedKey);
        const instruction = typeof existing?.instruction === 'string' ? existing.instruction : texts[spec.fixedKey];
        return { ...createFixedMode(spec, instruction), id: existing?.id || makeId('mode') };
    });

    const extras = list
        .filter(m => !FIXED_MODES.some(spec => spec.fixedKey === m.fixedKey))
        .map(m => ({
            id: m.id || makeId('mode'),
            name: typeof m.name === 'string' && m.name.trim() ? m.name : 'Untitled',
            instruction: typeof m.instruction === 'string' ? m.instruction : '',
            fixedKey: null,
            needsCharacter: !!m.needsCharacter,
            needsFreeText: !!m.needsFreeText,
            usesChatContext: m.usesChatContext !== false,
        }));

    return [...fixed, ...extras];
}

// ── Configs ───────────────────────────────────────────────

/** A new config seeded from defaults for its dialect (Q10, Q14, Q23). */
export function createConfig({ name = 'Default', dialect = 'tags', id } = {}) {
    const d = normalizeDialect(dialect);
    const config = { id: id || makeId('cfg'), name, dialect: d };
    for (const key of PER_CONFIG_KEYS) config[key] = configDefault(key, d);
    config.modes = createFixedModes(d);
    return config;
}

function normalizeConfig(input, index) {
    const dialect = normalizeDialect(input.dialect);
    const config = {
        ...input,
        id: typeof input.id === 'string' && input.id ? input.id : makeId('cfg'),
        name: typeof input.name === 'string' && input.name.trim() ? input.name : `Config ${index + 1}`,
        dialect,
    };
    for (const key of PER_CONFIG_KEYS) {
        if (config[key] === undefined) config[key] = configDefault(key, dialect);
    }
    if (typeof config.workflowJson !== 'string') config.workflowJson = '';
    // An id dropped from the list, or hand-edited data, must not leave a value
    // the select cannot show.
    if (!BASE_MODEL_SET.has(config.baseModel)) config.baseModel = 'other';
    config.loraRules = (Array.isArray(config.loraRules) ? config.loraRules : []).map(normalizeLoraRule);
    config.modes = normalizeModes(config.modes, dialect);
    return config;
}

/** Make config names unique by suffixing duplicates, keeping the first occurrence as is. */
function dedupeNames(configs) {
    const seen = new Set();
    for (const config of configs) {
        let name = config.name;
        for (let n = 2; seen.has(name.toLowerCase()); n++) name = `${config.name} (${n})`;
        config.name = name;
        seen.add(name.toLowerCase());
    }
}

// ── Migration and normalisation ───────────────────────────

/** v2 data, including an export that dropped `_version` but kept `configs`. */
function isV2(raw) {
    return (typeof raw._version === 'number' && raw._version >= 2) || Array.isArray(raw.configs);
}

/**
 * Q12: build one config named `Default` from the flat v1 per-config values,
 * point `activeConfigId` at it, delete the consumed flat keys. Runs before the
 * default merge, which would otherwise strand the user's values beside an
 * empty config.
 */
function migrateV1(raw) {
    const config = { id: makeId('cfg'), name: 'Default', dialect: 'tags' };
    for (const key of PER_CONFIG_KEYS) {
        config[key] = raw[key] !== undefined ? clone(raw[key]) : configDefault(key, 'tags');
        delete raw[key];
    }
    config.modes = modesFromTemplates(raw.promptTemplates);
    for (const key of OBSOLETE_KEYS) delete raw[key];
    raw.configs = [config];
    raw.activeConfigId = config.id;
    return raw;
}

/**
 * Turn whatever is stored (nothing, v1 or v2) into valid v2 settings.
 * Never mutates its input. `migrated` is true when v1 data was converted.
 */
export function normalizeSettings(input) {
    const hasData = isPlainObject(input) && Object.keys(input).length > 0;
    const raw = hasData ? clone(input) : {};
    let migrated = false;

    if (hasData && !isV2(raw)) {
        migrateV1(raw);
        migrated = true;
    }

    // Universal defaults for missing keys.
    for (const [key, value] of Object.entries(UNIVERSAL_DEFAULTS)) {
        if (raw[key] === undefined) raw[key] = clone(value);
    }
    // Per-config or obsolete keys must never sit at the top level of v2 data.
    for (const key of [...PER_CONFIG_KEYS, ...OBSOLETE_KEYS]) delete raw[key];

    if (!Array.isArray(raw.promptTemplates)) raw.promptTemplates = clone(UNIVERSAL_DEFAULTS.promptTemplates);
    raw.promptTemplates = raw.promptTemplates
        .filter(isPlainObject)
        .map(t => ({ ...t, id: typeof t.id === 'string' && t.id ? t.id : makeId('tpl') }));
    if (!isPlainObject(raw.characterTags)) raw.characterTags = {};

    const configs = Array.isArray(raw.configs) ? raw.configs.filter(isPlainObject) : [];
    raw.configs = configs.map(normalizeConfig);
    if (raw.configs.length === 0) raw.configs.push(createConfig({ name: 'Default', dialect: 'tags' }));
    dedupeNames(raw.configs);

    if (!raw.configs.some(c => c.id === raw.activeConfigId)) raw.activeConfigId = raw.configs[0].id;

    // A link to a config that is not here any more cannot resolve, and leaving
    // it would let a future config inherit it if an id were ever reused.
    raw.configLinks = pruneConfigLinks(
        normalizeConfigLinks(raw.configLinks),
        raw.configs.map(c => c.id),
    ).links;

    raw._version = SETTINGS_VERSION;
    return { settings: raw, migrated };
}

// ── Access ────────────────────────────────────────────────

export function getActiveConfig(settings) {
    const configs = Array.isArray(settings?.configs) ? settings.configs : [];
    return configs.find(c => c.id === settings.activeConfigId) || configs[0] || null;
}

export function isPerConfigKey(key) {
    return PER_CONFIG_KEY_SET.has(key);
}

const views = new WeakMap();

/**
 * A view over the stored settings that reads and writes per-config keys on one
 * config and everything else at the top level. Lets existing callers keep
 * using `getSettings().model` while the data lives in configs.
 *
 * With no `configId` the config is the active one, as it always was. With one,
 * the view reads that config instead — which is what lets a generation run
 * through a card's linked config without `activeConfigId` being touched, and
 * what lets a re-render follow the config recorded on its image.
 *
 * A named config that has since been deleted falls back to the active one
 * rather than yielding undefined for every per-config key.
 */
export function createSettingsView(settings, configId = null) {
    let byConfig = views.get(settings);
    if (!byConfig) {
        byConfig = new Map();
        views.set(settings, byConfig);
    }
    const key = configId || '';
    if (byConfig.has(key)) return byConfig.get(key);

    const pick = (target) => {
        if (!configId) return getActiveConfig(target);
        const configs = Array.isArray(target?.configs) ? target.configs : [];
        return configs.find(c => c.id === configId) || getActiveConfig(target);
    };

    const view = new Proxy(settings, {
        get(target, k, receiver) {
            if (isPerConfigKey(k)) return pick(target)?.[k];
            return Reflect.get(target, k, receiver);
        },
        set(target, k, value, receiver) {
            if (isPerConfigKey(k)) {
                const config = pick(target);
                if (!config) return false;
                config[k] = value;
                return true;
            }
            return Reflect.set(target, k, value, receiver);
        },
        has(target, k) {
            return isPerConfigKey(k) || Reflect.has(target, k);
        },
    });
    byConfig.set(key, view);
    return view;
}
