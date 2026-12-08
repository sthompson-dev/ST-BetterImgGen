// Run with: node --test tests/prompt-pipeline.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    missingModeInput, buildModeInstruction, buildLlmPrompt,
    resolveCharacterPlaceholders, assemblePositivePrompt, applyLoraGuidance,
    buildCharacterTestScene, characterSubstitution, resolveCharacterTest,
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
        characters: { Celeste: 'blue hair' }, dialect: 'tags', stylePrefix: 'masterpiece, ',
    });
    assert.deepEqual(result, { prompt: 'masterpiece, blue hair, smiling', unmatched: [], fired: [] });
    assert.equal(assemblePositivePrompt('', { dialect: 'tags' }).prompt, '');
});

// ── Character LoRAs ───────────────────────────────────────
//
// The keyword goes in where the tags are substituted, which is also the only
// moment a character can be recognised at all: a step later their name *is*
// the tags.

/** A character with a LoRA for Illustrious. */
const CELESTE = {
    tags: 'blue hair, green eyes',
    model: 'chars/celeste.safetensors',
    keyword: 'c3l3st3',
    bases: ['illustrious'],
    sm: 0.85,
    sc: 0.85,
    linked: true,
    on: true,
};

test('a character LoRA puts its keyword in front of that character’s tags', () => {
    const { text, fired } = resolveCharacterPlaceholders(
        '1girl, [[Celeste]], smiling', { Celeste: CELESTE }, 'tags', 'illustrious',
    );
    assert.equal(text, '1girl, c3l3st3, blue hair, green eyes, smiling');
    assert.deepEqual(fired.map(c => c.name), ['Celeste']);
});

test('a LoRA for another base is skipped, and the tags still go in', () => {
    const { text, fired, unmatched } = resolveCharacterPlaceholders(
        '[[Celeste]]', { Celeste: CELESTE }, 'tags', 'pony',
    );
    assert.equal(text, 'blue hair, green eyes');
    assert.deepEqual(fired, []);
    assert.deepEqual(unmatched, []);
});

test('a LoRA with no base ticked never fires', () => {
    const { text, fired } = resolveCharacterPlaceholders(
        '[[Celeste]]', { Celeste: { ...CELESTE, bases: [] } }, 'tags', 'illustrious',
    );
    assert.equal(text, 'blue hair, green eyes');
    assert.deepEqual(fired, []);
});

test('a switched-off LoRA never fires', () => {
    const { fired } = resolveCharacterPlaceholders(
        '[[Celeste]]', { Celeste: { ...CELESTE, on: false } }, 'tags', 'illustrious',
    );
    assert.deepEqual(fired, []);
});

test('a character with a LoRA but no tags fires, and is not reported missing', () => {
    const { text, fired, unmatched } = resolveCharacterPlaceholders(
        '[[Davan]] on a rampart', { Davan: { ...CELESTE, tags: '' } }, 'tags', 'illustrious',
    );
    assert.equal(text, 'c3l3st3 on a rampart');
    assert.deepEqual(fired.map(c => c.name), ['Davan']);
    assert.deepEqual(unmatched, []);
});

test('a character with neither tags nor a keyword is still reported missing', () => {
    const { text, fired, unmatched } = resolveCharacterPlaceholders(
        '[[Davan]]', { Davan: { ...CELESTE, tags: '', keyword: '' } }, 'tags', 'illustrious',
    );
    assert.equal(text, 'Davan');
    assert.deepEqual(fired.map(c => c.name), ['Davan']);
    assert.deepEqual(unmatched, ['Davan']);
});

test('a character named twice fires once', () => {
    const { fired } = resolveCharacterPlaceholders(
        '[[Celeste]] and [[celeste]]', { Celeste: CELESTE }, 'tags', 'illustrious',
    );
    assert.equal(fired.length, 1);
});

