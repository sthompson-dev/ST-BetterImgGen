// ============================================================
// LoRA stack: which LoRAs apply to a prompt, what they add to it, and how
// they are chained onto a ComfyUI workflow.
//
// Pure module, no SillyTavern imports, so it can be tested with
// `node --test tests/lora-stack.test.js`.
//
// A generation's stack is composed from three sources:
//
//   style      the config's own `loraRules`, which apply to every image it makes
//   trigger    the universal `triggerLoras`, which apply to a config whose base
//              model they are ticked for, when a keyword turns up in the prompt
//   character  one row per character the prompt named, from the character store
//
// `composeStack` merges them into one ordered array — style rows first (Q29),
// character rows last —
// where each row carries an `origin` saying which list it came from. From
// there on the stack is one thing: it is what gets recorded against the image,
// what the workbench edits, and what is written into the workflow.
//
// Rows that apply are chained in array order onto the checkpoint's MODEL and
// CLIP outputs, each at its own strength, and their activation tags are
// prepended to the positive prompt. We inject those ourselves rather than
// reading them back out of a loader node, so no particular node pack or
// workflow wiring is required.
// ============================================================

import { splitLoraList, normalizeStackRow } from './settings-model.js';

/** Escape a string for literal use inside a RegExp. */
function escapeRegExp(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Match `phrase` as a whole phrase, so a `cow` keyword does not fire on
 * `cowboy`. Boundaries are "not a letter, digit or underscore" in the Unicode
 * sense, which keeps non-Latin tags working.
 */
export function containsPhrase(haystack, phrase) {
    if (!phrase) return false;
    const boundary = '[^\\p{L}\\p{N}_]';
    return new RegExp(`(^|${boundary})${escapeRegExp(phrase)}($|${boundary})`, 'iu').test(String(haystack ?? ''));
}

/** A finite strength, defaulting to 1.0 for anything unusable. */
export function loraStrength(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : 1.0;
}

/** The CLIP strength actually sent: a linked row drives both from `sm`. */
export function loraClipStrength(rule) {
    return rule?.linked ? loraStrength(rule.sm) : loraStrength(rule.sc);
}

/** The short name of a LoRA file, for headers and messages. */
export function loraDisplayName(model) {
    if (!model) return '— no LoRA chosen —';
    return String(model).split(/[\\/]/).pop().replace(/\.safetensors$/i, '');
}

/**
 * What to call a LoRA on screen: the user's nickname for the file, falling
 * back to the stemmed filename.
 *
 * Nicknames are keyed by the filename exactly as ComfyUI lists it, so a row
 * pointing at the same file reads the same wherever it turns up — a config's
 * style stack, the universal trigger list, a character, the workbench.
 *
 * @param {string} model    the LoRA filename
 * @param {object} [labels] the stored `loraLabels` map
 */
export function loraLabel(model, labels) {
    // No file, no name to give it: a row with nothing chosen says so, whatever
    // an empty key in the map might claim.
    if (!model) return loraDisplayName(model);
    const nick = labels && typeof labels === 'object'
        ? String(labels[model] ?? '').trim()
        : '';
    return nick || loraDisplayName(model);
}

/** Does the nickname or the filename contain `query`? For filter boxes. */
export function loraMatchesText(model, labels, query) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return true;
    return `${model || ''} ${loraLabel(model, labels)}`.toLowerCase().includes(q);
}

/** Does any of this row's keywords appear in the prompt as a whole phrase? */
export function matchLoraKeywords(prompt, rule) {
    const keywords = splitLoraList(rule?.keywords);
    if (keywords.length === 0) return false;
    return keywords.some(kw => containsPhrase(prompt, kw));
}

/** What a row is, for logs and labels: `always`, `triggered` or `character`. */
export function stackRowKind(rule) {
    if (rule?.origin === 'character') return 'character';
    return isTriggerRow(rule) ? 'triggered' : 'always';
}

/**
 * Is this row one that waits for a keyword?
 *
 * `origin` is what says so now. `mode` is still read for stacks recorded
 * against an image before the split, which must keep re-rendering the way they
 * were made rather than suddenly applying every row to everything.
 */
export function isTriggerRow(rule) {
    if (rule?.origin) return rule.origin === 'trigger';
    return rule?.mode === 'keyword';
}

/**
 * Q26: the trigger LoRAs a config can use at all — switched on, with a file,
 * and ticked for that config's base model. A row with no base ticked covers
 * nothing and so fires for no config; that is the point of it, not an oversight
 * to paper over with a wildcard.
 */
