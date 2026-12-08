// ============================================================
// Prompt pipeline: the replacement rules between a mode's text and the
// positive prompt sent to ComfyUI.
//
// Pure module, no SillyTavern imports, so it can be tested with
// `node --test tests/prompt-pipeline.test.js`.
//
// Passes, in order:
//   1. Input substitution on the mode's instruction, before the LLM call:
//      [[loras]] → the LoRA theme list, [[prompt]] → typed text,
//      [[CharacterName]] → typed character name.
//   2. Character substitution on the LLM's output: [[Name]] → that
//      character's LoRA keyword and stored tags, only under the `tags`
//      dialect. Unmatched names become the bare name.
//   3. Style prefix prepended.
//   (4. %placeholders% in the workflow JSON — handled in index.js.)
// ============================================================

import { normalizeCharacter, characterLoraApplies } from './settings-model.js';

const PROMPT_PLACEHOLDER = /\[\[prompt\]\]/g;
const CHARACTER_NAME_PLACEHOLDER = /\[\[CharacterName\]\]/g;
const BRACKETED_NAME = /\[\[([^\[\]]+)\]\]/g;

export const LORA_PLACEHOLDER = '[[loras]]';

/**
 * Put the LoRA theme list where `[[loras]]` sits.
 *
 * With nothing to list, the placeholder's whole paragraph goes with it. The
 * text around it is a sentence introducing a list — "use the list below to
 * target specific themes" — and leaving that behind pointing at nothing is
 * worse than losing it, which is the state every mode is in until the first
 * `Use when` is filled in. A paragraph is what the user sees as the unit: the
 * run of lines between blank lines.
 *
 * split/join rather than String.replace: a `$&` or `$1` in the user's own
 * `Use when` text would otherwise be read as a replacement pattern.
 */
export function applyLoraGuidance(instruction, guidance) {
    const text = String(instruction || '');
    if (!text.includes(LORA_PLACEHOLDER)) return text;
    const block = String(guidance || '').trim();
    if (block) return text.split(LORA_PLACEHOLDER).join(block);
    return text
        .split(/\n[ \t]*\n/)
        .filter(paragraph => !paragraph.includes(LORA_PLACEHOLDER))
        .join('\n\n')
        .trim();
}

/**
 * What a mode still needs from the user before it can run.
 * @returns {string|null} A message for the user, or null when ready.
 */
export function missingModeInput(mode, { characterName = '', freeText = '' } = {}) {
    if (mode.needsCharacter && !characterName.trim()) return 'Please enter a character name.';
    if (mode.needsFreeText && !freeText.trim()) return 'Please enter a prompt description.';
    return null;
}

/**
 * Pass 1. Fill the mode's input placeholders. Typed input is mandatory for a
 * mode that asks for it: if the mode's text has no placeholder for it, the
 * input is appended rather than silently dropped.
 *
 * `loraGuidance` is the block `[[loras]]` becomes, from `buildLoraGuidance`.
 * Unlike the two inputs it is never appended when the mode has no placeholder
 * for it: that is how a mode opts out, and appending would change what every
 * existing mode sends the moment one LoRA row is described.
 */
export function buildModeInstruction(mode, { characterName = '', freeText = '', loraGuidance = '' } = {}) {
    let instruction = typeof mode.instruction === 'string' ? mode.instruction : '';
    const name = characterName.trim();
    const text = freeText.trim();

    // Before the typed input, so text the user types can neither introduce the
    // placeholder nor land inside the list.
    instruction = applyLoraGuidance(instruction, loraGuidance);

    if (mode.needsCharacter) {
        if (instruction.includes('[[CharacterName]]')) {
            instruction = instruction.replace(CHARACTER_NAME_PLACEHOLDER, () => name);
        } else {
            instruction += `\n\nCharacter: ${name}`;
        }
    }
    if (mode.needsFreeText) {
        if (instruction.includes('[[prompt]]')) {
            instruction = instruction.replace(PROMPT_PLACEHOLDER, () => text);
        } else {
            instruction += `\n\nAdditional instruction: ${text}`;
        }
    }
    return instruction;
}

/** The text sent to the LLM: the instruction, plus chat context when the mode uses it. */
export function buildLlmPrompt(instruction, chatContext) {
    if (instruction && chatContext) return instruction + '\n\nChat Context:\n' + chatContext;
    return instruction || '';
}