test('two characters both fire, in the order they are named', () => {
    const { text, fired } = resolveCharacterPlaceholders(
        '[[Marathe]] beside [[Celeste]]',
        { Celeste: CELESTE, Marathe: { ...CELESTE, tags: 'red hair', keyword: 'marathexl' } },
        'tags',
        'illustrious',
    );
    assert.equal(text, 'marathexl, red hair beside c3l3st3, blue hair, green eyes');
    assert.deepEqual(fired.map(c => c.name), ['Marathe', 'Celeste']);
});

test('a prose config neither substitutes tags nor fires a character LoRA', () => {
    const { text, fired } = resolveCharacterPlaceholders(
        '[[Celeste]] stands in the rain.', { Celeste: CELESTE }, 'prose', 'illustrious',
    );
    assert.equal(text, 'Celeste stands in the rain.');
    assert.deepEqual(fired, []);
});

test('a stored tag string still works, and brings no LoRA with it', () => {
    const { text, fired } = resolveCharacterPlaceholders(
        '[[Celeste]]', { Celeste: 'blue hair' }, 'tags', 'illustrious',
    );
    assert.equal(text, 'blue hair');
    assert.deepEqual(fired, []);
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

// ── The character test screen ────────────────────────────

const elena = {
    tags: '1girl, silver hair, braid',
    keyword: 'el3na',
    model: 'chars/elena.safetensors',
    on: true,
    bases: ['illustrious'],
    sm: 0.85, sc: 0.85, linked: true,
};

test('the default test scene puts the character where the tags go', () => {
    assert.equal(
        buildCharacterTestScene('Elena'),
        '[[Elena]], solo, looking at viewer, upper body, simple background',
    );
});

test('characterSubstitution reports what the name becomes, keyword first', () => {
    const out = characterSubstitution('Elena', elena, 'tags', 'illustrious');
    assert.equal(out.text, 'el3na, 1girl, silver hair, braid');
    assert.equal(out.stored, true);
    assert.deepEqual(out.fired.map(c => c.name), ['Elena']);
});

test('a LoRA on another base loses its keyword and does not fire', () => {
    const out = characterSubstitution('Elena', elena, 'tags', 'pony');
    assert.equal(out.text, '1girl, silver hair, braid');
    assert.equal(out.fired.length, 0);
});

test('a character with nothing stored reports the bare name', () => {
    const out = characterSubstitution('Elena', { tags: '', keyword: '', model: '' }, 'tags', 'illustrious');
    assert.equal(out.text, 'Elena');
    assert.equal(out.stored, false);
});

test('the test resolves its scene through the same passes a generation uses', () => {
    const out = resolveCharacterTest(
        buildCharacterTestScene('Elena'), 'Elena', elena,
        { dialect: 'tags', baseModel: 'illustrious', stylePrefix: 'masterpiece, ' });
    assert.equal(
        out.prompt,
        'masterpiece, el3na, 1girl, silver hair, braid, solo, looking at viewer, upper body, simple background',
    );
    assert.equal(out.substitution, 'el3na, 1girl, silver hair, braid');
    assert.deepEqual(out.fired.map(c => c.name), ['Elena']);
    assert.deepEqual(out.unmatched, []);
});

test('a scene the user has rewritten is resolved as written, placeholder or not', () => {
    const out = resolveCharacterTest('[[Elena]] in armour, [[Marathe]] behind her', 'Elena', elena,
        { dialect: 'tags', baseModel: 'illustrious' });
    assert.equal(out.prompt, 'el3na, 1girl, silver hair, braid in armour, Marathe behind her');
    // Only the character under test is in the store, so anyone else she is
    // put next to comes through as a bare name and is reported.
    assert.deepEqual(out.unmatched, ['Marathe']);
    assert.equal(resolveCharacterTest('a lighthouse at dawn', 'Elena', elena, {}).prompt, 'a lighthouse at dawn');
});

test('a prose config substitutes nothing and fires nothing', () => {
    const out = resolveCharacterTest(buildCharacterTestScene('Elena'), 'Elena', elena,
        { dialect: 'prose', baseModel: 'illustrious' });
    assert.match(out.prompt, /^Elena, solo/);
    assert.equal(out.substitution, 'Elena');
    assert.equal(out.fired.length, 0);
});
