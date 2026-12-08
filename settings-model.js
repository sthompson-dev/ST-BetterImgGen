// ============================================================
// Settings model: universal settings + named Configurations.
//
// Pure module, no SillyTavern imports, so the shape and the v1 → v2
// migration can be tested with `node --test tests/`.
//
// Stored shape (v4):
//   { _version: 4, <universal keys>, activeConfigId, configs: [Config], triggerLoras: [Trigger] }
//   Config  = { id, name, dialect: 'tags' | 'prose', <per-config keys>, modes: [Mode] }
//   Mode    = { id, name, instruction, fixedKey, needsCharacter, needsFreeText, usesChatContext }
//   Style   = { id, model, on, sm, sc, linked, triggers }            (config.loraRules)
//   Trigger = { id, model, on, bases, keywords, useWhen, sm, sc, linked, triggers }
//   Char    = { tags, model, keyword, on, bases, sm, sc, linked, cards }  (characterTags)
//   configLinks = { "<card avatar filename>": { configId, label } }
//   loraLabels  = { "<lora filename>": "<the nickname the user gave it>" }
//   hud         = { visible, open, top, side }   (the edge rail's own state)
// ============================================================

import { normalizeConfigLinks, pruneConfigLinks } from './config-links.js';
import { DEFAULT_HUD, normalizeHud } from './hud-state.js';

export const SETTINGS_VERSION = 4;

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

    // Where the quick bar is parked and whether it is open. Universal, not
    // per config: it is a property of the window, not of what you generate.
    hud: { ...DEFAULT_HUD },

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

    // Character store. Each value is a record — see normalizeCharacter — not
    // the bare tag string it was until character LoRAs existed.
    characterTagGenPrompt: 'The source material below may describe several characters. Generate Stable Diffusion tags describing the visual appearance of the target character only: physical features, hair, eyes, build, clothing, and expression. Ignore every other character. Return only the comma-separated tags, no explanation.',
    characterTags: {},

    // Which config generates for a given character card, keyed by the card's
    // avatar filename. See config-links.js.
    configLinks: {},

    // The universal trigger LoRAs: content LoRAs that fire on a keyword, for
    // whichever configs their base models cover. Shared by every config, so a
    // dungeon LoRA is described once rather than once per config.
    triggerLoras: [],

    // What the user calls each LoRA file, keyed by the filename ComfyUI lists.
    //
    // Universal rather than per-config, and keyed by file rather than by row,
    // because one file is one thing: the name you give `mjV6.safetensors` in a
    // style stack is the name it should answer to as a character's LoRA and in
    // the workbench. The file's own metadata is no help here — in practice
    // `modelspec.title` is the trainer's output folder, so it reads as "lora"
    // or "sdxl" far more often than it reads as anything a person would say.
    loraLabels: {},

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
//
// Two kinds of row, in two homes:
//
//   Style LoRA    per config, in `config.loraRules`. Applies to every image
//                 that config makes. It has no "when" to set.
//   Trigger LoRA  universal, in `settings.triggerLoras`. Applies to any config
//                 whose base model it is ticked for, and then only when one of
//                 its keywords turns up in the prompt.
//
// Where a row lives is what decides how it fires, so neither shape carries the
// old `mode` field. The two share everything else about a LoRA — the file, the
// strengths, the activation tags it needs in the prompt.

/** Split a comma-separated field into trimmed, non-empty parts. */
export function splitLoraList(value) {
    if (Array.isArray(value)) return value.map(v => String(v).trim()).filter(Boolean);
    return String(value ?? '').split(',').map(v => v.trim()).filter(Boolean);
}

/** Join two lists into one comma-separated field, keeping first spellings. */
function joinUnique(...lists) {
    const seen = new Map();
    for (const value of lists.flat()) {
        const key = value.toLowerCase();
        if (!seen.has(key)) seen.set(key, value);
    }
    return [...seen.values()].join(', ');
}

function clampStrength(value, fallback) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(LORA_STRENGTH_MAX, Math.max(LORA_STRENGTH_MIN, n));
}