/**
 * Pass 2. Replace each [[Name]] in the LLM's output, and decide which
 * character LoRAs this prompt has called for.
 *
 * Under `tags`, a name the store knows becomes that character's LoRA keyword
 * followed by their stored tags, matched case-insensitively. The keyword goes
 * here rather than at the front of the prompt, where the other LoRAs put their
 * activation tags: in a two-character image a token floating at the front
 * belongs to nobody, and next to her tags it has a chance of binding to her.
 *
 * It is also the only place a character can be detected at all. A moment later
 * the name is gone — it *is* the tags now — so the rows are reported here, in
 * `fired`, and travel with the prompt from there on.
 *
 * A character with a LoRA but no tags is a complete setup, not an oversight:
 * the LoRA carries the likeness, and nothing is reported as unmatched. Only a
 * name with nothing to put in its place is. Under `prose` nothing is injected
 * and no LoRA fires, because this substitution is the whole mechanism.
 *
 * @param {object} characters  the stored map, keyed by name
 * @param {string} baseModel   the generating config's base model, for gating
 * @returns {{ text: string, unmatched: string[], fired: object[] }}
 */
export function resolveCharacterPlaceholders(text, characters, dialect, baseModel) {
    const byLowerName = new Map();
    for (const [rawKey, record] of Object.entries(characters || {})) {
        const name = String(rawKey).trim();
        if (name) byLowerName.set(name.toLowerCase(), { name, ...normalizeCharacter(record) });
    }

    const unmatched = [];
    const fired = [];
    const noteUnmatched = (name) => {
        if (!unmatched.some(n => n.toLowerCase() === name.toLowerCase())) unmatched.push(name);
    };

    const resolved = String(text || '').replace(BRACKETED_NAME, (_, rawName) => {
        const name = rawName.trim();
        if (dialect !== 'tags') return name;

        const record = byLowerName.get(name.toLowerCase());
        if (!record) {
            noteUnmatched(name);
            return name;
        }

        const applies = characterLoraApplies(record, baseModel);
        if (applies && !fired.some(f => f.name === record.name)) fired.push(record);

        const parts = [applies ? record.keyword.trim() : '', record.tags.trim()].filter(Boolean);
        if (parts.length === 0) {
            noteUnmatched(name);
            return name;
        }
        return parts.join(', ');
    });

    return { text: resolved, unmatched, fired };
}

/**
 * The scene a character test starts from.
 *
 * Deliberately plain: a test is of the character, so everything around her is
 * there only to give the model a composition to put her in. A busy scene would
 * make it hard to tell a bad LoRA from a bad prompt. It is the user's to edit
 * for the sitting, and is not stored.
 */
export function buildCharacterTestScene(name) {
    return `[[${name}]], solo, looking at viewer, upper body, simple background`;
}

/**
 * What one character's `[[Name]]` turns into, on its own.
 *
 * Asked by resolving a prompt that is nothing but the placeholder, rather than
 * by reimplementing the rule: the test screen's whole claim is that it shows
 * what a real generation does, and a second copy of the rule is a second
 * chance to be wrong about it.
 *
 * @returns {{ text: string, stored: boolean, fired: object[] }} `stored` is
 *   false when nothing was found to put in the name's place, which is the case
 *   the generation warns about.
 */
export function characterSubstitution(name, record, dialect, baseModel) {
    const { text, unmatched, fired } = resolveCharacterPlaceholders(
        `[[${name}]]`, { [name]: record }, dialect, baseModel);
    return { text, stored: unmatched.length === 0, fired };
}

/**
 * Everything the character test screen needs from one pass over its scene.
 *
 * The same passes 2 and 3 a generation runs, over a scene the user wrote
 * instead of over the LLM's output, and against a store holding one character.
 * `substitution` is that character's own replacement text, for the screen to
 * show beside the tag box.
 */
export function resolveCharacterTest(scene, name, record, { dialect = 'tags', baseModel = '', stylePrefix = '' } = {}) {
    const characters = { [name]: record };
    const { prompt, unmatched, fired } = assemblePositivePrompt(scene, {
        characters, dialect, stylePrefix, baseModel,
    });
    const { text: substitution, stored } = characterSubstitution(name, record, dialect, baseModel);
    return { prompt, substitution, stored, unmatched, fired };
}

/** Passes 2 and 3: the positive prompt, before LoRA rules and the workflow. */
export function assemblePositivePrompt(llmOutput, { characters, dialect, stylePrefix, baseModel }) {
    const { text, unmatched, fired } = resolveCharacterPlaceholders(llmOutput, characters, dialect, baseModel);
    return { prompt: (stylePrefix || '') + text, unmatched, fired };
}
