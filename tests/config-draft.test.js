// Run with: node --test tests/config-draft.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSettings, getActiveConfig } from '../settings-model.js';
import {
    createDraft, dirtyPanels, isDirty, validateDraft, commitDraft,
    validateConfigName, uniqueName, addConfig, duplicateConfig, renameConfig, deleteConfig,
    addMode, removeMode, loadTemplateIntoMode, serverOptions, missingServerValues,
} from '../config-draft.js';

const fresh = () => normalizeSettings({}).settings;

test('a fresh draft is clean and edits mark only their own panel', () => {
    const s = fresh();
    const saved = getActiveConfig(s);
    const draft = createDraft(saved);
    assert.equal(isDirty(draft, saved), false);

    draft.steps = 30;
    assert.deepEqual([...dirtyPanels(draft, saved)], ['generation']);
    draft.modes[0].instruction = 'changed';
    draft.loraRules.push({ keywords: 'x', model: 'y', replacement: '' });
    assert.deepEqual([...dirtyPanels(draft, saved)].sort(), ['generation', 'lora', 'modes']);
});

test('the draft is a copy: editing it leaves the saved config alone', () => {
    const s = fresh();
    const saved = getActiveConfig(s);
    const draft = createDraft(saved);
    draft.modes[0].instruction = 'changed';
    assert.notEqual(saved.modes[0].instruction, 'changed');
});

test('a name change alone does not make the draft dirty', () => {
    const s = fresh();
    const saved = getActiveConfig(s);
    const draft = createDraft(saved);
    draft.name = 'Other';
    assert.equal(isDirty(draft, saved), false);
});

test('commitDraft replaces the stored config but keeps its stored name', () => {
    const s = fresh();
    const draft = createDraft(getActiveConfig(s));
    draft.steps = 42;
    draft.name = 'stale';
    commitDraft(s, draft);
    assert.equal(getActiveConfig(s).steps, 42);
    assert.equal(getActiveConfig(s).name, 'Default');
    draft.steps = 1;
    assert.equal(getActiveConfig(s).steps, 42, 'the saved copy must not alias the draft');
});

test('validateDraft wants named, distinct modes', () => {
    const draft = createDraft(getActiveConfig(fresh()));
    assert.equal(validateDraft(draft), null);
    const mode = addMode(draft);
    mode.name = '  ';
    assert.equal(validateDraft(draft), 'Every mode needs a name.');
    mode.name = 'portraits';
    assert.match(validateDraft(draft), /Two modes are named/);
});

test('config names are required and unique, ignoring case', () => {
    const s = fresh();
    const id = s.configs[0].id;
    assert.match(validateConfigName(s, ''), /Enter a name/);
    assert.match(validateConfigName(s, 'default'), /already exists/);
    assert.equal(validateConfigName(s, 'default', id), null, 'renaming to itself is fine');
    assert.equal(validateConfigName(s, 'Flux'), null);
});

test('uniqueName suffixes a taken name', () => {
    assert.equal(uniqueName('Mode', []), 'Mode');
    assert.equal(uniqueName('Mode', ['mode', 'Mode (2)']), 'Mode (3)');
});

test('New seeds from the dialect defaults and becomes active', () => {
    const s = fresh();
    const config = addConfig(s, { name: ' Flux ', dialect: 'prose' });
    assert.equal(config.name, 'Flux');
    assert.equal(s.activeConfigId, config.id);
    assert.equal(config.stylePrefix, '');
    assert.equal(config.modes.length, 4);
    assert.doesNotMatch(config.modes[0].instruction, /\[\[Name\]\]/);
    assert.throws(() => addConfig(s, { name: 'flux', dialect: 'tags' }), /already exists/);
});

test('Duplicate copies the saved config with fresh ids, after the source', () => {
    const s = fresh();
    const source = s.configs[0];
    source.steps = 33;
    const copy = duplicateConfig(s, source.id, 'Default copy');
    assert.equal(s.configs[1], copy);
    assert.equal(copy.steps, 33);
    assert.notEqual(copy.id, source.id);
    assert.notEqual(copy.modes[0].id, source.modes[0].id);
    assert.equal(copy.modes[0].fixedKey, 'current-scene');
    assert.equal(s.activeConfigId, copy.id);
});

test('Rename changes the stored name and checks for clashes', () => {
    const s = fresh();
    addConfig(s, { name: 'Flux', dialect: 'prose' });
    assert.throws(() => renameConfig(s, s.configs[0].id, 'FLUX'), /already exists/);
    renameConfig(s, s.configs[0].id, 'Illustrious');
    assert.equal(s.configs[0].name, 'Illustrious');
});

