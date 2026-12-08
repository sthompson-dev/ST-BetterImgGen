// Run with: node --test tests/settings-model.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    normalizeSettings, createSettingsView, getActiveConfig, createConfig,
    createStyleRule, createTriggerLora, normalizeStackRow, normalizeBases,
    PER_CONFIG_KEYS, FIXED_MODES, SETTINGS_VERSION, BASE_MODELS,
    normalizeCharacter, normalizeCharacters, characterLoraApplies, characterIsEmpty,
    normalizeLoraLabels, withLoraLabel, createDraftView,
} from '../settings-model.js';

/** A v1 store as it looks after real use: tuned values, an edited and an extra template. */
function v1Fixture() {
    return {
        _version: 1,
        comfyuiUrl: 'http://127.0.0.1:8188',
        workflowJson: '{"3":{"inputs":{"text":"%prompt%"}}}',
        model: 'ponyDiffusionV6XL.safetensors',
        vae: 'sdxl_vae.safetensors',
        sampler: 'euler_ancestral',
        scheduler: 'karras',
        steps: 28,
        cfgScale: 6.5,
        width: 832,
        height: 1216,
        denoisingStrength: 0.55,
        seed: 1234,
        clipSkip: 2,
        stylePrefix: 'score_9, score_8_up, ',
        negativePrompt: 'score_4, lowres',
        editBeforeGenerate: true,
        promptTemplates: [
            { name: 'Current Scene', instruction: 'MY SCENE TEXT [[CharacterName]]', locked: true },
            { name: 'Custom', instruction: 'MY CUSTOM [[prompt]]', locked: true },
            { name: 'No Context', instruction: 'MY NO CONTEXT [[prompt]]' },
            { name: 'Portraits', instruction: 'Generate a Stable Diffusion prompt of a character portrait for [[CharacterName]].' },
            { name: 'Battle', instruction: 'A battle involving [[CharacterName]]: [[prompt]]' },
        ],
        generationModes: [{ name: 'Scene', promptTemplateIndex: 0 }],
        loraRules: [{ keywords: 'sword', lora: 'sword.safetensors', strength: 0.8 }],
        characterTagGenPrompt: 'MY TAG GEN PROMPT',
        characterTags: { Celeste: 'blue hair, green eyes' },
        cachedModels: ['ponyDiffusionV6XL.safetensors'],
        cachedVAEs: [],
        cachedSamplers: ['euler_ancestral'],
        cachedSchedulers: ['karras'],
        cachedLoRAs: ['sword.safetensors'],
        cacheTimestamp: 1700000000000,
    };
}

test('v1 migration moves every per-config value into one "Default" tags config', () => {
    const v1 = v1Fixture();
    const { settings, migrated } = normalizeSettings(v1);

    assert.equal(migrated, true);
    assert.equal(settings._version, SETTINGS_VERSION);
    assert.equal(settings.configs.length, 1);

    const config = settings.configs[0];
    assert.equal(config.name, 'Default');
    assert.equal(config.dialect, 'tags');
    assert.equal(settings.activeConfigId, config.id);
    // loraRules is the one per-config key that is rewritten rather than copied:
    // v1 rows carry `lora`/`strength`, which the LoRA stack reads as
    // `model`/`sm`/`sc`. Its own test below covers the conversion.
    // A per-config key added after v1 has nothing in the fixture to keep; it
    // takes its default instead, and gets its own test.
    for (const key of PER_CONFIG_KEYS) {
        if (key === 'loraRules' || !(key in v1)) continue;
        assert.deepEqual(config[key], v1[key], `config.${key} keeps the v1 value`);
    }
});