/**
 * Everything both kinds of row have: which file, whether it is on, how hard it
 * is applied, and the activation tags prepended to the prompt when it does.
 *
 * Three generations of data land here:
 *   v1          { lora, strength, keywords }
 *   v2          { model, mode, keywords, useWhen, sm, sc, linked, triggers }
 *   current     as above, minus `mode`
 *
 * `lora` → `model`, `strength` → `sm`/`sc` and `replacement` → `triggers`
 * recover v1 rows. The old `replacement` text was swapped into the prompt in
 * place of the keyword, which in practice is what people put there.
 */
function normalizeCommon(raw) {
    const legacyStrength = raw.strength !== undefined ? clampStrength(raw.strength, 1) : undefined;
    const sm = clampStrength(raw.sm, legacyStrength ?? 1);
    const sc = clampStrength(raw.sc, legacyStrength ?? sm);
    const triggers = raw.triggers !== undefined
        ? (typeof raw.triggers === 'string' ? raw.triggers : splitLoraList(raw.triggers).join(', '))
        : (typeof raw.replacement === 'string' ? raw.replacement : '');

    return {
        id: typeof raw.id === 'string' && raw.id ? raw.id : makeId('lora'),
        model: typeof raw.model === 'string' && raw.model
            ? raw.model
            : (typeof raw.lora === 'string' ? raw.lora : ''),
        on: raw.on !== false,
        sm,
        sc,
        // Linked means "one strength drives both". Mismatched stored values say
        // otherwise, whatever the stored flag claims.
        linked: raw.linked === undefined ? sm === sc : raw.linked !== false && sm === sc,
        triggers,
    };
}

/** Bring one stored style row up to the current shape. */
export function normalizeStyleRule(input) {
    return normalizeCommon(isPlainObject(input) ? input : {});
}

/** A new style row. */
export function createStyleRule(overrides = {}) {
    return normalizeStyleRule({ on: true, sm: 1, sc: 1, ...overrides });
}

/** Known base model ids only, de-duplicated, in BASE_MODELS order. */
export function normalizeBases(value) {
    const wanted = new Set((Array.isArray(value) ? value : []).map(v => String(v)));
    return BASE_MODELS.filter(id => wanted.has(id));
}

/** Bring one stored trigger LoRA up to the current shape. */
export function normalizeTriggerLora(input) {
    const raw = isPlainObject(input) ? input : {};
    return {
        ...normalizeCommon(raw),
        // Q26: an empty list is a real state, not a wildcard — a row with no
        // base ticked never fires, and the panel marks it. Nothing is inferred
        // here, because a guessed base loads a LoRA onto a checkpoint it was
        // not trained for and quietly ruins every image.
        bases: normalizeBases(raw.bases),
        keywords: typeof raw.keywords === 'string' ? raw.keywords : splitLoraList(raw.keywords).join(', '),
        // The condition this row is described to the LLM by, in the user's own
        // words. Empty keeps it out of the [[loras]] list entirely.
        useWhen: typeof raw.useWhen === 'string' ? raw.useWhen : '',
    };
}

/** A new trigger LoRA. */
export function createTriggerLora(overrides = {}) {
    return normalizeTriggerLora({ on: true, sm: 1, sc: 1, bases: [], ...overrides });
}

/**
 * A row as it travels in a composed stack or an image record, where style and
 * trigger rows sit side by side and `origin` is the only thing that says how a
 * row fires.
 *
 * `mode` is read as a fallback so that a stack recorded against an image before
 * the split still opens, and still re-renders the way it was made.
 */
export const STACK_ORIGINS = ['style', 'trigger', 'character'];

export function normalizeStackRow(input) {
    const raw = isPlainObject(input) ? input : {};
    const keywords = typeof raw.keywords === 'string' ? raw.keywords : splitLoraList(raw.keywords).join(', ');
    const origin = STACK_ORIGINS.includes(raw.origin)
        ? raw.origin
        : (raw.mode === 'keyword' || (raw.mode === undefined && keywords.trim() !== '') ? 'trigger' : 'style');
    const row = { ...normalizeCommon(raw), origin, keywords };
    // A character row carries whose it is. The file name does not say, and by
    // the time the row is read back off an image the name that brought it in
    // has long since become tags in the prompt.
    if (origin === 'character') {
        row.char = typeof raw.char === 'string' ? raw.char : '';
        row.keyword = typeof raw.keyword === 'string' ? raw.keyword : '';
    }
    return row;
}

