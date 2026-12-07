// Run with: node --test tests/lora-stack.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    selectActiveLoras, applyLoraTriggers, pendingLoraTriggers, matchLoraKeywords, containsPhrase,
    injectLoraChain, findModelOutputNode, findClipOutputNode,
    loraStrength, loraClipStrength, loraDisplayName, describeLoraStack,
    findPixaromaNode, parsePixaromaState, buildPixaromaState, writePixaromaState,
    applyLoraStack, markLikelyTriggers, PIXAROMA_CLASS, PIXAROMA_STATE_INPUT,
    buildLoraGuidance, loraGuidanceLines, guidedLoraRows, unnameableLoraRows,
} from '../lora-stack.js';
import { createLoraRule, normalizeLoraRule } from '../settings-model.js';

const row = (overrides) => createLoraRule(overrides);

/** A minimal but realistic API-format workflow: checkpoint → CLIP → sampler. */
function workflowFixture() {
    return {
        1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'wai.safetensors' } },
        3: { class_type: 'CLIPTextEncode', inputs: { text: 'a girl', clip: ['1', 1] } },
        4: { class_type: 'CLIPTextEncode', inputs: { text: 'blurry', clip: ['1', 1] } },
        5: {
            class_type: 'KSampler',
            inputs: { model: ['1', 0], positive: ['3', 0], negative: ['4', 0], seed: 1 },
        },
        7: { class_type: 'VAEDecode', inputs: { samples: ['5', 0], vae: ['1', 2] } },
    };
}

// ── Selection ─────────────────────────────────────────────

test('always rows apply to every prompt; keyword rows only when matched', () => {
    const rules = [
        row({ model: 'style.safetensors', mode: 'always' }),
        row({ model: 'kiss.safetensors', mode: 'keyword', keywords: 'kissing, embrace' }),
    ];

    assert.deepEqual(
        selectActiveLoras(rules, 'a girl standing in a kitchen').map(r => r.model),
        ['style.safetensors'],
        'the keyword row stays out when nothing matches',
    );
    assert.deepEqual(
        selectActiveLoras(rules, 'two girls kissing').map(r => r.model),
        ['style.safetensors', 'kiss.safetensors'],
        'and joins in when it does',
    );
});

test('a switched-off row never applies, whatever its mode', () => {
    const rules = [
        row({ model: 'style.safetensors', mode: 'always', on: false }),
        row({ model: 'kiss.safetensors', mode: 'keyword', keywords: 'kissing', on: false }),
    ];
    assert.deepEqual(selectActiveLoras(rules, 'two girls kissing'), []);
});

test('a row with no LoRA chosen is skipped rather than sent as an empty filename', () => {
    const rules = [row({ model: '', mode: 'always' }), row({ model: 'real.safetensors' })];
    assert.deepEqual(selectActiveLoras(rules, 'anything').map(r => r.model), ['real.safetensors']);
});

test('selection keeps stack order, which is the order LoRAs are chained in', () => {
    const rules = [
        row({ model: 'c.safetensors' }),
        row({ model: 'a.safetensors' }),
        row({ model: 'b.safetensors' }),
    ];
    assert.deepEqual(
        selectActiveLoras(rules, 'x').map(r => r.model),
        ['c.safetensors', 'a.safetensors', 'b.safetensors'],
    );
});

test('a keyword row with no keywords never fires, so it cannot act as always-on by accident', () => {
    const rules = [row({ model: 'x.safetensors', mode: 'keyword', keywords: '   ' })];
    assert.deepEqual(selectActiveLoras(rules, 'anything at all'), []);
});

// ── Keyword matching ──────────────────────────────────────

test('keywords match whole phrases, not substrings', () => {
    const rule = row({ mode: 'keyword', keywords: 'cow' });
    assert.equal(matchLoraKeywords('a cow in a field', rule), true);
    assert.equal(matchLoraKeywords('a cowboy in a field', rule), false, '"cow" must not fire on "cowboy"');
    assert.equal(matchLoraKeywords('cow, 1girl', rule), true, 'comma counts as a boundary');
    assert.equal(matchLoraKeywords('cow', rule), true, 'the whole prompt can be the keyword');
});