test('a v1 LoRA rule with keywords lands in the universal trigger list', () => {
    const { settings } = normalizeSettings(v1Fixture());
    // v1 had one kind of row. One with keywords is a triggered row, so it goes
    // all the way through v1 → v2 → v3 and out of the config entirely.
    assert.deepEqual(settings.configs[0].loraRules, [], 'nothing triggered is left in the config');
    const [row] = settings.triggerLoras;

    assert.equal(row.model, 'sword.safetensors', 'v1 `lora` becomes `model`');
    assert.equal(row.sm, 0.8, 'v1 `strength` drives strength_model');
    assert.equal(row.sc, 0.8, 'and strength_clip');
    assert.equal(row.linked, true, 'equal strengths come through linked');
    assert.equal(row.keywords, 'sword');
    assert.deepEqual(row.bases, ['other'], 'a config from before base models answers "other"');
    assert.equal(row.on, true, 'migrated rows arrive switched on');
    assert.equal('mode' in row, false, 'where it lives is what decides how it fires');
    assert.match(row.id, /^lora_/);
});

test('v1 migration deletes the consumed flat keys and the ghost generationModes', () => {
    const { settings } = normalizeSettings(v1Fixture());
    for (const key of PER_CONFIG_KEYS) assert.equal(key in settings, false, `${key} removed from top level`);
    assert.equal('generationModes' in settings, false);
});

test('universal values stay at the top level untouched', () => {
    const v1 = v1Fixture();
    const { settings } = normalizeSettings(v1);
    for (const key of ['comfyuiUrl', 'editBeforeGenerate', 'characterTagGenPrompt',
        'cachedModels', 'cachedSamplers', 'cachedSchedulers', 'cachedLoRAs', 'cacheTimestamp']) {
        assert.deepEqual(settings[key], v1[key], key);
    }
    // Except the character store: v4 keys characters to the cards they appear
    // on, which v1 data cannot say, so it is emptied rather than carried.
    assert.deepEqual(settings.characterTags, {});
    assert.deepEqual(settings.promptTemplates.map(t => t.instruction), v1.promptTemplates.map(t => t.instruction));
    assert.ok(settings.promptTemplates.every(t => typeof t.id === 'string' && t.id), 'templates get stable ids');
});

test('Q24: fixed modes copy the current template texts verbatim; extra templates become extra modes', () => {
    const v1 = v1Fixture();
    const { modes } = normalizeSettings(v1).settings.configs[0];

    assert.deepEqual(modes.slice(0, 4).map(m => m.fixedKey), FIXED_MODES.map(s => s.fixedKey));
    assert.deepEqual(modes.slice(0, 4).map(m => m.instruction), v1.promptTemplates.slice(0, 4).map(t => t.instruction));

    const portraits = modes.find(m => m.fixedKey === 'portraits');
    assert.equal(portraits.needsCharacter, true);
    const noContext = modes.find(m => m.fixedKey === 'no-context');
    assert.equal(noContext.usesChatContext, false);
    assert.equal(noContext.needsFreeText, true);

    const battle = modes.find(m => m.name === 'Battle');
    assert.ok(battle, 'extra template carried over');
    assert.equal(battle.fixedKey, null);
    assert.equal(battle.needsCharacter, true);
    assert.equal(battle.needsFreeText, true);
    assert.equal(new Set(modes.map(m => m.id)).size, modes.length, 'mode ids unique');
});

test('a fixed template renamed or deleted in v1 falls back to the tags default', () => {
    const v1 = v1Fixture();
    v1.promptTemplates = v1.promptTemplates.filter(t => t.name !== 'Portraits');
    const { modes } = normalizeSettings(v1).settings.configs[0];
    const portraits = modes.find(m => m.fixedKey === 'portraits');
    assert.match(portraits.instruction, /Danbooru tags for a portrait of \[\[CharacterName\]\]/);
});

test('normalising is idempotent and never re-migrates v2 data', () => {
    const first = normalizeSettings(v1Fixture()).settings;
    const { settings: second, migrated } = normalizeSettings(first);
    assert.equal(migrated, false);
    assert.deepEqual(second, first);
});