export function eligibleTriggerLoras(triggerLoras, baseModel) {
    return (Array.isArray(triggerLoras) ? triggerLoras : []).filter(row => (
        row && row.on !== false && !!row.model
        && Array.isArray(row.bases) && row.bases.includes(baseModel)
    ));
}

/**
 * The stack rows one generation's character LoRAs become.
 *
 * `fired` is what `resolveCharacterPlaceholders` reported: the characters this
 * prompt named whose LoRA applies to the generating config. The id is derived
 * from the name rather than rolled, so the same character always produces the
 * same row and an image reopened later lines its rows up with the store.
 *
 * The row carries no activation tags. The character's keyword already went
 * into the prompt where their tags were substituted, and prepending it a
 * second time would silently double its weight.
 */
export function characterStackRows(fired) {
    return (Array.isArray(fired) ? fired : [])
        .filter(c => c && c.model)
        .map(c => normalizeStackRow({
            id: `char_${String(c.name).trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '_')}`,
            model: c.model,
            on: true,
            sm: c.sm,
            sc: c.sc,
            linked: c.linked,
            triggers: '',
            keywords: '',
            origin: 'character',
            char: c.name,
            keyword: c.keyword,
        }));
}

/**
 * The whole stack for one generation: the config's style rows, then the
 * trigger rows its base model allows (Q29), then one row per character the
 * prompt named.
 *
 * Order is not cosmetic — it is the order the LoRAs are chained in and the
 * order their activation tags are prepended in. Style first, because the style
 * rows are the config's identity and the triggered content layers onto it;
 * character last, so a likeness gets the final word over the scene.
 */
export function composeStack(styleRules, triggerLoras, baseModel, characterRows = []) {
    const style = (Array.isArray(styleRules) ? styleRules : [])
        .map(rule => normalizeStackRow({ ...rule, origin: 'style' }));
    const trigger = eligibleTriggerLoras(triggerLoras, baseModel)
        .map(row => normalizeStackRow({ ...row, origin: 'trigger' }));
    const character = (Array.isArray(characterRows) ? characterRows : [])
        .map(row => normalizeStackRow({ ...row, origin: 'character' }));
    return [...style, ...trigger, ...character];
}

/**
 * The rows of a composed stack that apply to this prompt, in stack order.
 *
 * A row with no LoRA chosen is skipped rather than sent to ComfyUI as an empty
 * filename, which would fail the whole prompt.
 */
export function selectActiveLoras(rules, prompt) {
    return (Array.isArray(rules) ? rules : []).filter((rule) => {
        if (!rule || rule.on === false || !rule.model) return false;
        if (isTriggerRow(rule)) return matchLoraKeywords(prompt, rule);
        return true;
    });
}

/**
 * Prepend the trigger words of the applying rows to the prompt.
 *
 * Front rather than back: trigger words behave as style conditioning, which is
 * where the rest of the prompt's style lives (`stylePrefix`). A trigger the
 * prompt already contains is not added twice — the LLM may well have written
 * it itself, and a duplicated tag silently doubles its weight.
 */
export function applyLoraTriggers(prompt, activeRules) {
    const additions = pendingLoraTriggers(prompt, activeRules);
    if (additions.length === 0) return String(prompt ?? '');
    return `${additions.join(', ')}, ${prompt}`;
}

/**
 * The trigger words `applyLoraTriggers` would add to this prompt, in order.
 *
 * Separate from applying them because the workbench shows the user what the
 * stack is about to contribute while they are still editing, and reading that
 * back out of the finished string would mean trusting its punctuation.
 */
export function pendingLoraTriggers(prompt, activeRules) {
    const seen = new Set();
    const additions = [];
    for (const rule of activeRules || []) {
        for (const trigger of splitLoraList(rule.triggers)) {
            const key = trigger.toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            if (containsPhrase(prompt, trigger)) continue;
            additions.push(trigger);
        }
    }
    return additions;
}

/** One line per active row, for the console: `name @ 0.4/0.4 (always)`. */
export function describeLoraStack(activeRules) {
    return (activeRules || [])
        .map((r) => {
            const kind = r.origin === 'character' ? `character: ${r.char}` : stackRowKind(r);
            return `${loraDisplayName(r.model)} @ ${loraStrength(r.sm)}/${loraClipStrength(r)} (${kind})`;
        })
        .join(' → ');
}