test('Delete is refused on the last config and moves the active one to a neighbour', () => {
    const s = fresh();
    assert.throws(() => deleteConfig(s, s.configs[0].id), /last config/);
    const a = s.configs[0];
    const b = addConfig(s, { name: 'B', dialect: 'tags' });
    const c = addConfig(s, { name: 'C', dialect: 'tags' });
    s.activeConfigId = b.id;
    deleteConfig(s, b.id);
    assert.equal(s.activeConfigId, c.id);
    deleteConfig(s, c.id);
    assert.equal(s.activeConfigId, a.id);
});

test('addMode copies a template and infers flags from its placeholders', () => {
    const draft = createDraft(getActiveConfig(fresh()));
    const mode = addMode(draft, { name: 'Portraits', instruction: 'A portrait of [[CharacterName]]: [[prompt]]' });
    assert.equal(mode.name, 'Portraits (2)');
    assert.equal(mode.fixedKey, null);
    assert.deepEqual(
        [mode.needsCharacter, mode.needsFreeText, mode.usesChatContext],
        [true, true, true],
    );
    const blank = addMode(draft);
    assert.equal(blank.name, 'New Mode');
    assert.equal(blank.instruction, '');
});

test('fixed modes cannot be removed; extra modes can', () => {
    const draft = createDraft(getActiveConfig(fresh()));
    assert.throws(() => removeMode(draft, draft.modes[0].id), /fixed mode/);
    const extra = addMode(draft);
    removeMode(draft, extra.id);
    assert.equal(draft.modes.length, 4);
});

test('loading a template copies its text only', () => {
    const draft = createDraft(getActiveConfig(fresh()));
    const portraits = draft.modes[3];
    loadTemplateIntoMode(draft, portraits.id, { name: 'Other', instruction: 'new text' });
    assert.equal(portraits.instruction, 'new text');
    assert.equal(portraits.name, 'Portraits');
    assert.equal(portraits.needsCharacter, true);
});

test('Q21: a stored value missing from a known server list stays selectable and is flagged', () => {
    assert.deepEqual(serverOptions(['a', 'b'], 'gone'), [
        { value: 'gone', label: 'gone (not on server)', selected: true, missing: true },
        { value: 'a', label: 'a', selected: false, missing: false },
        { value: 'b', label: 'b', selected: false, missing: false },
    ]);
    assert.deepEqual(serverOptions([], 'kept'), [
        { value: 'kept', label: 'kept', selected: true, missing: false },
    ], 'an empty list means the server was not reached yet');
    assert.equal(serverOptions([{ name: 'a' }], 'a')[0].selected, true);
});

test('Q21: missingServerValues reports only against non-empty lists', () => {
    const config = {
        model: 'old.safetensors', vae: '', sampler: 'euler', scheduler: 'karras',
        baseModel: 'illustrious',
        loraRules: [{ model: 'here.safetensors' }, { model: 'gone.safetensors' }],
    };
    const caches = {
        cachedModels: ['new.safetensors'], cachedVAEs: [], cachedSamplers: ['euler'],
        cachedSchedulers: [], cachedLoRAs: ['here.safetensors'],
        triggerLoras: [
            // Universal, but it renders through this config, so a file that is
            // not on the server is this config's problem too.
            { model: 'alsogone.safetensors', bases: ['illustrious'] },
            // For another base: it cannot load here, so it is not reported here.
            { model: 'elsewhere.safetensors', bases: ['pony'] },
        ],
    };
    assert.deepEqual(missingServerValues(config, caches), [
        { label: 'Model', value: 'old.safetensors' },
        { label: 'Style LoRA gone', value: 'gone.safetensors' },
        { label: 'Trigger LoRA alsogone', value: 'alsogone.safetensors' },
    ]);
});

test('deleting a config unlinks the cards that pointed at it', () => {
    const s = fresh();
    const second = addConfig(s, { name: 'Photoreal', dialect: 'prose' });
    const first = s.configs.find(c => c.id !== second.id);
    s.configLinks = {
        'celeste.png': { configId: second.id, label: 'Celeste' },
        'mira.png': { configId: first.id, label: 'Mira' },
    };

    const { unlinked } = deleteConfig(s, second.id);
    assert.deepEqual(unlinked, ['Celeste'], 'reported by label so the user is told who lost one');
    assert.deepEqual(Object.keys(s.configLinks), ['mira.png']);
});

test('deleting a config with no links attached reports none', () => {
    const s = fresh();
    const second = addConfig(s, { name: 'Second', dialect: 'tags' });
    assert.deepEqual(deleteConfig(s, second.id).unlinked, []);
});