test('an export without _version is still recognised as v2 by its configs array', () => {
    const { _version, ...exported } = normalizeSettings(v1Fixture()).settings;
    const { settings, migrated } = normalizeSettings(exported);
    assert.equal(migrated, false);
    assert.equal(settings.configs[0].model, 'ponyDiffusionV6XL.safetensors');
});

test('normalizeSettings never mutates its input', () => {
    const v1 = v1Fixture();
    const before = JSON.stringify(v1);
    normalizeSettings(v1);
    assert.equal(JSON.stringify(v1), before);
});

test('a fresh install gets one seeded tags config', () => {
    for (const input of [undefined, null, {}]) {
        const { settings, migrated } = normalizeSettings(input);
        assert.equal(migrated, false);
        assert.equal(settings.configs.length, 1);
        const config = settings.configs[0];
        assert.equal(config.name, 'Default');
        assert.equal(config.dialect, 'tags');
        assert.equal(config.stylePrefix, 'masterpiece, best quality, ');
        assert.match(config.negativePrompt, /lowres/);
        assert.equal(config.modes.length, 4);
        assert.match(config.modes[0].instruction, /Danbooru tags/);
        assert.equal(settings.activeConfigId, config.id);
    }
});

test('Q14/Q23: a prose config is seeded with empty prefixes and prose mode texts', () => {
    const config = createConfig({ name: 'Flux', dialect: 'prose' });
    assert.equal(config.stylePrefix, '');
    assert.equal(config.negativePrompt, '');
    assert.ok(config.modes.every(m => /natural-language/.test(m.instruction)));
    assert.ok(config.modes.every(m => !/\[\[Name\]\]/.test(m.instruction)), 'no bracket directive under prose');
});

test('repairs: missing fixed modes are restored, bad active id and duplicate names fixed', () => {
    const a = createConfig({ name: 'Pony' });
    const b = createConfig({ name: 'pony', dialect: 'prose' });
    a.modes = a.modes.filter(m => m.fixedKey !== 'portraits');
    a.workflowJson = { not: 'a string' };
    const { settings } = normalizeSettings({ _version: 2, configs: [a, b], activeConfigId: 'cfg_gone' });

    assert.equal(settings.activeConfigId, a.id);
    assert.equal(settings.configs[0].modes.filter(m => m.fixedKey === 'portraits').length, 1);
    assert.equal(settings.configs[0].workflowJson, '');
    assert.equal(settings.configs[1].name, 'pony (2)');
});

test('the settings view routes per-config keys to the active config', () => {
    const { settings } = normalizeSettings(v1Fixture());
    const second = createConfig({ name: 'Flux', dialect: 'prose' });
    second.model = 'flux1-dev.safetensors';
    settings.configs.push(second);
    const view = createSettingsView(settings);

    assert.equal(view.model, 'ponyDiffusionV6XL.safetensors');
    assert.equal(view.comfyuiUrl, 'http://127.0.0.1:8188');

    view.steps = 40;
    view.comfyuiUrl = 'http://other:8188';
    assert.equal(settings.configs[0].steps, 40, 'per-config write lands on the active config');
    assert.equal('steps' in settings, false, 'and not at the top level');
    assert.equal(settings.comfyuiUrl, 'http://other:8188');

    view.loraRules.push(createStyleRule({ model: 'axe.safetensors' }));
    assert.equal(settings.configs[0].loraRules.length, 1, 'in-place array edits reach the config');

    settings.activeConfigId = second.id;
    assert.equal(view.model, 'flux1-dev.safetensors', 'switching configs switches what the view reads');
    assert.equal(view.steps, 20);
    assert.equal(createSettingsView(settings), view, 'one view per stored object');
});

// ── Card links and per-config views ───────────────────────