// ── Characters ────────────────────────────────────────────
//
// What the extension knows about one character, keyed by name in
// `settings.characterTags`: the tags swapped in for [[Name]], and optionally a
// LoRA of their own.
//
// A character LoRA is not a third list. It belongs to the character, fires
// when they turn up in a prompt, and puts its keyword into the prompt at the
// point their tags are substituted — so it is part of the character record and
// nowhere else. `bases` gates it exactly as it gates a trigger LoRA: a LoRA
// trained for Illustrious has no business loading onto a Pony checkpoint.
//
// `cards` is which character cards they appear on, as avatar filenames —
// the same key configLinks uses, and for the same reasons. It decides where
// they are listed in the Characters panel and nothing else: `[[Name]]` still
// matches by name in any chat, and their LoRA still fires there.
//
// A record arriving as a bare string is read as `{ tags }`. Nothing stored
// reaches that path any more — v3 data has its character store emptied on load
// — but a hand-written settings file can still say it.

/** Bring one stored character up to the current shape. */
export function normalizeCharacter(input) {
    const raw = typeof input === 'string'
        ? { tags: input }
        : (isPlainObject(input) ? input : {});
    const sm = clampStrength(raw.sm, 1);
    const sc = clampStrength(raw.sc, sm);
    return {
        tags: typeof raw.tags === 'string' ? raw.tags : '',
        model: typeof raw.model === 'string' ? raw.model : '',
        // The token this LoRA was trained to answer to. Optional: plenty of
        // character LoRAs need none.
        keyword: typeof raw.keyword === 'string' ? raw.keyword : '',
        on: raw.on !== false,
        bases: normalizeBases(raw.bases),
        sm,
        sc,
        linked: raw.linked === undefined ? sm === sc : raw.linked !== false && sm === sc,
        cards: normalizeCardList(raw.cards),
    };
}

/**
 * The cards a character appears on: avatar filenames, trimmed, duplicates
 * dropped, the order they were linked in kept.
 *
 * Not sorted into library order, because the library's order is the host's and
 * changes under us — a list that reordered itself when a card was imported
 * would look like an edit the user did not make.
 */
function normalizeCardList(input) {
    const out = [];
    for (const value of (Array.isArray(input) ? input : [])) {
        const avatar = String(value == null ? '' : value).trim();
        if (avatar && !out.includes(avatar)) out.push(avatar);
    }
    return out;
}

/** Bring the whole stored map up to the current shape, names trimmed. */
export function normalizeCharacters(input) {
    const out = {};
    for (const [name, value] of Object.entries(isPlainObject(input) ? input : {})) {
        const key = String(name).trim();
        if (key) out[key] = normalizeCharacter(value);
    }
    return out;
}

/** A character with nothing stored at all — neither tags nor a usable LoRA. */
export function characterIsEmpty(record) {
    const c = normalizeCharacter(record);
    return c.tags.trim() === '' && c.model === '';
}

// ── LoRA nicknames ────────────────────────────────────────

/**
 * The stored nickname map, cleaned: filenames trimmed, nicknames trimmed, and
 * anything blank on either side dropped.
 *
 * A blank nickname is not stored as an empty string because that is how the
 * field is cleared — an entry with no text in it would otherwise sit in the
 * settings for ever, and every lookup would have to special-case it.
 */
export function normalizeLoraLabels(input) {
    const out = {};
    for (const [model, nick] of Object.entries(isPlainObject(input) ? input : {})) {
        const key = String(model).trim();
        const label = typeof nick === 'string' ? nick.trim() : '';
        if (key && label) out[key] = label;
    }
    return out;
}

/**
 * Set or clear one nickname, returning a new map.
 *
 * The LoRAs a nickname belongs to outlive the rows that point at them, so
 * clearing a nickname deletes the key rather than blanking it.
 */
