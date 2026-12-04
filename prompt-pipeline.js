// ============================================================
// Prompt pipeline: the replacement rules between a mode's text and the
// positive prompt sent to ComfyUI.
//
// Pure module, no SillyTavern imports, so it can be tested with
// `node --test tests/prompt-pipeline.test.js`.
//
// Passes, in order:
//   1. Input substitution on the mode's instruction, before the LLM call:
//      [[prompt]] → typed text, [[CharacterName]] → typed character name.
//   2. Character substitution on the LLM's output: [[Name]] → stored tags,
//      only under the `tags` dialect. Unmatched names become the bare name.
//   3. Style prefix prepended.
//   (4. %placeholders% in the workflow JSON — handled in index.js.)
// ============================================================

const PROMPT_PLACEHOLDER = /\[\[prompt\]\]/g;
const CHARACTER_NAME_PLACEHOLDER = /\[\[CharacterName\]\]/g;
const BRACKETED_NAME = /\[\[([^\[\]]+)\]\]/g;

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
 */
export function buildModeInstruction(mode, { characterName = '', freeText = '' } = {}) {
    let instruction = typeof mode.instruction === 'string' ? mode.instruction : '';
    const name = characterName.trim();
    const text = freeText.trim();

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
 * Pass 2. Replace each [[Name]] in the LLM's output.
 *
 * Under `tags`, a name with stored tags becomes those tags (matched
 * case-insensitively); a name without becomes the bare name and is reported
 * in `unmatched`. Under `prose` no tags are injected and every bracketed name
 * becomes the bare name.
 *
 * @returns {{ text: string, unmatched: string[] }}
 */
export function resolveCharacterPlaceholders(text, characterTags, dialect) {
    const byLowerName = new Map(
        Object.entries(characterTags || {})
            .filter(([, tags]) => typeof tags === 'string' && tags.trim())
            .map(([name, tags]) => [name.toLowerCase(), tags.trim()]),
    );
    const unmatched = [];
    const resolved = String(text || '').replace(BRACKETED_NAME, (_, rawName) => {
        const name = rawName.trim();
        if (dialect !== 'tags') return name;
        const tags = byLowerName.get(name.toLowerCase());
        if (tags) return tags;
        if (!unmatched.some(n => n.toLowerCase() === name.toLowerCase())) unmatched.push(name);
        return name;
    });
    return { text: resolved, unmatched };
}

/** Passes 2 and 3: the positive prompt, before LoRA rules and the workflow. */
export function assemblePositivePrompt(llmOutput, { characterTags, dialect, stylePrefix }) {
    const { text, unmatched } = resolveCharacterPlaceholders(llmOutput, characterTags, dialect);
    return { prompt: (stylePrefix || '') + text, unmatched };
}