test('a view can read a config other than the active one', () => {
    const { settings } = normalizeSettings({});
    const first = getActiveConfig(settings);
    first.model = 'illustrious.safetensors';
    first.steps = 28;

    const second = createConfig({ name: 'Photoreal', dialect: 'prose' });
    second.model = 'flux1-dev.safetensors';
    second.steps = 20;
    settings.configs.push(second);

    const linked = createSettingsView(settings, second.id);
    assert.equal(linked.model, 'flux1-dev.safetensors');
    assert.equal(linked.steps, 20);
    // The active config is untouched by reading through the other view.
    assert.equal(settings.activeConfigId, first.id);
    assert.equal(createSettingsView(settings).model, 'illustrious.safetensors');

    assert.equal(createSettingsView(settings, second.id), linked, 'one view per config per store');
    assert.notEqual(createSettingsView(settings), linked);
});

test('a view over a config that has gone falls back to the active one', () => {
    const { settings } = normalizeSettings({});
    getActiveConfig(settings).model = 'illustrious.safetensors';
    const ghost = createSettingsView(settings, 'cfg_that_never_existed');
    assert.equal(ghost.model, 'illustrious.safetensors');
});

test('writing through a named view lands on that config', () => {
    const { settings } = normalizeSettings({});
    const second = createConfig({ name: 'Second' });
    settings.configs.push(second);

    createSettingsView(settings, second.id).steps = 44;
    assert.equal(second.steps, 44);
    assert.notEqual(getActiveConfig(settings).steps, 44, 'the active config is left alone');
});

test('settings start with an empty card-link map', () => {
    const { settings } = normalizeSettings({});
    assert.deepEqual(settings.configLinks, {});
});

test('links to configs that are not in the store are dropped on load', () => {
    const { settings } = normalizeSettings({});
    const live = getActiveConfig(settings).id;
    const reloaded = normalizeSettings({
        ...settings,
        configLinks: {
            'celeste.png': { configId: live, label: 'Celeste' },
            'ghost.png': { configId: 'cfg_deleted', label: 'Ghost' },
        },
    }).settings;
    assert.deepEqual(Object.keys(reloaded.configLinks), ['celeste.png']);
});

test('a malformed card-link map does not survive a load', () => {
    for (const bad of ['nope', 42, null, []]) {
        assert.deepEqual(normalizeSettings({ configLinks: bad }).settings.configLinks, {});
    }
});

// ── Base model ────────────────────────────────────────────

test('a new config starts with no base model picked', () => {
    assert.equal(createConfig({ name: 'Fresh' }).baseModel, 'other');
    assert.ok(PER_CONFIG_KEYS.includes('baseModel'));
});

test('base model is per-config, not universal', () => {
    const { settings } = normalizeSettings({
        configs: [
            { id: 'a', name: 'Anime', baseModel: 'illustrious' },
            { id: 'b', name: 'Photo', baseModel: 'flux1' },
        ],
        activeConfigId: 'a',
    });
    assert.deepEqual(settings.configs.map(c => c.baseModel), ['illustrious', 'flux1']);
    assert.equal(settings.baseModel, undefined);
});

test('every id in the enum survives a round trip', () => {
    for (const id of BASE_MODELS) {
        const { settings } = normalizeSettings({ configs: [{ id: 'c', name: 'C', baseModel: id }] });
        assert.equal(settings.configs[0].baseModel, id);
    }
});

test('a base model that is not in the enum falls back to "other"', () => {
    for (const bad of ['sdxl_turbo', '', null, 42, undefined, { id: 'sdxl' }]) {
        const { settings } = normalizeSettings({ configs: [{ id: 'c', name: 'C', baseModel: bad }] });
        assert.equal(settings.configs[0].baseModel, 'other');
    }
});

test('v1 data, which predates the key, migrates to no base model picked', () => {
    const { settings } = normalizeSettings(v1Fixture());
    assert.equal(settings.configs[0].baseModel, 'other');
});

// ── Q25: splitting v2 LoRA rows into style and trigger ────