// ── Telling the LLM which themes are available ────────────
//
// A trigger LoRA only applies if its keyword turns up in the prompt, which
// until now was left to chance: the LLM had no idea the row existed. A row
// with `useWhen` filled in is described to the LLM before it writes, through
// the `[[loras]]` placeholder in a mode's instruction.
//
// The line is composed here rather than typed whole by the user, so the
// keyword the LLM is told to write is by construction the keyword
// `matchLoraKeywords` listens for. A free-text line could drift from the
// row's keywords, and the failure is silent: the model writes the word it was
// given, nothing matches, and the LoRA never loads.
//
// Everything here is answered for one config, because the answer depends on
// its base model: a row for Pony has nothing to say to an Illustrious config,
// and listing it would have the LLM aim for a keyword that cannot fire.

/**
 * The rows described to the LLM for this config, in list order.
 *
 * A row needs to be usable here (Q26), to have keywords to be named by, and
 * `useWhen` to be explained by — see `unnameableTriggerLoras` for the
 * half-filled case.
 */
export function guidedTriggerLoras(triggerLoras, baseModel) {
    return eligibleTriggerLoras(triggerLoras, baseModel).filter(row => (
        String(row.useWhen || '').trim() !== '' && splitLoraList(row.keywords).length > 0
    ));
}

/**
 * Rows the user clearly meant to describe but that cannot be: `useWhen` is
 * written and the keywords are not, so there is no word to tell the LLM to
 * use. Reported in the panel rather than dropped in silence.
 */
export function unnameableTriggerLoras(triggerLoras, baseModel) {
    return eligibleTriggerLoras(triggerLoras, baseModel).filter(row => (
        String(row.useWhen || '').trim() !== '' && splitLoraList(row.keywords).length === 0
    ));
}

/**
 * Rows that can never fire for any config, because no base model is ticked.
 * Not specific to a config, so the panel can mark them wherever it is open.
 */
export function deadTriggerLoras(triggerLoras) {
    return (Array.isArray(triggerLoras) ? triggerLoras : []).filter(row => (
        row && row.on !== false && !!row.model && (!Array.isArray(row.bases) || row.bases.length === 0)
    ));
}

/**
 * The lines `[[loras]]` becomes, as `{ keywords, useWhen, models }`.
 *
 * Q27 keeps the list flat — one row per LoRA file — so one idea can be two
 * rows: a dungeon LoRA for Illustrious and another for Pony, sharing a
 * keyword. Rows with the same keywords collapse into a single line here, or
 * the LLM would be told to write "dungeon" twice and the second line would
 * contradict nothing while using up its attention.
 *
 * The first row's `useWhen` wins. Two rows for one keyword describing
 * different conditions is a contradiction the user has to resolve; picking one
 * is at least stable between generations.
 */
export function loraGuidanceEntries(triggerLoras, baseModel) {
    const byKeywords = new Map();
    for (const row of guidedTriggerLoras(triggerLoras, baseModel)) {
        const keywords = splitLoraList(row.keywords);
        const key = keywords.join('|').toLowerCase();
        const seen = byKeywords.get(key);
        if (seen) {
            seen.models.push(row.model);
            continue;
        }
        byKeywords.set(key, { keywords, useWhen: String(row.useWhen).trim(), models: [row.model] });
    }
    return [...byKeywords.values()];
}

/** One line per described row: `dungeon, dungeon crawl - the location is …`. */
export function loraGuidanceLines(triggerLoras, baseModel) {
    return loraGuidanceEntries(triggerLoras, baseModel)
        .map(entry => `${entry.keywords.join(', ')} - ${entry.useWhen}`);
}

/** The whole block `[[loras]]` becomes, or '' when no row qualifies. */
export function buildLoraGuidance(triggerLoras, baseModel) {
    return loraGuidanceLines(triggerLoras, baseModel).join('\n');
}

// ── Applying the stack to a workflow ──────────────────────
//
// Primary path: the workflow holds a PixaromaLoraLoader, and we rewrite the
// LoRA list in its `LoraLoaderState` input. The node's own frontend keeps the
// editable copy on `node.properties.loraLoaderState` and derives this one at
// queue time; the extension POSTs straight to /prompt, so it writes this one.
//
// The shape must match the node's own `promptState()` EXACTLY:
//
//   { version, sep, cacheMode, loras: [{ name, on, sm, sc, triggers }] }
//
// Per-row ids and cosmetic preferences are deliberately absent. The node
// strips them so that a colour pick cannot change its cache signature; adding
// anything here would change that signature on every generation and reload
// every LoRA each time, throwing away `cacheMode: "last"`.

export const PIXAROMA_CLASS = 'PixaromaLoraLoader';
export const PIXAROMA_STATE_INPUT = 'LoraLoaderState';
const SUPPORTED_STATE_VERSION = 1;

const CHECKPOINT_CLASSES = ['CheckpointLoaderSimple', 'CheckpointLoader'];

