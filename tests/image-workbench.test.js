// Run with: node --test tests/image-workbench.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeStackRow, createStyleRule } from '../settings-model.js';
import {
    RECORD_VERSION, buildImageRecord, readImageRecord, changedRuleIds, removedFromConfig,
    stackDiffers, stackSummary, styleRowsOf, nextSeed, createSession, addAttempt,
    currentAttempt, selectAttempt,
} from '../image-workbench.js';

const rule = (over) => normalizeStackRow({ on: true, sm: 1, sc: 1, origin: 'style', ...over });

/** A stack as composed for a generation: style rows, then a trigger row. */
const stack = () => [
    rule({ id: 'a', model: 'style.safetensors', sm: 0.4, sc: 0.4, triggers: 'andilf' }),
    rule({ id: 'c', model: 'off.safetensors', on: false, sm: 0.3, sc: 0.3 }),
    rule({ id: 'b', model: 'scene.safetensors', origin: 'trigger', keywords: 'moonlit, night', sm: 0.45, sc: 0.45 }),
];

/** What the config holds: its style rows only. */
const savedStyle = () => stack().filter(r => r.origin === 'style');

// ── Recording ───────────────────────────────────────────

test('a record keeps the whole stack, the base prompt and the seed', () => {
    const record = buildImageRecord({ basePrompt: '1girl, moonlit balcony', rules: stack(), seed: 42 });
    assert.equal(record.v, RECORD_VERSION);
    assert.equal(record.basePrompt, '1girl, moonlit balcony');
    assert.equal(record.seed, 42);
    assert.equal(record.stack.length, 3);
    // Rows that did not fire are kept too, or they could never be switched on.
    assert.deepEqual(record.stack.map(r => r.id), ['a', 'c', 'b']);
    assert.deepEqual(record.stack.map(r => r.origin), ['style', 'style', 'trigger'],
        'where each row came from is recorded, or it could not be re-applied');
});

test('a record survives the round trip into the workbench', () => {
    const record = buildImageRecord({ basePrompt: 'base text', rules: stack(), seed: 7 });
    const state = readImageRecord({ bimgRecord: record, title: 'andilf, base text', seed: 7 });
    assert.equal(state.recorded, true);
    assert.equal(state.basePrompt, 'base text');
    assert.equal(state.seed, 7);
    assert.deepEqual(state.stack.map(r => r.id), ['a', 'c', 'b']);
});

test('an unusable seed is recorded as -1 rather than NaN', () => {
    assert.equal(buildImageRecord({ basePrompt: '', rules: [], seed: undefined }).seed, -1);
    assert.equal(buildImageRecord({ basePrompt: '', rules: [], seed: 'abc' }).seed, -1);
});

// ── Images with no record ───────────────────────────────

test('an image with no record falls back to the config stack and says so', () => {
    const fallback = { rules: stack(), prompt: 'unused', seed: 1 };
    const state = readImageRecord({ title: 'andilf, 1girl', seed: 991 }, fallback);
    assert.equal(state.recorded, false);
    // The stored title is all the text there is, so it is what gets edited.
    assert.equal(state.basePrompt, 'andilf, 1girl');
    assert.equal(state.seed, 991);
    assert.deepEqual(state.stack.map(r => r.id), ['a', 'c', 'b']);
});

test('a record from a newer version is treated as absent, not half-read', () => {
    const record = buildImageRecord({ basePrompt: 'new', rules: stack(), seed: 3 });
    record.v = RECORD_VERSION + 1;
    const state = readImageRecord({ bimgRecord: record, title: 'old text', seed: 5 }, { rules: [] });
    assert.equal(state.recorded, false);
    assert.equal(state.basePrompt, 'old text');
    assert.deepEqual(state.stack, []);
});

test('junk in place of a record does not throw', () => {
    for (const bad of [null, 'string', 42, {}, { v: RECORD_VERSION }, { v: RECORD_VERSION, stack: 'no' }]) {
        const state = readImageRecord({ bimgRecord: bad, title: 't' }, { rules: [] });
        assert.equal(state.recorded, false);
    }
});

// ── Comparing against the saved config ──────────────────