test('keyword matching is case-insensitive and handles multi-word and regex-special keywords', () => {
    assert.equal(matchLoraKeywords('On Her Knees, looking up', row({ keywords: 'on her knees' })), true);
    assert.equal(matchLoraKeywords('a (masterpiece) shot', row({ keywords: '(masterpiece)' })), true);
    assert.equal(containsPhrase('tag with 日本語 inside', '日本語'), true, 'non-Latin tags match');
});

// ── Trigger words ─────────────────────────────────────────

test('triggers of the applying rows are prepended, in stack order', () => {
    const active = [
        row({ model: 'a.safetensors', triggers: 'andilf' }),
        row({ model: 'b.safetensors', triggers: 'cherrymousestreet' }),
    ];
    assert.equal(
        applyLoraTriggers('1girl, kitchen', active),
        'andilf, cherrymousestreet, 1girl, kitchen',
    );
});

test('pendingLoraTriggers reports exactly what applyLoraTriggers would add', () => {
    const active = [
        row({ model: 'a.safetensors', triggers: 'andilf, jedwtclilu' }),
        row({ model: 'b.safetensors', triggers: 'ANDILF, trexstyle' }),
    ];
    // The workbench shows this list while the user is still editing, so it
    // must agree with what the prompt actually ends up carrying.
    const pending = pendingLoraTriggers('andilf, 1girl', active);
    assert.deepEqual(pending, ['jedwtclilu', 'trexstyle']);
    assert.equal(
        applyLoraTriggers('andilf, 1girl', active),
        `${pending.join(', ')}, andilf, 1girl`,
    );
});

test('pendingLoraTriggers is empty when the rows add nothing', () => {
    assert.deepEqual(pendingLoraTriggers('1girl', []), []);
    assert.deepEqual(pendingLoraTriggers('andilf, 1girl', [row({ model: 'a.safetensors', triggers: 'andilf' })]), []);
});

test('a trigger already in the prompt is not added again', () => {
    const active = [row({ model: 'a.safetensors', triggers: 'andilf, jedwtclilu' })];
    assert.equal(
        applyLoraTriggers('andilf, 1girl', active),
        'jedwtclilu, andilf, 1girl',
        'the duplicate is dropped, the new one still arrives',
    );
});

test('the same trigger on two rows is added once', () => {
    const active = [
        row({ model: 'a.safetensors', triggers: 'shared' }),
        row({ model: 'b.safetensors', triggers: 'SHARED, extra' }),
    ];
    assert.equal(applyLoraTriggers('1girl', active), 'shared, extra, 1girl');
});

test('rows without triggers leave the prompt exactly as it was', () => {
    const active = [row({ model: 'a.safetensors' }), row({ model: 'b.safetensors', triggers: '  ,  ' })];
    assert.equal(applyLoraTriggers('1girl, kitchen', active), '1girl, kitchen');
    assert.equal(applyLoraTriggers('1girl', []), '1girl');
});

test('a trigger that is a substring of a prompt word is still added', () => {
    const active = [row({ model: 'a.safetensors', triggers: 'cow' })];
    assert.equal(
        applyLoraTriggers('a cowboy', active),
        'cow, a cowboy',
        '"cowboy" does not count as already containing the "cow" trigger',
    );
});

// ── Strengths ─────────────────────────────────────────────

test('a linked row drives both strengths from sm, even with sc stored stale', () => {
    const rule = normalizeLoraRule({ model: 'a.safetensors', sm: 0.4, sc: 0.4, linked: true });
    rule.sm = 0.8; // as the slider would leave it
    assert.equal(loraStrength(rule.sm), 0.8);
    assert.equal(loraClipStrength(rule), 0.8, 'CLIP follows the model strength while linked');
});