/** A v2 store with the same LoRA used as a trigger in two configs. */
function v2Fixture() {
    return {
        _version: 2,
        activeConfigId: 'c1',
        comfyuiUrl: 'http://127.0.0.1:8188',
        configs: [
            {
                id: 'c1', name: 'Illustrious', dialect: 'tags', baseModel: 'illustrious',
                loraRules: [
                    { id: 'r1', model: 'style.safetensors', mode: 'always', sm: 0.5, sc: 0.5, triggers: 'film grain' },
                    {
                        id: 'r2', model: 'dungeon.safetensors', mode: 'keyword', keywords: 'dungeon, crypt',
                        useWhen: 'the location is underground', sm: 0.8, sc: 0.8, triggers: 'd0ng30n',
                    },
                ],
            },
            {
                id: 'c2', name: 'Pony', dialect: 'tags', baseModel: 'pony',
                loraRules: [
                    {
                        id: 'r3', model: 'dungeon.safetensors', mode: 'keyword', keywords: 'dungeon, cellar',
                        useWhen: 'a cellar', sm: 0.3, sc: 0.1, triggers: 'torchlight',
                    },
                    { id: 'r4', model: 'park.safetensors', mode: 'keyword', keywords: 'theme park', sm: 0.7, sc: 0.7 },
                ],
            },
        ],
    };
}

test('Q25: triggered rows move out of every config, always rows stay put', () => {
    const { settings, splitLoras } = normalizeSettings(v2Fixture());

    assert.deepEqual(settings.configs[0].loraRules.map(r => r.model), ['style.safetensors']);
    assert.deepEqual(settings.configs[1].loraRules, [], 'a config of nothing but triggers keeps none');
    assert.deepEqual(settings.triggerLoras.map(r => r.model), ['dungeon.safetensors', 'park.safetensors']);
    assert.deepEqual(splitLoras, { movedTriggers: 2, mergedFiles: 1 },
        'the report is what the user is told; a silent merge would be a surprise');
    assert.equal(settings._version, SETTINGS_VERSION);
});

test('Q25: one file used by two configs merges into one row', () => {
    const { settings } = normalizeSettings(v2Fixture());
    const [dungeon] = settings.triggerLoras;

    assert.deepEqual(dungeon.bases, ['pony', 'illustrious'],
        'it keeps working for both configs, in enum order');
    assert.equal(dungeon.keywords, 'dungeon, crypt, cellar', 'the union, first spelling kept, no duplicates');
    assert.equal(dungeon.triggers, 'd0ng30n, torchlight', 'activation tags merge the same way');
    assert.equal(dungeon.useWhen, 'the location is underground', 'the first non-empty condition wins');
    assert.equal(dungeon.sm, 0.8, 'the first row\u2019s strengths win rather than an averaged guess');
    assert.equal(dungeon.sc, 0.8);
});

test('Q25: a second file keeps its own row, with only its own config\u2019s base', () => {
    const { settings } = normalizeSettings(v2Fixture());
    const park = settings.triggerLoras.find(r => r.model === 'park.safetensors');
    assert.deepEqual(park.bases, ['pony']);
    assert.equal(park.useWhen, '', 'nothing is invented for a row that had no condition');
});

test('Q25: no row arrives dead — a config with no base model answers "other"', () => {
    const v2 = v2Fixture();
    delete v2.configs[0].baseModel;
    v2.configs[1].baseModel = 'not-a-real-base';
    const { settings } = normalizeSettings(v2);
    assert.deepEqual(settings.triggerLoras[0].bases, ['other'],
        'both configs fall back to "other", and the merged row covers them');
});

test('Q25: triggered rows with no file chosen are carried across, not merged together', () => {
    const v2 = v2Fixture();
    v2.configs[0].loraRules = [
        { model: '', mode: 'keyword', keywords: 'dungeon' },
        { model: '', mode: 'keyword', keywords: 'castle' },
    ];
    v2.configs[1].loraRules = [];
    const { settings } = normalizeSettings(v2);
    assert.deepEqual(settings.triggerLoras.map(r => r.keywords), ['dungeon', 'castle'],
        'merging by file would collapse two half-made rows into one');
});