test('an untouched stack reports no changes', () => {
    const saved = savedStyle();
    const draft = stack();
    assert.equal(changedRuleIds(draft, saved).size, 0);
    assert.equal(stackDiffers(draft, saved), false);
});

test('a strength or switch change is attributed to its own row', () => {
    const saved = savedStyle();
    const draft = stack();
    draft[0].sm = 0.9;
    assert.deepEqual([...changedRuleIds(draft, saved)], ['a']);
    draft[1].on = true;
    assert.deepEqual([...changedRuleIds(draft, saved)].sort(), ['a', 'c']);
});

test('a row added in the workbench counts as changed', () => {
    const saved = savedStyle();
    const draft = [...stack(), rule({ id: 'd', model: 'extra.safetensors' })];
    assert.deepEqual([...changedRuleIds(draft, saved)], ['d']);
    assert.equal(stackDiffers(draft, saved), true);
});

test('a row removed in the workbench is reported separately', () => {
    const saved = savedStyle();
    const draft = stack().filter(r => r.id !== 'c');
    assert.equal(changedRuleIds(draft, saved).size, 0);
    assert.deepEqual(removedFromConfig(draft, saved).map(r => r.id), ['c']);
    assert.equal(stackDiffers(draft, saved), true);
});

test('reordering is a difference: the stack is chained in array order', () => {
    const saved = savedStyle();
    const draft = [stack()[1], stack()[0], stack()[2]].map(r => ({ ...r }));
    assert.equal(changedRuleIds(draft, saved).size, 0);
    assert.equal(stackDiffers(draft, saved), true);
});

// ── Q28: the universal rows are not the config's to save ──

test('trigger rows in the stack are never compared against the config', () => {
    const saved = savedStyle();
    const draft = stack();
    const trigger = draft.find(r => r.origin === 'trigger');
    trigger.sm = 1.9;
    trigger.on = false;
    trigger.keywords = 'something else entirely';
    assert.equal(changedRuleIds(draft, saved).size, 0, 'retuning a universal row is not a config change');
    assert.equal(stackDiffers(draft, saved), false);
    assert.deepEqual(removedFromConfig(draft, saved), []);
});

test('styleRowsOf is what Save writes back: style rows only, in stack order', () => {
    const rows = styleRowsOf(stack());
    assert.deepEqual(rows.map(r => r.id), ['a', 'c']);
    assert.ok(rows.every(r => r.origin === 'style'));
});

test('a trigger row removed from the stack does not look like a config removal', () => {
    const saved = savedStyle();
    const draft = stack().filter(r => r.origin !== 'trigger');
    assert.deepEqual(removedFromConfig(draft, saved), []);
    assert.equal(stackDiffers(draft, saved), false);
});

test('the id alone does not make two rows equal', () => {
    const saved = stack();
    const draft = stack();
    draft[0].model = 'something-else.safetensors';
    assert.deepEqual([...changedRuleIds(draft, saved)], ['a']);
});

// ── Summary ─────────────────────────────────────────────

test('the summary counts the rows that apply to this prompt', () => {
    const s = stack();
    assert.deepEqual(stackSummary(s, 'a quiet room'), { total: 3, active: 1 });
    // The keyword row joins in once its keyword is in the prompt.
    assert.deepEqual(stackSummary(s, 'a moonlit balcony'), { total: 3, active: 2 });
});

// ── Seed ────────────────────────────────────────────────

test('a locked seed is held and an unlocked one is rolled', () => {
    assert.equal(nextSeed(1234, true), 1234);
    const rolled = nextSeed(1234, false);
    assert.ok(Number.isInteger(rolled) && rolled >= 0 && rolled <= 2147483647);
});

test('a locked but unusable seed still produces a real one', () => {
    for (const bad of [-1, NaN, undefined, 'x']) {
        const n = nextSeed(bad, true);
        assert.ok(Number.isInteger(n) && n >= 0, `bad seed ${bad} gave ${n}`);
    }
});

// ── Session ─────────────────────────────────────────────