test('a linked row survives a round trip through storage still linked', () => {
    // The panel keeps sc equal to sm while a row is linked, precisely so that
    // this holds: normalisation treats mismatched strengths as unlinked.
    const edited = { ...normalizeLoraRule({ model: 'a.safetensors', linked: true }), sm: 0.35, sc: 0.35 };
    const reloaded = normalizeLoraRule(JSON.parse(JSON.stringify(edited)));
    assert.equal(reloaded.linked, true);
    assert.equal(reloaded.sm, 0.35);
    assert.equal(loraClipStrength(reloaded), 0.35);
});

test('an unlinked row keeps its two strengths apart', () => {
    const rule = normalizeLoraRule({ model: 'a.safetensors', sm: 0.8, sc: 0.2, linked: false });
    assert.equal(rule.linked, false, 'mismatched stored strengths cannot be linked');
    assert.equal(loraClipStrength(rule), 0.2);
});

test('an unusable strength falls back to 1.0 rather than reaching ComfyUI as NaN', () => {
    assert.equal(loraStrength(undefined), 1.0);
    assert.equal(loraStrength('abc'), 1.0);
    assert.equal(loraStrength('0.45'), 0.45, 'numeric strings are accepted');
    assert.equal(loraStrength(0), 0, 'zero is a real strength, not a missing one');
});

// ── Workflow injection ────────────────────────────────────

test('the checkpoint MODEL and CLIP sockets are found positionally in API-format workflows', () => {
    const workflow = workflowFixture();
    assert.deepEqual(findModelOutputNode(workflow), { nodeId: '1', outputIndex: 0 });
    assert.deepEqual(findClipOutputNode(workflow), { nodeId: '1', outputIndex: 1 });
});

test('one LoRA is chained onto the checkpoint and its consumers rewired', () => {
    const workflow = workflowFixture();
    injectLoraChain(workflow, [row({ model: 'style.safetensors', sm: 0.4, sc: 0.4, linked: true })]);

    const node = workflow['better-img-gen-lora-0'];
    assert.equal(node.class_type, 'LoraLoader');
    assert.equal(node.inputs.lora_name, 'style.safetensors');
    assert.equal(node.inputs.strength_model, 0.4);
    assert.equal(node.inputs.strength_clip, 0.4);
    assert.deepEqual(node.inputs.model, ['1', 0], 'reads the checkpoint MODEL');
    assert.deepEqual(node.inputs.clip, ['1', 1], 'and the checkpoint CLIP');

    assert.deepEqual(workflow[5].inputs.model, ['better-img-gen-lora-0', 0], 'sampler now reads the LoRA');
    assert.deepEqual(workflow[3].inputs.clip, ['better-img-gen-lora-0', 1], 'positive encode too');
    assert.deepEqual(workflow[4].inputs.clip, ['better-img-gen-lora-0', 1], 'and the negative');
    assert.deepEqual(workflow[7].inputs.vae, ['1', 2], 'VAE still comes from the checkpoint');
});

test('several LoRAs chain in order, each at its own strength', () => {
    const workflow = workflowFixture();
    injectLoraChain(workflow, [
        row({ model: 'first.safetensors', sm: 0.3, sc: 0.3, linked: true }),
        row({ model: 'second.safetensors', sm: 1.0, sc: 0.5, linked: false }),
    ]);

    const a = workflow['better-img-gen-lora-0'];
    const b = workflow['better-img-gen-lora-1'];
    assert.equal(a.inputs.strength_model, 0.3);
    assert.equal(b.inputs.strength_model, 1.0);
    assert.equal(b.inputs.strength_clip, 0.5, 'the unlinked row keeps its own CLIP strength');
    assert.deepEqual(b.inputs.model, ['better-img-gen-lora-0', 0], 'second reads the first');
    assert.deepEqual(b.inputs.clip, ['better-img-gen-lora-0', 1]);
    assert.deepEqual(workflow[5].inputs.model, ['better-img-gen-lora-1', 0], 'consumers read the last');
    assert.deepEqual(workflow[3].inputs.clip, ['better-img-gen-lora-1', 1]);
});

