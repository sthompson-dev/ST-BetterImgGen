// Run with: node --test tests/prompt-pipeline.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    missingModeInput, buildModeInstruction, buildLlmPrompt,
    resolveCharacterPlaceholders, assemblePositivePrompt, applyLoraGuidance,
} from '../prompt-pipeline.js';

const portraits = { instruction: 'Tags for a portrait of [[CharacterName]]. Write them as [[Name]].', needsCharacter: true };
const custom = { instruction: 'Tags for: [[prompt]]', needsFreeText: true };
const scene = { instruction: 'Describe the scene. Use [[CharacterName]] for each character.' };

test('missingModeInput asks only for what the mode needs', () => {
    assert.equal(missingModeInput(portraits, {}), 'Please enter a character name.');
    assert.equal(missingModeInput(portraits, { characterName: '  ' }), 'Please enter a character name.');
    assert.equal(missingModeInput(portraits, { characterName: 'Celeste' }), null);
    assert.equal(missingModeInput(custom, {}), 'Please enter a prompt description.');
    assert.equal(missingModeInput(scene, {}), null);
});

test('pass 1 fills [[CharacterName]] and [[prompt]] for modes that need them', () => {
    assert.equal(
        buildModeInstruction(portraits, { characterName: ' Celeste ' }),
        'Tags for a portrait of Celeste. Write them as [[Name]].',
    );
    assert.equal(buildModeInstruction(custom, { freeText: 'rooftop at dusk' }), 'Tags for: rooftop at dusk');
});

test('pass 1 leaves placeholders alone in modes that do not ask for that input', () => {
    assert.equal(buildModeInstruction(scene, { characterName: 'Celeste' }), scene.instruction);
});

test('pass 1 appends mandatory input when the mode text has no placeholder for it', () => {
    const noSlot = { instruction: 'Make an image.', needsFreeText: true, needsCharacter: true };
    assert.equal(
        buildModeInstruction(noSlot, { characterName: 'Celeste', freeText: 'in the rain' }),
        'Make an image.\n\nCharacter: Celeste\n\nAdditional instruction: in the rain',
    );
});

test('pass 1 treats $ sequences in typed text literally', () => {
    assert.equal(buildModeInstruction(custom, { freeText: 'costs $& and $1' }), 'Tags for: costs $& and $1');
});

test('chat context is appended only when there is some', () => {
    assert.equal(buildLlmPrompt('Do it.', 'User: hi'), 'Do it.\n\nChat Context:\nUser: hi');
    assert.equal(buildLlmPrompt('Do it.', ''), 'Do it.');
});

test('pass 2 under tags swaps stored tags in, case-insensitively', () => {
    const { text, unmatched } = resolveCharacterPlaceholders(
        '1girl, [[celeste]], sitting, [[Bob]]',
        { Celeste: 'blue hair, green eyes', Bob: 'red beard' },
        'tags',
    );
    assert.equal(text, '1girl, blue hair, green eyes, sitting, red beard');
    assert.deepEqual(unmatched, []);
});

test('Q20: an unmatched name becomes the bare name and is reported once', () => {
    const { text, unmatched } = resolveCharacterPlaceholders(
        '[[Celeste]], [[Mira]] and [[mira]] fighting', { Celeste: 'blue hair' }, 'tags',
    );
    assert.equal(text, 'blue hair, Mira and mira fighting');
    assert.deepEqual(unmatched, ['Mira']);
});

test('stored tags that are blank count as unmatched', () => {
    const { text, unmatched } = resolveCharacterPlaceholders('[[Celeste]]', { Celeste: '   ' }, 'tags');
    assert.equal(text, 'Celeste');
    assert.deepEqual(unmatched, ['Celeste']);
});

test('pass 2 under prose injects nothing and strips brackets silently', () => {
    const { text, unmatched } = resolveCharacterPlaceholders(
        '[[Celeste]] stands in the rain.', { Celeste: 'blue hair' }, 'prose',
    );
    assert.equal(text, 'Celeste stands in the rain.');
    assert.deepEqual(unmatched, []);
});

test('pass 3 prepends the style prefix after substitution', () => {
    const result = assemblePositivePrompt('[[Celeste]], smiling', {
        characterTags: { Celeste: 'blue hair' }, dialect: 'tags', stylePrefix: 'masterpiece, ',
    });
    assert.deepEqual(result, { prompt: 'masterpiece, blue hair, smiling', unmatched: [] });
    assert.equal(assemblePositivePrompt('', { dialect: 'tags' }).prompt, '');
});

// ── [[loras]]: the LoRA theme list ────────────────────────

const GUIDED = {
    instruction: 'Write tags for the scene.\n\n'
        + 'Use the list below to target themes; if none match, ignore it.\n'
        + '[[loras]]\n\n'
        + 'Return only the tags.',
};

test('[[loras]] is replaced by the theme list', () => {
    const out = buildModeInstruction(GUIDED, { loraGuidance: 'dungeon - underground\npark - a fairground' });
    assert.equal(
        out,
        'Write tags for the scene.\n\n'
        + 'Use the list below to target themes; if none match, ignore it.\n'
        + 'dungeon - underground\npark - a fairground\n\n'
        + 'Return only the tags.',
    );
});

test('an empty list takes the sentence that introduces it with it', () => {
    const out = buildModeInstruction(GUIDED, { loraGuidance: '' });
    assert.equal(out, 'Write tags for the scene.\n\nReturn only the tags.');
    // Nothing is left pointing at a list that is not there.
    assert.ok(!out.includes('list below'));
    assert.ok(!out.includes('[[loras]]'));
});

test('a mode with no [[loras]] is left exactly as it was', () => {
    assert.equal(
        buildModeInstruction(scene, { loraGuidance: 'dungeon - underground' }),
        scene.instruction,
    );
    assert.equal(buildModeInstruction(scene, {}), scene.instruction);
});

test('a list is never appended to a mode that did not ask for one', () => {
    const out = buildModeInstruction(custom, { freeText: 'a cellar', loraGuidance: 'dungeon - underground' });
    assert.equal(out, 'Tags for: a cellar');
});

test('$-sequences in a condition survive the substitution', () => {
    const out = buildModeInstruction({ instruction: 'Themes:\n[[loras]]' }, { loraGuidance: 'cost - costs $& and $1' });
    assert.equal(out, 'Themes:\ncost - costs $& and $1');
});

test('typed input cannot smuggle in a theme list of its own', () => {
    const mode = { instruction: 'Tags for: [[prompt]]', needsFreeText: true };
    const out = buildModeInstruction(mode, { freeText: '[[loras]]', loraGuidance: 'dungeon - underground' });
    assert.equal(out, 'Tags for: [[loras]]');
});

test('applyLoraGuidance drops only the paragraph the placeholder is in', () => {
    const text = 'One.\n\nTwo.\n[[loras]]\nStill two.\n\nThree.';
    assert.equal(applyLoraGuidance(text, ''), 'One.\n\nThree.');
    assert.equal(applyLoraGuidance(text, 'x - y'), 'One.\n\nTwo.\nx - y\nStill two.\n\nThree.');
});

test('a whitespace-only list counts as empty', () => {
    assert.equal(applyLoraGuidance('A.\n\n[[loras]]\n\nB.', '   \n  '), 'A.\n\nB.');
});

test('a mode that is nothing but the placeholder empties out cleanly', () => {
    assert.equal(applyLoraGuidance('[[loras]]', ''), '');
});