test('attempts are numbered from one and the newest is on screen', () => {
    const session = createSession({ basePrompt: 'p', seed: 1, stack: stack(), locked: true });
    assert.equal(currentAttempt(session), null);
    addAttempt(session, { url: 'a', basePrompt: 'p', seed: 1, stack: stack() });
    addAttempt(session, { url: 'b', basePrompt: 'p2', seed: 2, stack: stack() });
    assert.equal(session.attempts.length, 2);
    assert.equal(currentAttempt(session).n, 2);
    assert.equal(currentAttempt(session).url, 'b');
});

test('selecting an earlier attempt puts its settings back in the controls', () => {
    const session = createSession({ basePrompt: 'p', seed: 1, stack: stack(), locked: true });
    const first = stack();
    first[0].sm = 0.1;
    addAttempt(session, { url: 'a', basePrompt: 'first text', seed: 11, stack: first });
    addAttempt(session, { url: 'b', basePrompt: 'second text', seed: 22, stack: stack() });

    selectAttempt(session, 0);
    assert.equal(session.current, 0);
    assert.equal(session.draft.basePrompt, 'first text');
    assert.equal(session.draft.seed, 11);
    assert.equal(session.draft.stack[0].sm, 0.1);

    // The restored stack is a copy: editing it must not rewrite the attempt.
    session.draft.stack[0].sm = 0.9;
    assert.equal(session.attempts[0].stack[0].sm, 0.1);
});

test('selecting an attempt that is not there changes nothing', () => {
    const session = createSession({ basePrompt: 'p', seed: 1, stack: [], locked: true });
    addAttempt(session, { url: 'a', basePrompt: 'p', seed: 1, stack: [] });
    assert.equal(selectAttempt(session, 5), null);
    assert.equal(session.current, 0);
});

// ── Which config made the image ─────────────────────────

test('a record names the config that rendered the image', () => {
    const record = buildImageRecord({ basePrompt: 'p', rules: stack(), seed: 7, configId: 'cfg_anime' });
    assert.equal(record.configId, 'cfg_anime');

    const read = readImageRecord({ bimgRecord: record });
    assert.equal(read.configId, 'cfg_anime', 'a re-render follows the image, not the chat');
});

test('a record made before configs were noted reads as no config', () => {
    for (const given of [undefined, null, '', 42]) {
        assert.equal(buildImageRecord({ basePrompt: 'p', rules: [], seed: 1, configId: given }).configId, null);
    }
    const stale = { v: RECORD_VERSION, basePrompt: 'p', seed: 1, stack: [] };
    assert.equal(readImageRecord({ bimgRecord: stale }).configId, null);
});

test('an unrecorded image falls through to the active config', () => {
    const read = readImageRecord({ title: 'andilf, 1girl' }, { rules: stack() });
    assert.equal(read.recorded, false);
    assert.equal(read.configId, null, 'no record means no config either');
});

// ── Character rows on the record ──────────────────────────

test('a recorded character row keeps who it belongs to and the keyword used', () => {
    const stack = [rule({ model: 'c.safetensors', origin: 'character', char: 'Celeste', keyword: 'c3l3st3' })];
    const record = buildImageRecord({ basePrompt: 'c3l3st3, blue hair', rules: stack, seed: 7, configId: 'c1' });
    assert.equal(record.stack[0].char, 'Celeste');
    assert.equal(record.stack[0].keyword, 'c3l3st3');

    const reopened = readImageRecord({ bimgRecord: record });
    assert.equal(reopened.stack[0].char, 'Celeste');
});

test('Save writes style rows only: a character row is not the config’s', () => {
    const stack = [
        rule({ id: 'a', model: 'style.safetensors', origin: 'style' }),
        rule({ id: 'b', model: 'c.safetensors', origin: 'character', char: 'Celeste' }),
    ];
    assert.deepEqual(styleRowsOf(stack).map(r => r.id), ['a']);
    // And a character row never counts as a difference from the config.
    assert.equal(stackDiffers(stack, [stack[0]]), false);
    assert.equal(changedRuleIds(stack, [stack[0]]).size, 0);
});

test('a character row applies to any prompt, so it counts in the summary', () => {
    const stack = [rule({ model: 'c.safetensors', origin: 'character', char: 'Celeste' })];
    assert.deepEqual(stackSummary(stack, 'nothing names her'), { total: 1, active: 1 });
});