test('an empty stack leaves the workflow untouched', () => {
    const workflow = workflowFixture();
    const before = JSON.stringify(workflow);
    injectLoraChain(workflow, []);
    assert.equal(JSON.stringify(workflow), before);
});

test('a workflow with no checkpoint loader fails loudly instead of dropping the stack', () => {
    const workflow = {
        1: { class_type: 'UNETLoader', inputs: { unet_name: 'flux.safetensors' } },
        5: { class_type: 'KSampler', inputs: { model: ['1', 0] } },
    };
    assert.throws(
        () => injectLoraChain(workflow, [row({ model: 'style.safetensors' })]),
        /neither a LoRA Loader node nor a CheckpointLoaderSimple/,
    );
    // ...but only when something actually wanted to apply.
    assert.doesNotThrow(() => injectLoraChain(workflow, []));
});

test('an explicit outputs array is honoured over the positional fallback', () => {
    const workflow = {
        1: {
            class_type: 'CheckpointLoaderSimple',
            inputs: {},
            outputs: ['VAE', 'MODEL', 'CLIP'],
        },
    };
    assert.deepEqual(findModelOutputNode(workflow), { nodeId: '1', outputIndex: 1 });
    assert.deepEqual(findClipOutputNode(workflow), { nodeId: '1', outputIndex: 2 });
});

// ── Presentation ──────────────────────────────────────────

test('display names drop the folder and the .safetensors suffix', () => {
    assert.equal(loraDisplayName('styles/AndavaILf.safetensors'), 'AndavaILf');
    assert.equal(loraDisplayName('Way of the Waffle - The Squish.safetensors'), 'Way of the Waffle - The Squish');
    assert.equal(loraDisplayName(''), '— no LoRA chosen —');
});

test('the stack description names each LoRA, its strengths and its mode', () => {
    const described = describeLoraStack([
        row({ model: 'a.safetensors', sm: 0.4, sc: 0.4, linked: true, mode: 'always' }),
        row({ model: 'b.safetensors', sm: 1, sc: 0.5, linked: false, mode: 'keyword', keywords: 'kiss' }),
    ]);
    assert.equal(described, 'a @ 0.4/0.4 (always) → b @ 1/0.5 (triggered)');
});

// ── Driving the PixaromaLoraLoader node ───────────────────

/** The same workflow, but with the node's own loader between checkpoint and sampler. */
function pixaromaFixture(stateJson) {
    return {
        1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'wai.safetensors' } },
        20: {
            class_type: PIXAROMA_CLASS,
            inputs: {
                model: ['1', 0],
                clip: ['1', 1],
                ...(stateJson === undefined ? {} : { [PIXAROMA_STATE_INPUT]: stateJson }),
            },
        },
        3: { class_type: 'CLIPTextEncode', inputs: { text: 'a girl', clip: ['20', 1] } },
        5: { class_type: 'KSampler', inputs: { model: ['20', 0], positive: ['3', 0] } },
    };
}

const stateOf = (workflow, nodeId = '20') =>
    JSON.parse(workflow[nodeId].inputs[PIXAROMA_STATE_INPUT]);

test('the loader node is found by class, whatever its id', () => {
    assert.equal(findPixaromaNode(pixaromaFixture('{}')), '20');
    assert.equal(findPixaromaNode(workflowFixture()), null);
    assert.equal(findPixaromaNode(null), null);
});

test('unreadable state parses to null rather than throwing', () => {
    assert.equal(parsePixaromaState(undefined), null);
    assert.equal(parsePixaromaState(''), null);
    assert.equal(parsePixaromaState('{not json'), null);
    assert.equal(parsePixaromaState('{"version":1}'), null, 'no loras array');
    assert.deepEqual(parsePixaromaState('{"version":1,"loras":[]}'), { version: 1, loras: [] });
});

