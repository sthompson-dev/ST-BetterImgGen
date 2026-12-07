// ============================================================
// Config draft: the working copy the settings modal edits, and the config
// management actions (New / Duplicate / Rename / Delete).
//
// Pure module, no SillyTavern imports, so it can be tested with
// `node --test tests/config-draft.test.js`.
//
// Save model (Q11, option A):
//   - Config panels (Generation / Modes / Style LoRAs) edit a draft of the
//     active config. Save commits it, Revert throws it away. Generation always
//     reads the saved config.
//   - The config name is not part of the draft: Rename applies at once.
//   - Universal panels — Trigger LoRAs among them — write straight to the
//     stored settings.
// ============================================================

import { createConfig, makeId, DIALECTS, PER_CONFIG_KEYS } from './settings-model.js';
import { loraDisplayName } from './lora-stack.js';
import { pruneConfigLinks } from './config-links.js';

const clone = (value) => JSON.parse(JSON.stringify(value));

// ── Draft ─────────────────────────────────────────────────

/** Which draft keys belong to which config panel, for the sidebar dots. */
export const PANEL_KEYS = {
    generation: ['dialect', ...PER_CONFIG_KEYS.filter(k => k !== 'loraRules')],
    modes: ['modes'],
    lora: ['loraRules'],
};

export function createDraft(config) {
    return clone(config);
}

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** The config panels whose values differ between the draft and the saved config. */
export function dirtyPanels(draft, saved) {
    const dirty = new Set();
    if (!draft || !saved) return dirty;
    for (const [panel, keys] of Object.entries(PANEL_KEYS)) {
        if (keys.some(key => !same(draft[key], saved[key]))) dirty.add(panel);
    }
    return dirty;
}

export function isDirty(draft, saved) {
    return dirtyPanels(draft, saved).size > 0;
}

/** A reason the draft cannot be saved, or null. */
export function validateDraft(draft) {
    const seen = new Set();
    for (const mode of draft.modes || []) {
        const name = String(mode.name || '').trim();
        if (!name) return 'Every mode needs a name.';
        const key = name.toLowerCase();
        if (seen.has(key)) return `Two modes are named "${name}". Mode names must be different.`;
        seen.add(key);
    }
    return null;
}

/** Save: replace the stored config with the draft. The stored name is kept. */
export function commitDraft(settings, draft) {
    const index = settings.configs.findIndex(c => c.id === draft.id);
    if (index < 0) throw new Error('This config no longer exists.');
    const saved = clone(draft);
    saved.name = settings.configs[index].name;
    for (const mode of saved.modes || []) mode.name = String(mode.name || '').trim();
    settings.configs[index] = saved;
    return saved;
}

// ── Config management ─────────────────────────────────────

/** A reason the name cannot be used, or null. Names are unique, ignoring case. */
export function validateConfigName(settings, name, exceptId = null) {
    const trimmed = String(name || '').trim();
    if (!trimmed) return 'Enter a name for the config.';
    const clash = settings.configs.find(c => c.id !== exceptId && c.name.toLowerCase() === trimmed.toLowerCase());
    if (clash) return `A config named "${clash.name}" already exists.`;
    return null;
}

function requireValidName(settings, name, exceptId) {
    const error = validateConfigName(settings, name, exceptId);
    if (error) throw new Error(error);
    return String(name).trim();
}