/** The id of the workflow's PixaromaLoraLoader, or null. */
export function findPixaromaNode(workflow) {
    for (const [nodeId, node] of Object.entries(workflow || {})) {
        if (node?.class_type === PIXAROMA_CLASS) return nodeId;
    }
    return null;
}

/**
 * Parse the node's state. Returns the envelope and rows, or null when the
 * state is missing or unreadable — the caller decides whether that is fatal.
 */
export function parsePixaromaState(raw) {
    if (typeof raw !== 'string' || !raw.trim()) return null;
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return null;
    }
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.loras)) return null;
    return parsed;
}

/** One row in the node's own prompt shape. Nothing else may be added. */
function stateRow(name, on, sm, sc, triggers) {
    return { name, on, sm, sc, triggers };
}

/**
 * Build the replacement state.
 *
 * Our rows come first, in panel order, because that order is the order the
 * LoRAs are applied and the panel's ↑/↓ buttons are what set it. Rows already
 * in the node that we do not manage are kept, switched off: they stay visible
 * in ComfyUI for later use but cannot affect a generation.
 */
export function buildPixaromaState(previous, rules, activeRules) {
    const active = new Set(activeRules.map(r => r.model));
    const ours = (rules || []).filter(r => r && r.model);
    const ourNames = new Set(ours.map(r => r.model));

    const loras = ours.map(r => stateRow(
        r.model,
        active.has(r.model),
        loraStrength(r.sm),
        loraClipStrength(r),
        splitLoraList(r.triggers),
    ));

    for (const row of (previous?.loras || [])) {
        if (!row || typeof row.name !== 'string' || !row.name) continue;
        if (ourNames.has(row.name)) continue;
        loras.push(stateRow(row.name, false, row.sm ?? 1, row.sc ?? 1,
            Array.isArray(row.triggers) ? row.triggers : []));
    }

    return {
        version: previous?.version ?? SUPPORTED_STATE_VERSION,
        sep: typeof previous?.sep === 'string' ? previous.sep : ', ',
        cacheMode: typeof previous?.cacheMode === 'string' ? previous.cacheMode : 'last',
        loras,
    };
}

/**
 * Rewrite the PixaromaLoraLoader's state in place.
 * @returns {{ written: number, kept: number }}
 */
export function writePixaromaState(workflow, nodeId, rules, activeRules) {
    const node = workflow[nodeId];
    const previous = parsePixaromaState(node.inputs?.[PIXAROMA_STATE_INPUT]);

    // An unreadable state is recoverable — we are about to replace the list
    // anyway. An unexpected *version* is not: the fields we write may have
    // moved, and a silently wrong stack is worse than a stopped generation.
    if (previous && previous.version !== SUPPORTED_STATE_VERSION) {
        throw new Error(
            `The LoRA Loader node in this workflow reports state version ${previous.version}, `
            + `but this extension only knows version ${SUPPORTED_STATE_VERSION}. Its format has `
            + 'probably changed in a node-pack update. Update the extension, or switch the LoRA '
            + 'rows off to generate without them.',
        );
    }

    const state = buildPixaromaState(previous, rules, activeRules);
    node.inputs = { ...node.inputs, [PIXAROMA_STATE_INPUT]: JSON.stringify(state) };
    return {
        written: state.loras.filter(r => r.on).length,
        kept: state.loras.length,
    };
}

// ── Fallback: our own LoraLoader chain ────────────────────
//
// Only for a workflow with no PixaromaLoraLoader in it. Chains plain
// LoraLoader nodes onto the checkpoint and rewires whatever read it.

function findCheckpointOutput(workflow, socket, fallbackIndex) {
    for (const [nodeId, node] of Object.entries(workflow)) {
        if (!CHECKPOINT_CLASSES.includes(node?.class_type)) continue;
        const outputs = Array.isArray(node.outputs) ? node.outputs : [];
        for (let i = 0; i < outputs.length; i++) {
            const out = outputs[i];
            if (out === socket || (out && typeof out === 'object' && out.name === socket)) {
                return { nodeId, outputIndex: i };
            }
        }
        return { nodeId, outputIndex: fallbackIndex };
    }
    return null;
}

export function findModelOutputNode(workflow) {
    return findCheckpointOutput(workflow, 'MODEL', 0);
}

export function findClipOutputNode(workflow) {
    return findCheckpointOutput(workflow, 'CLIP', 1);
}