test('the written rows carry only the fields the node signs its cache with', () => {
    const state = buildPixaromaState(null, [row({ model: 'a.safetensors' })], []);
    assert.deepEqual(Object.keys(state).sort(), ['cacheMode', 'loras', 'sep', 'version']);
    assert.deepEqual(Object.keys(state.loras[0]).sort(), ['name', 'on', 'sc', 'sm', 'triggers']);
});

test('the envelope defaults to version 1 with the node\'s own separator and cache mode', () => {
    const state = buildPixaromaState(null, [], []);
    assert.deepEqual(state, { version: 1, sep: ', ', cacheMode: 'last', loras: [] });
});

test('the envelope is carried over from the state already in the node', () => {
    const state = buildPixaromaState({ version: 1, sep: ' | ', cacheMode: 'none', loras: [] }, [], []);
    assert.equal(state.sep, ' | ');
    assert.equal(state.cacheMode, 'none');
});

test('only the selected rows are switched on, and the rest are listed off', () => {
    const always = row({ model: 'style.safetensors', sm: 0.4, sc: 0.4, linked: true });
    const triggered = row({ model: 'kiss.safetensors', mode: 'keyword', keywords: 'kissing', sm: 1, sc: 0.5 });
    const state = buildPixaromaState(null, [always, triggered], [always]);

    assert.deepEqual(state.loras.map(r => [r.name, r.on]), [
        ['style.safetensors', true],
        ['kiss.safetensors', false],
    ], 'both rows are listed; only the active one is on');
    assert.equal(state.loras[0].sm, 0.4);
    assert.equal(state.loras[0].sc, 0.4, 'a linked row writes one strength to both');
    assert.equal(state.loras[1].sc, 0.5, 'an unlinked row keeps its own CLIP strength');
});

test('panel order is the order written, because that is the order applied', () => {
    const rules = ['a', 'b', 'c'].map(n => row({ model: `${n}.safetensors` }));
    const state = buildPixaromaState(null, rules, rules);
    assert.deepEqual(state.loras.map(r => r.name), ['a.safetensors', 'b.safetensors', 'c.safetensors']);
});

test('rows the panel does not manage are kept but switched off, never deleted', () => {
    const previous = {
        version: 1,
        sep: ', ',
        cacheMode: 'last',
        loras: [
            { name: 'theirs.safetensors', on: true, sm: 0.8, sc: 0.8, triggers: ['x'] },
            { name: 'ours.safetensors', on: false, sm: 0.1, sc: 0.1, triggers: [] },
        ],
    };
    const ours = row({ model: 'ours.safetensors', sm: 0.5, sc: 0.5, linked: true });
    const state = buildPixaromaState(previous, [ours], [ours]);

    assert.deepEqual(state.loras.map(r => [r.name, r.on]), [
        ['ours.safetensors', true],
        ['theirs.safetensors', false],
    ], 'ours lead in panel order; theirs follows, disarmed');
    assert.equal(state.loras[1].sm, 0.8, 'their strength is left as they set it');
    assert.deepEqual(state.loras[1].triggers, ['x']);
});

test('a row with no LoRA chosen is skipped rather than written as an empty name', () => {
    const state = buildPixaromaState(null, [row(), row({ model: 'a.safetensors' })], []);
    assert.deepEqual(state.loras.map(r => r.name), ['a.safetensors']);
});

test('trigger words are written as the array the node expects', () => {
    const rule = row({ model: 'a.safetensors', triggers: 'andilf,  trexstyle , ' });
    const state = buildPixaromaState(null, [rule], [rule]);
    assert.deepEqual(state.loras[0].triggers, ['andilf', 'trexstyle']);
});

test('writing replaces the node\'s state and leaves its other inputs alone', () => {
    const workflow = pixaromaFixture(JSON.stringify({ version: 1, sep: ', ', cacheMode: 'last', loras: [] }));
    const rule = row({ model: 'a.safetensors' });
    const result = writePixaromaState(workflow, '20', [rule], [rule]);

    assert.deepEqual(result, { written: 1, kept: 1 });
    assert.deepEqual(workflow['20'].inputs.model, ['1', 0], 'the model link survives');
    assert.deepEqual(workflow['20'].inputs.clip, ['1', 1]);
    assert.deepEqual(stateOf(workflow).loras.map(r => r.name), ['a.safetensors']);
});