/** `base`, or `base (2)`, `base (3)`... whichever is free, ignoring case. */
export function uniqueName(base, takenNames) {
    const taken = new Set(takenNames.map(n => String(n).toLowerCase()));
    let name = base;
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base} (${n})`;
    return name;
}

/** New: a config seeded from the defaults for its dialect. It becomes active. */
export function addConfig(settings, { name, dialect }) {
    if (!DIALECTS.includes(dialect)) throw new Error(`Unknown prompt format "${dialect}".`);
    const config = createConfig({ name: requireValidName(settings, name), dialect });
    settings.configs.push(config);
    settings.activeConfigId = config.id;
    return config;
}

/** Duplicate: a copy of the saved config, with fresh ids. It becomes active. */
export function duplicateConfig(settings, sourceId, name) {
    const source = settings.configs.find(c => c.id === sourceId);
    if (!source) throw new Error('This config no longer exists.');
    const copy = clone(source);
    copy.id = makeId('cfg');
    copy.name = requireValidName(settings, name);
    copy.modes = copy.modes.map(m => ({ ...m, id: makeId('mode') }));
    const index = settings.configs.indexOf(source);
    settings.configs.splice(index + 1, 0, copy);
    settings.activeConfigId = copy.id;
    return copy;
}

export function renameConfig(settings, id, name) {
    const config = settings.configs.find(c => c.id === id);
    if (!config) throw new Error('This config no longer exists.');
    config.name = requireValidName(settings, name, id);
    return config;
}

/**
 * Delete, refused on the last config. If it was active, its neighbour becomes
 * active; any card links pointing at it go with it.
 *
 * @returns {{unlinked: string[]}} the cards that lost a link, by label, so the
 *   caller can say so rather than leaving the user to find out later.
 */
export function deleteConfig(settings, id) {
    if (settings.configs.length <= 1) throw new Error('The last config cannot be deleted.');
    const index = settings.configs.findIndex(c => c.id === id);
    if (index < 0) throw new Error('This config no longer exists.');
    settings.configs.splice(index, 1);
    if (settings.activeConfigId === id) {
        settings.activeConfigId = settings.configs[Math.min(index, settings.configs.length - 1)].id;
    }
    const { links, removed } = pruneConfigLinks(settings.configLinks, settings.configs.map(c => c.id));
    settings.configLinks = links;
    return { unlinked: removed };
}

// ── Modes (on the draft) ──────────────────────────────────

/** Flags a mode probably wants, judged from the placeholders in its text. */
export function inferModeFlags(instruction) {
    const text = String(instruction || '');
    return {
        needsCharacter: text.includes('[[CharacterName]]'),
        needsFreeText: text.includes('[[prompt]]'),
        usesChatContext: true,
    };
}

/**
 * Add an extra mode. From a template it takes a copy of the template's name
 * and text (later template edits do not reach it) and flags from its
 * placeholders; blank, it starts empty with chat context on.
 */
export function addMode(draft, template = null) {
    const instruction = template ? String(template.instruction || '') : '';
    const base = template ? String(template.name || '').trim() || 'New Mode' : 'New Mode';
    const mode = {
        id: makeId('mode'),
        name: uniqueName(base, draft.modes.map(m => m.name)),
        instruction,
        fixedKey: null,
        ...inferModeFlags(instruction),
    };
    draft.modes.push(mode);
    return mode;
}

export function removeMode(draft, modeId) {
    const mode = draft.modes.find(m => m.id === modeId);
    if (!mode) return;
    if (mode.fixedKey) throw new Error(`"${mode.name}" is a fixed mode and cannot be deleted.`);
    draft.modes = draft.modes.filter(m => m.id !== modeId);
}

/** Copy a template's text into a mode. The mode's name and flags stay as they are. */
export function loadTemplateIntoMode(draft, modeId, template) {
    const mode = draft.modes.find(m => m.id === modeId);
    if (!mode) throw new Error('That mode no longer exists.');
    mode.instruction = String(template?.instruction || '');
    return mode;
}

// ── Server-backed values (Q21) ────────────────────────────

const itemName = (item) => (typeof item === 'string' ? item : String(item?.name ?? ''));

/**
 * Options for a server-backed dropdown. The stored value is always offered, so
 * it can never be blanked; it is labelled "(not on server)" when the server
 * list is known (non-empty) and does not contain it.
 *
 * @returns {{value: string, label: string, selected: boolean, missing: boolean}[]}
 */
export function serverOptions(items, selected) {
    const names = (Array.isArray(items) ? items : []).map(itemName).filter(Boolean);
    const options = names.map(name => ({ value: name, label: name, selected: name === selected, missing: false }));
    if (selected && !names.includes(selected)) {
        const missing = names.length > 0;
        options.unshift({
            value: selected,
            label: missing ? `${selected} (not on server)` : selected,
            selected: true,
            missing,
        });
    }
    return options;
}

const SERVER_FIELDS = [
    { key: 'model', cache: 'cachedModels', label: 'Model' },
    { key: 'vae', cache: 'cachedVAEs', label: 'VAE' },
    { key: 'sampler', cache: 'cachedSamplers', label: 'Sampler' },
    { key: 'scheduler', cache: 'cachedSchedulers', label: 'Scheduler' },
];

/**
 * Values in a config that the server does not list (Q21). A list that is
 * still empty means the server has not been reached, so nothing is reported.
 *
 * @returns {{label: string, value: string}[]}
 */
export function missingServerValues(config, caches) {
    const missing = [];
    const isMissing = (value, items) => {
        const names = (Array.isArray(items) ? items : []).map(itemName);
        return !!value && names.length > 0 && !names.includes(value);
    };
    for (const field of SERVER_FIELDS) {
        if (isMissing(config[field.key], caches[field.cache])) missing.push({ label: field.label, value: config[field.key] });
    }
    (config.loraRules || []).forEach((rule) => {
        // Named, not numbered: a stack can be long, and "LoRA rule 14" tells
        // the user nothing about which row to go and look at.
        if (isMissing(rule?.model, caches.cachedLoRAs)) {
            missing.push({ label: `Style LoRA ${loraDisplayName(rule.model)}`, value: rule.model });
        }
    });
    // The universal rows are reported here too: they render through this
    // config as much as its own do, and a missing file fails the generation
    // whichever list it came from.
    (caches.triggerLoras || []).forEach((row) => {
        if (!Array.isArray(row?.bases) || !row.bases.includes(config.baseModel)) return;
        if (isMissing(row?.model, caches.cachedLoRAs)) {
            missing.push({ label: `Trigger LoRA ${loraDisplayName(row.model)}`, value: row.model });
        }
    });
    return missing;
}