test('v3 data is left alone: no second migration, no duplicated rows', () => {
    const once = normalizeSettings(v2Fixture()).settings;
    const twice = normalizeSettings(once);

    assert.equal(twice.splitLoras, null, 'nothing left to split');
    assert.deepEqual(twice.settings.triggerLoras.map(r => r.model), once.triggerLoras.map(r => r.model));
    assert.deepEqual(twice.settings.configs[0].loraRules.map(r => r.model), ['style.safetensors']);
});

test('an export that lost _version is still recognised as v3 by its triggerLoras', () => {
    const { settings } = normalizeSettings(v2Fixture());
    const exported = { ...settings };
    delete exported._version;
    const again = normalizeSettings(exported);
    assert.equal(again.splitLoras, null);
    assert.equal(again.settings.triggerLoras.length, 2);
});

test('a trigger LoRA keeps only base model ids the enum knows, in enum order', () => {
    assert.deepEqual(normalizeBases(['pony', 'nonsense', 'sd15', 'pony']), ['sd15', 'pony']);
    assert.deepEqual(normalizeBases('pony'), [], 'a string is not a list of bases');
    assert.deepEqual(createTriggerLora({ model: 'a.safetensors' }).bases, [],
        'Q26: a new row starts with none, and the panel marks it');
});

test('a stack row works out how it fires from origin, or from a recorded mode', () => {
    assert.equal(normalizeStackRow({ origin: 'trigger', keywords: '' }).origin, 'trigger');
    assert.equal(normalizeStackRow({ origin: 'style', keywords: 'dungeon' }).origin, 'style');
    assert.equal(normalizeStackRow({ mode: 'keyword' }).origin, 'trigger', 'an older recorded row');
    assert.equal(normalizeStackRow({ mode: 'always', keywords: 'x' }).origin, 'style');
    assert.equal(normalizeStackRow({ keywords: 'dungeon' }).origin, 'trigger', 'no mode, but keywords');
    assert.equal(normalizeStackRow({}).origin, 'style');
});

// ── Character records ─────────────────────────────────────

test('a stored tag string reads as a record with those tags', () => {
    assert.deepEqual(normalizeCharacter('blue hair'), {
        tags: 'blue hair', model: '', keyword: '', on: true, bases: [], sm: 1, sc: 1, linked: true, cards: [],
    });
});

test('cards are trimmed, de-duplicated, and kept in the order they were linked', () => {
    const c = normalizeCharacter({ cards: [' b.png ', 'a.png', 'b.png', '', null, 'a.png'] });
    assert.deepEqual(c.cards, ['b.png', 'a.png']);
});

test('a record with no cards is on no card, not broken', () => {
    assert.deepEqual(normalizeCharacter({ tags: 'x' }).cards, []);
    assert.deepEqual(normalizeCharacter({ cards: 'celeste.png' }).cards, []);
});

test('an absent record is a usable empty one', () => {
    assert.equal(normalizeCharacter(undefined).tags, '');
    assert.equal(characterIsEmpty(undefined), true);
    assert.equal(characterIsEmpty({ model: 'c.safetensors' }), false);
});

test('mismatched strengths unlink themselves, as they do on a LoRA row', () => {
    assert.equal(normalizeCharacter({ sm: 0.8, sc: 0.5 }).linked, false);
    assert.equal(normalizeCharacter({ sm: 0.8, sc: 0.8 }).linked, true);
});

test('unknown base ids are dropped, and the rest kept in BASE_MODELS order', () => {
    const c = normalizeCharacter({ bases: ['pony', 'not-a-base', 'sdxl'] });
    assert.deepEqual(c.bases, BASE_MODELS.filter(id => id === 'pony' || id === 'sdxl'));
});

test('names are trimmed, and a blank name is not a character', () => {
    assert.deepEqual(Object.keys(normalizeCharacters({ '  Celeste ': 'blue hair', '  ': 'x' })), ['Celeste']);
});