export function withLoraLabel(labels, model, nick) {
    const out = normalizeLoraLabels(labels);
    const key = String(model || '').trim();
    const label = String(nick ?? '').trim();
    if (!key) return out;
    if (label) out[key] = label; else delete out[key];
    return out;
}

/**
 * Would this character's LoRA load for a config on `baseModel`?
 *
 * As with trigger LoRAs, an empty `bases` is a real state and not a wildcard:
 * the character has a LoRA the user has not said what it was trained for, so
 * it fires for nothing and the panel marks it.
 */
export function characterLoraApplies(record, baseModel) {
    const c = normalizeCharacter(record);
    return c.on && c.model !== '' && c.bases.includes(baseModel);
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
    config.loraRules = (Array.isArray(config.loraRules) ? config.loraRules : []).map(normalizeStyleRule);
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

/** v3 data, including an export that dropped `_version` but kept `triggerLoras`. */
function isV3(raw) {
    return (typeof raw._version === 'number' && raw._version >= 3) || Array.isArray(raw.triggerLoras);
}

/**
 * v4 data, including an export that dropped `_version`: every stored character
 * is a record carrying the `cards` list, which is the field v4 added.
 *
 * An empty store passes as well. It has nothing to clear either way, and
 * answering "not v4" for a fresh install would report a migration that moved
 * nothing.
 */
function isV4(raw) {
    if (typeof raw._version === 'number' && raw._version >= 4) return true;
    if (!isPlainObject(raw.characterTags)) return false;
    return Object.values(raw.characterTags).every(c => isPlainObject(c) && Array.isArray(c.cards));
}

/**
 * One v2 row, read the way v2 read it: `mode` explicit, or inferred from the
 * presence of keywords for rows stored before `mode` existed. Only the
 * migration needs this — after it, nothing has a mode.
 */
function readV2Rule(input) {
    const raw = isPlainObject(input) ? input : {};
    const keywords = typeof raw.keywords === 'string' ? raw.keywords : splitLoraList(raw.keywords).join(', ');
    const mode = raw.mode === 'keyword' || raw.mode === 'always'
        ? raw.mode
        : (keywords.trim() ? 'keyword' : 'always');
    return { ...raw, keywords, mode };
}

/**
 * Q25: v2 kept both kinds of LoRA in each config's `loraRules`, told apart by
 * a `mode` field. Every `keyword` row moves out to the universal list, because
 * a dungeon LoRA is the same idea in every config; `always` rows stay put as
 * style rows.
 *
 * Two configs can hold the same file with different keywords and strengths, so
 * rows are merged by file: the union of the keywords and of the bases of the
 * configs they came from, the first non-empty `useWhen`, and the strengths of
 * the first row seen. Averaging two strengths would be a guess, and a guess
 * here costs a generation to discover.
 *
 * A keyword row with no file chosen cannot be merged by file, so each one is
 * carried across on its own rather than collapsed into a single empty row.
 *
 * @returns {{movedTriggers: number, mergedFiles: number}} for the caller to
 *   report — a merge changes what the user set up, so it is not done silently.
 */
function migrateV2(raw) {
    const moved = [];
    const byModel = new Map();
    let mergedFiles = 0;

    for (const config of (Array.isArray(raw.configs) ? raw.configs : [])) {
        if (!isPlainObject(config)) continue;
        // Q26 again: the row must arrive with a base, or it would arrive dead.
        // A config from before `baseModel` existed answers 'other', which is
        // exactly the config the row still works for.
        const base = BASE_MODEL_SET.has(config.baseModel) ? config.baseModel : 'other';
        const kept = [];

        for (const input of (Array.isArray(config.loraRules) ? config.loraRules : [])) {
            const rule = readV2Rule(input);
            if (rule.mode !== 'keyword') {
                kept.push(normalizeStyleRule(rule));
                continue;
            }
            const existing = rule.model ? byModel.get(rule.model) : null;
            if (existing) {
                existing.keywords = joinUnique(splitLoraList(existing.keywords), splitLoraList(rule.keywords));
                existing.triggers = joinUnique(splitLoraList(existing.triggers), splitLoraList(rule.triggers));
                if (!existing.useWhen.trim() && typeof rule.useWhen === 'string') existing.useWhen = rule.useWhen;
                existing.bases = normalizeBases([...existing.bases, base]);
                mergedFiles++;
                continue;
            }
            const row = normalizeTriggerLora({ ...rule, bases: [base] });
            if (rule.model) byModel.set(rule.model, row);
            moved.push(row);
        }
        config.loraRules = kept;
    }

    raw.triggerLoras = [...(Array.isArray(raw.triggerLoras) ? raw.triggerLoras : []), ...moved];
    return { movedTriggers: moved.length, mergedFiles };
}

/**
 * v3 → v4: empty the character store.
 *
 * From v4 a character belongs to the cards they appear on, and a v3 record
 * knows nothing about that. Carrying them across would land every one of them
 * in the "not linked to any card" group, leaving the user to sort out a list
 * that is longer the longer they have used the extension — and the tags are
 * cheap to make again from the card they came from.
 *
 * Agreed with the user before it was written. Not a decision to repeat
 * lightly: it is the one migration here that destroys data rather than moving
 * it, and a character's LoRA choice goes with it, which no generator can
 * rebuild.
 *
 * @returns {number} how many were cleared, for the caller to report. Silent
 *   would be indistinguishable from the settings having been lost.
 */
function migrateV3(raw) {
    const cleared = isPlainObject(raw.characterTags) ? Object.keys(raw.characterTags).length : 0;
    raw.characterTags = {};
    return cleared;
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
 * Turn whatever is stored (nothing, v1, v2, v3 or v4) into valid v4 settings.
 * Never mutates its input.
 *
 * `migrated` is true when v1 data was converted into named configs.
 * `splitLoras` is the v2 → v3 report, or null when there was nothing to split.
 * `clearedCharacters` is how many characters the v3 → v4 step emptied out.
 */
export function normalizeSettings(input) {
    const hasData = isPlainObject(input) && Object.keys(input).length > 0;
    const raw = hasData ? clone(input) : {};
    let migrated = false;
    let splitLoras = null;
    let clearedCharacters = 0;

    if (hasData && !isV3(raw)) {
        if (!isV2(raw)) {
            migrateV1(raw);
            migrated = true;
        }
        splitLoras = migrateV2(raw);
    }
    // After the v2 split, so data coming all the way from v1 passes through
    // here too, and before the defaults below put an empty store in place.
    if (hasData && !isV4(raw)) clearedCharacters = migrateV3(raw);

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
    raw.characterTags = normalizeCharacters(raw.characterTags);
    raw.loraLabels = normalizeLoraLabels(raw.loraLabels);
    raw.hud = normalizeHud(raw.hud);
    raw.triggerLoras = (Array.isArray(raw.triggerLoras) ? raw.triggerLoras : [])
        .filter(isPlainObject).map(normalizeTriggerLora);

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
    return { settings: raw, migrated, splitLoras, clearedCharacters };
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

/**
 * A settings view whose per-config keys come from a draft rather than from a
 * stored config.
 *
 * The settings modal edits a draft, and a generation launched from inside that
 * modal — the character test screen — has to run through what is on screen,
 * not through what was last saved. Otherwise a test is a test of the wrong
 * config: the base model you just changed, the style prefix you just typed and
 * the LoRA rows you just added are all invisible to it.
 *
 * Not cached, unlike `createSettingsView`: a draft is replaced wholesale on
 * every revert and config switch, so a view held against an old one would go
 * on reading a config the user has left behind. Writes to a per-config key go
 * into the draft, which is where the modal expects to find them.
 */
export function createDraftView(settings, draft) {
    if (!draft) return createSettingsView(settings, null);
    return new Proxy(settings, {
        get(target, k, receiver) {
            if (isPerConfigKey(k)) return draft[k];
            return Reflect.get(target, k, receiver);
        },
        set(target, k, value, receiver) {
            if (isPerConfigKey(k)) {
                draft[k] = value;
                return true;
            }
            return Reflect.set(target, k, value, receiver);
        },
        has(target, k) {
            return isPerConfigKey(k) || Reflect.has(target, k);
        },
    });
}