test('a node with no state yet is filled in from scratch', () => {
    const workflow = pixaromaFixture(undefined);
    const rule = row({ model: 'a.safetensors' });
    writePixaromaState(workflow, '20', [rule], [rule]);
    assert.equal(stateOf(workflow).version, 1);
    assert.equal(stateOf(workflow).loras.length, 1);
});

test('an unknown state version stops the generation instead of guessing', () => {
    const workflow = pixaromaFixture(JSON.stringify({ version: 2, loras: [] }));
    assert.throws(
        () => writePixaromaState(workflow, '20', [], []),
        /state version 2/,
    );
});

test('applyLoraStack drives the node when there is one', () => {
    const workflow = pixaromaFixture(JSON.stringify({ version: 1, loras: [] }));
    const rule = row({ model: 'a.safetensors' });
    const applied = applyLoraStack(workflow, [rule], [rule]);

    assert.deepEqual(applied, { mode: 'pixaroma', applied: 1, nodeId: '20' });
    assert.equal(Object.keys(workflow).length, 4, 'no nodes were injected');
});

test('a node with nothing active is still written, so stale rows are switched off', () => {
    const workflow = pixaromaFixture(JSON.stringify({
        version: 1,
        loras: [{ name: 'stale.safetensors', on: true, sm: 1, sc: 1, triggers: [] }],
    }));
    const applied = applyLoraStack(workflow, [], []);

    assert.equal(applied.mode, 'pixaroma');
    assert.equal(applied.applied, 0);
    assert.deepEqual(stateOf(workflow).loras, [
        { name: 'stale.safetensors', on: false, sm: 1, sc: 1, triggers: [] },
    ]);
});

test('applyLoraStack falls back to its own chain when the workflow has no such node', () => {
    const workflow = workflowFixture();
    const rule = row({ model: 'a.safetensors' });
    const applied = applyLoraStack(workflow, [rule], [rule]);

    assert.deepEqual(applied, { mode: 'chain', applied: 1 });
    assert.ok(workflow['better-img-gen-lora-0'], 'a LoraLoader was injected');
});

test('a chain-less workflow with nothing active is left exactly as it was', () => {
    const workflow = workflowFixture();
    const before = JSON.stringify(workflow);
    assert.deepEqual(applyLoraStack(workflow, [], []), { mode: 'none', applied: 0 });
    assert.equal(JSON.stringify(workflow), before);
});

// ── Trigger-word suggestions ──────────────────────────────

test('a made-up tag on nearly every training image is flagged as likely', () => {
    const marked = markLikelyTriggers([['andilf', 120], ['1girl', 118], ['kitchen', 12]]);
    assert.deepEqual(marked.map(r => [r.tag, r.likely]), [
        ['andilf', true],
        ['1girl', false],  // common subject matter, however frequent
        ['kitchen', false], // too rare to be the trigger
    ]);
});

test('counts are carried through and malformed entries are dropped', () => {
    const marked = markLikelyTriggers([['a', 10], ['', 9], [null, 8], ['b']]);
    assert.deepEqual(marked.map(r => [r.tag, r.count]), [['a', 10], ['b', 0]]);
});

test('no tag data suggests nothing at all', () => {
    assert.deepEqual(markLikelyTriggers(undefined), []);
    assert.deepEqual(markLikelyTriggers([]), []);
});

// ── Telling the LLM which themes are available ────────────

const guided = (overrides) => row({ mode: 'keyword', ...overrides });

test('a described row becomes one line, labelled by its own keywords', () => {
    const rules = [guided({
        model: 'dungeonCore.safetensors',
        keywords: 'dungeon, dungeon crawl',
        useWhen: 'the location is a dungeon or crypt',
    })];
    assert.equal(buildLoraGuidance(rules), 'dungeon, dungeon crawl - the location is a dungeon or crypt');
});