test('a character LoRA applies only when it is on, chosen, and ticked for the base', () => {
    const c = { model: 'c.safetensors', bases: ['illustrious'], on: true };
    assert.equal(characterLoraApplies(c, 'illustrious'), true);
    assert.equal(characterLoraApplies(c, 'pony'), false);
    assert.equal(characterLoraApplies({ ...c, on: false }, 'illustrious'), false);
    assert.equal(characterLoraApplies({ ...c, model: '' }, 'illustrious'), false);
    // An empty base list is a real state, not a wildcard (Q26).
    assert.equal(characterLoraApplies({ ...c, bases: [] }, 'illustrious'), false);
});

test('a character row keeps its character through normalizeStackRow', () => {
    const row = normalizeStackRow({ model: 'c.safetensors', origin: 'character', char: 'Celeste', keyword: 'c3' });
    assert.equal(row.char, 'Celeste');
    assert.equal(row.keyword, 'c3');
    // A style row grows neither field.
    assert.equal('char' in normalizeStackRow({ model: 'c.safetensors', origin: 'style' }), false);
});

// ── LoRA nicknames ────────────────────────────────────────

test('nicknames survive a normalise, trimmed on both sides', () => {
    const labels = normalizeLoraLabels({ '  style/mjV6.safetensors ': '  Midjourney look  ' });
    assert.deepEqual(labels, { 'style/mjV6.safetensors': 'Midjourney look' });
});

test('a blank nickname is dropped rather than stored empty', () => {
    assert.deepEqual(normalizeLoraLabels({ 'a.safetensors': '   ', 'b.safetensors': 'Tarot' }),
        { 'b.safetensors': 'Tarot' });
    assert.deepEqual(normalizeLoraLabels({ '': 'orphan' }), {});
    assert.deepEqual(normalizeLoraLabels(null), {});
    assert.deepEqual(normalizeLoraLabels({ 'a.safetensors': 42 }), {});
});

test('withLoraLabel sets, replaces and clears one entry without touching the rest', () => {
    const before = { 'a.safetensors': 'Alpha', 'b.safetensors': 'Beta' };
    assert.deepEqual(withLoraLabel(before, 'a.safetensors', 'Alfa'),
        { 'a.safetensors': 'Alfa', 'b.safetensors': 'Beta' });
    assert.deepEqual(withLoraLabel(before, 'a.safetensors', '  '),
        { 'b.safetensors': 'Beta' });
    assert.deepEqual(withLoraLabel(before, 'c.safetensors', 'Gamma'),
        { 'a.safetensors': 'Alpha', 'b.safetensors': 'Beta', 'c.safetensors': 'Gamma' });
    // The input is left as it was: the caller assigns the result.
    assert.deepEqual(before, { 'a.safetensors': 'Alpha', 'b.safetensors': 'Beta' });
});

// ── v3 → v4: the character store is emptied ───────────────

test('v3 characters are cleared, and how many is reported', () => {
    const { settings, clearedCharacters } = normalizeSettings({
        _version: 3,
        characterTags: {
            Celeste: { tags: 'blue hair', model: 'c.safetensors' },
            Marcus: { tags: 'bald' },
        },
        configs: [createConfig({ name: 'A' })],
        triggerLoras: [],
    });
    assert.equal(clearedCharacters, 2);
    assert.deepEqual(settings.characterTags, {});
    assert.equal(settings._version, SETTINGS_VERSION);
});

test('v4 characters are left alone, and nothing is reported', () => {
    const { settings, clearedCharacters } = normalizeSettings({
        _version: 4,
        characterTags: { Celeste: { tags: 'blue hair', cards: ['celeste.png'] } },
        configs: [createConfig({ name: 'A' })],
        triggerLoras: [],
    });
    assert.equal(clearedCharacters, 0);
    assert.deepEqual(settings.characterTags.Celeste.cards, ['celeste.png']);
});