export function injectLoraChain(workflow, activeRules) {
    if (!activeRules || activeRules.length === 0) return workflow;

    const modelOutput = findModelOutputNode(workflow);
    const clipOutput = findClipOutputNode(workflow);
    if (!modelOutput || !clipOutput) {
        const names = activeRules.map(r => loraDisplayName(r.model)).join(', ');
        throw new Error(
            `${activeRules.length} LoRA${activeRules.length === 1 ? '' : 's'} should apply (${names}), `
            + 'but this workflow has neither a LoRA Loader node nor a CheckpointLoaderSimple / '
            + 'CheckpointLoader to chain them onto. Switch those rows off, or load a workflow that '
            + 'has one.',
        );
    }

    let modelId = modelOutput.nodeId;
    let modelIndex = modelOutput.outputIndex;
    let clipId = clipOutput.nodeId;
    let clipIndex = clipOutput.outputIndex;

    const loraNodeIds = new Set();
    activeRules.forEach((rule, i) => {
        const loraId = `better-img-gen-lora-${i}`;
        workflow[loraId] = {
            class_type: 'LoraLoader',
            inputs: {
                lora_name: rule.model,
                strength_model: loraStrength(rule.sm),
                strength_clip: loraClipStrength(rule),
                model: [modelId, modelIndex],
                clip: [clipId, clipIndex],
            },
        };
        loraNodeIds.add(loraId);
        modelId = loraId;
        modelIndex = 0;
        clipId = loraId;
        clipIndex = 1;
    });

    for (const [nodeId, node] of Object.entries(workflow)) {
        if (loraNodeIds.has(nodeId) || !node?.inputs) continue;
        for (const [inputName, inputValue] of Object.entries(node.inputs)) {
            if (!Array.isArray(inputValue) || inputValue.length !== 2) continue;
            const [srcNodeId, srcOutputIndex] = inputValue;
            if (srcNodeId === modelOutput.nodeId && srcOutputIndex === modelOutput.outputIndex) {
                node.inputs[inputName] = [modelId, modelIndex];
            } else if (srcNodeId === clipOutput.nodeId && srcOutputIndex === clipOutput.outputIndex) {
                node.inputs[inputName] = [clipId, clipIndex];
            }
        }
    }
    return workflow;
}

/**
 * Put the stack into the workflow by whichever route it supports.
 *
 * Never both: a Pixaroma node left loading LoRAs while we also chain our own
 * would apply every LoRA twice, at roughly double strength.
 *
 * @returns {{ mode: 'pixaroma'|'chain'|'none', applied: number, nodeId?: string }}
 */
export function applyLoraStack(workflow, rules, activeRules) {
    const pixaromaId = findPixaromaNode(workflow);
    if (pixaromaId) {
        const { written } = writePixaromaState(workflow, pixaromaId, rules, activeRules);
        return { mode: 'pixaroma', applied: written, nodeId: pixaromaId };
    }
    if (!activeRules || activeRules.length === 0) return { mode: 'none', applied: 0 };
    injectLoraChain(workflow, activeRules);
    return { mode: 'chain', applied: activeRules.length };
}

// ── Trigger-word suggestions ──────────────────────────────

/**
 * Tags that turn up in almost every anime LoRA's training set. They are
 * subject matter, not trigger words, so they are never highlighted however
 * often they appear.
 */
const COMMON_TAGS = new Set([
    '1girl', 'solo', 'breasts', 'nipples', 'large breasts', 'smile', 'navel', 'underwear',
    'bra', 'panties', 'thighs', 'looking at viewer', 'long hair', 'black hair', 'white hair',
    'ass', 'blush', 'simple background', 'thighhighs', 'pantyhose', 'dark skin',
    'dark-skinned female', 'thick thighs', 'hetero', 'penis', '1boy', 'jewelry', 'lips',
    'watercolor', 'solo focus', 'nude', 'open mouth',
]);

/**
 * Rank a LoRA's tag counts for the trigger-word dialog. A real trigger word is
 * usually an invented token present on nearly every training image, so a tag is
 * flagged `likely` when it is not common subject matter and appears on at least
 * three quarters as many images as the most frequent tag does.
 *
 * `tags` is the descending `[tag, count]` list read from `ss_tag_frequency`.
 *
 * @returns {{tag: string, count: number, likely: boolean}[]}
 */
export function markLikelyTriggers(tags) {
    const rows = (Array.isArray(tags) ? tags : [])
        .map(entry => (Array.isArray(entry) ? entry : [entry, 0]))
        .filter(([tag]) => typeof tag === 'string' && tag.trim() !== '')
        .map(([tag, count]) => ({ tag: String(tag), count: Number(count) || 0 }));
    const top = rows.reduce((max, r) => Math.max(max, r.count), 0);
    return rows.map(r => ({
        ...r,
        likely: !COMMON_TAGS.has(r.tag.toLowerCase()) && top > 0 && r.count >= top * 0.75,
    }));
}