test('the label is the keywords the matcher listens for, so the two cannot drift', () => {
    const rule = guided({
        model: 'a.safetensors',
        keywords: 'theme park',
        useWhen: 'the scene is at a fairground',
    });
    const [line] = loraGuidanceLines([rule]);
    const keyword = line.split(' - ')[0];
    // The LLM is told to write `keyword`; the keyword matcher must fire on it.
    assert.ok(matchLoraKeywords(`a crowd, ${keyword}, bright lights`, rule));
});

test('rows that cannot act on what they are told are left out', () => {
    const rules = [
        guided({ model: 'a.safetensors', keywords: 'dungeon', useWhen: 'underground' }),
        guided({ model: 'b.safetensors', keywords: 'neon', useWhen: '   ' }),  // nothing written
        guided({ model: 'c.safetensors', keywords: 'rain', useWhen: '' }),     // nothing written
        guided({ model: 'd.safetensors', keywords: 'forest', useWhen: 'trees', on: false }),
        guided({ model: '', keywords: 'castle', useWhen: 'a castle' }),        // no LoRA chosen
        row({ model: 'e.safetensors', mode: 'always', useWhen: 'anything' }),  // applies regardless
    ];
    assert.deepEqual(loraGuidanceLines(rules), ['dungeon - underground']);
});

test('a condition with no keyword to name it by is reported, not silently dropped', () => {
    const orphan = guided({ model: 'a.safetensors', keywords: '', useWhen: 'a throne room' });
    const fine = guided({ model: 'b.safetensors', keywords: 'dungeon', useWhen: 'underground' });
    assert.deepEqual(loraGuidanceLines([orphan, fine]), ['dungeon - underground']);
    assert.deepEqual(unnameableLoraRows([orphan, fine]).map(r => r.model), ['a.safetensors']);
    assert.deepEqual(guidedLoraRows([orphan, fine]).map(r => r.model), ['b.safetensors']);
});

test('described rows keep their stack order, and a stack with none gives nothing', () => {
    const rules = [
        guided({ model: 'b.safetensors', keywords: 'park', useWhen: 'a park' }),
        guided({ model: 'a.safetensors', keywords: 'dungeon', useWhen: 'a dungeon' }),
    ];
    assert.equal(buildLoraGuidance(rules), 'park - a park\ndungeon - a dungeon');
    assert.equal(buildLoraGuidance([]), '');
    assert.equal(buildLoraGuidance(undefined), '');
});

test('surrounding whitespace in a condition does not reach the LLM', () => {
    const rules = [guided({ model: 'a.safetensors', keywords: ' dungeon ,, crypt ', useWhen: '  underground  ' })];
    assert.equal(buildLoraGuidance(rules), 'dungeon, crypt - underground');
});

test('rows stored before Use when existed load with it empty and stay silent', () => {
    const old = normalizeLoraRule({ model: 'a.safetensors', mode: 'keyword', keywords: 'dungeon' });
    assert.equal(old.useWhen, '');
    assert.deepEqual(loraGuidanceLines([old]), []);
    assert.deepEqual(unnameableLoraRows([old]), []);
    // A non-string in storage must not reach the prompt as "undefined" or "[object Object]".
    assert.equal(normalizeLoraRule({ model: 'a.safetensors', useWhen: { bad: 1 } }).useWhen, '');
    assert.equal(normalizeLoraRule({ model: 'a.safetensors', useWhen: null }).useWhen, '');
});

test('a condition survives a save-and-reload round trip', () => {
    const rule = normalizeLoraRule({
        model: 'a.safetensors', mode: 'keyword', keywords: 'dungeon', useWhen: 'underground',
    });
    const reloaded = normalizeLoraRule(JSON.parse(JSON.stringify(rule)));
    assert.equal(reloaded.useWhen, 'underground');
    assert.deepEqual(loraGuidanceLines([reloaded]), ['dungeon - underground']);
});