test('an export that lost _version is still recognised as v4 by its cards lists', () => {
    const exported = normalizeSettings({
        _version: 3,
        characterTags: {},
        configs: [createConfig({ name: 'A' })],
        triggerLoras: [],
    }).settings;
    exported.characterTags = { Celeste: { tags: 'blue hair', cards: ['celeste.png'] } };
    delete exported._version;

    const { settings, clearedCharacters } = normalizeSettings(exported);
    assert.equal(clearedCharacters, 0, 'v4 data is not wiped a second time');
    assert.deepEqual(settings.characterTags.Celeste.cards, ['celeste.png']);
});

test('an empty character store is never reported as a migration', () => {
    const { clearedCharacters } = normalizeSettings({
        _version: 3,
        characterTags: {},
        configs: [createConfig({ name: 'A' })],
        triggerLoras: [],
    });
    assert.equal(clearedCharacters, 0);
});

test('a fresh install has an empty character store and reports nothing', () => {
    const { settings, clearedCharacters } = normalizeSettings({});
    assert.deepEqual(settings.characterTags, {});
    assert.equal(clearedCharacters, 0);
});

test('a store that predates nicknames gets an empty map, not undefined', () => {
    const { settings } = normalizeSettings(v1Fixture());
    assert.deepEqual(settings.loraLabels, {});
});

test('nicknames are universal: they survive a round trip and are not per-config', () => {
    const { settings } = normalizeSettings({
        _version: 3,
        loraLabels: { 'style/mjV6.safetensors': 'Midjourney look' },
        configs: [createConfig({ name: 'A' }), createConfig({ name: 'B' })],
    });
    assert.equal(settings.loraLabels['style/mjV6.safetensors'], 'Midjourney look');
    for (const config of settings.configs) {
        assert.equal(config.loraLabels, undefined);
    }
});

// ── A settings view over an unsaved draft ────────────────

test('a draft view reads per-config keys from the draft and the rest from the store', () => {
    const s = normalizeSettings({ comfyuiUrl: 'http://pc:8188', stylePrefix: 'saved, ' }).settings;
    const draft = JSON.parse(JSON.stringify(getActiveConfig(s)));
    draft.stylePrefix = 'edited, ';
    draft.baseModel = 'pony';

    const view = createDraftView(s, draft);
    assert.equal(view.stylePrefix, 'edited, ');
    assert.equal(view.baseModel, 'pony');
    // Universal keys still come from the store, so a test generation reaches
    // the same ComfyUI the rest of the extension does.
    assert.equal(view.comfyuiUrl, 'http://pc:8188');
    // And the saved config is untouched by reading through the draft.
    assert.equal(getActiveConfig(s).stylePrefix, 'saved, ');
});

test('writing a per-config key through a draft view lands in the draft, not the store', () => {
    const s = normalizeSettings({ stylePrefix: 'saved, ' }).settings;
    const draft = JSON.parse(JSON.stringify(getActiveConfig(s)));
    const view = createDraftView(s, draft);

    view.stylePrefix = 'from the test screen, ';
    view.comfyuiUrl = 'http://pc:8188';

    assert.equal(draft.stylePrefix, 'from the test screen, ');
    assert.equal(getActiveConfig(s).stylePrefix, 'saved, ');
    assert.equal(s.comfyuiUrl, 'http://pc:8188');
});

test('a draft view covers every per-config key', () => {
    const s = normalizeSettings({}).settings;
    const draft = JSON.parse(JSON.stringify(getActiveConfig(s)));
    const view = createDraftView(s, draft);
    for (const key of PER_CONFIG_KEYS) {
        assert.ok(key in view, `${key} should be readable through the view`);
        assert.deepEqual(view[key], draft[key], `${key} should come from the draft`);
    }
});

test('with no draft a draft view is just the active config, so callers need no branch', () => {
    const s = normalizeSettings({ stylePrefix: 'saved, ' }).settings;
    assert.equal(createDraftView(s, null).stylePrefix, 'saved, ');
});
