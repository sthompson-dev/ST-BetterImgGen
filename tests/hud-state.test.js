// Run with: node --test tests/hud-state.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    DEFAULT_HUD, HUD_EDGE_MARGIN, GEN_STAGES,
    normalizeHud, clampHudTop, hudSideFromDrop, stageView, modeInputKind, recentImages,
} from '../hud-state.js';

const FLAG = 'better_img_gen';

const ourMessage = (url, { index = 0, title = '' } = {}) => ({
    extra: {
        [FLAG]: true,
        media: [{ url, title }],
        media_index: index,
    },
});

// ── Stored shape ────────────────────────────────────────

test('nothing stored gives the defaults', () => {
    assert.deepEqual(normalizeHud(undefined), DEFAULT_HUD);
    assert.deepEqual(normalizeHud(null), DEFAULT_HUD);
    assert.deepEqual(normalizeHud('rail'), DEFAULT_HUD);
    assert.deepEqual(normalizeHud([]), DEFAULT_HUD);
});

test('the rail is visible and closed until told otherwise', () => {
    const out = normalizeHud({});
    assert.equal(out.visible, true);
    assert.equal(out.open, false);
});

test('only an explicit false hides it, so junk cannot', () => {
    assert.equal(normalizeHud({ visible: false }).visible, false);
    assert.equal(normalizeHud({ visible: 0 }).visible, true);
    assert.equal(normalizeHud({ visible: 'no' }).visible, true);
});

test('an unknown side falls back to the right edge', () => {
    assert.equal(normalizeHud({ side: 'top' }).side, 'right');
    assert.equal(normalizeHud({ side: 'left' }).side, 'left');
});

test('a top that is not a number becomes null, not NaN', () => {
    assert.equal(normalizeHud({ top: 'high' }).top, null);
    assert.equal(normalizeHud({ top: NaN }).top, null);
    assert.equal(normalizeHud({ top: 120 }).top, 120);
    assert.equal(normalizeHud({ top: 0 }).top, 0);
});

// ── Staying on screen ───────────────────────────────────

test('an untouched rail starts centred on its edge', () => {
    assert.equal(clampHudTop(null, 200, 1000), 400);
});

test('a rail parked below a shorter window is pulled back on screen', () => {
    // Dragged to 900 on a tall monitor, reopened in a 600px window.
    assert.equal(clampHudTop(900, 200, 600), 600 - 200 - HUD_EDGE_MARGIN);
});

test('a rail dragged above the top stops at the margin', () => {
    assert.equal(clampHudTop(-300, 200, 1000), HUD_EDGE_MARGIN);
});

test('a rail taller than the window still leaves its top reachable', () => {
    assert.equal(clampHudTop(500, 900, 400), HUD_EDGE_MARGIN);
});

test('a position that already fits is left alone', () => {
    assert.equal(clampHudTop(250, 200, 1000), 250);
});

// ── Which edge ──────────────────────────────────────────

test('a drop docks to the nearer edge', () => {
    assert.equal(hudSideFromDrop(100, 1200), 'left');
    assert.equal(hudSideFromDrop(1100, 1200), 'right');
});

test('a drop on the midpoint docks right, matching the default', () => {
    assert.equal(hudSideFromDrop(600, 1200), 'right');
});

// ── Progress ────────────────────────────────────────────

test('no stage means nothing to show', () => {
    assert.equal(stageView(null), null);
    assert.equal(stageView('elsewhere'), null);
});

test('every stage has a label and a percentage', () => {
    for (const stage of GEN_STAGES) {
        const view = stageView(stage.id);
        assert.ok(view.label.length > 0, stage.id);
        assert.ok(view.percent > 0 && view.percent < 100, stage.id);
    }
});

test('the bar only ever moves forward, and never reaches 100 while running', () => {
    const percents = GEN_STAGES.map(s => stageView(s.id).percent);
    assert.deepEqual(percents, [...percents].sort((a, b) => a - b));
    assert.ok(Math.max(...percents) < 100);
});

// ── What a mode asks for ────────────────────────────────

test('a mode asks for a character, for free text, or for neither', () => {
    assert.equal(modeInputKind({ needsCharacter: true }), 'character');
    assert.equal(modeInputKind({ needsFreeText: true }), 'freeText');
    assert.equal(modeInputKind({}), '');
    assert.equal(modeInputKind(undefined), '');
});

test('a mode claiming both gets the character field, as the dialog does', () => {
    assert.equal(modeInputKind({ needsCharacter: true, needsFreeText: true }), 'character');
});

// ── Recent images ───────────────────────────────────────

test('our images come back newest first, with the id the workbench needs', () => {
    const chat = [ourMessage('a.png'), ourMessage('b.png'), ourMessage('c.png')];
    const out = recentImages(chat, FLAG, 3);
    assert.deepEqual(out.map(r => r.url), ['c.png', 'b.png', 'a.png']);
    assert.deepEqual(out.map(r => r.messageId), [2, 1, 0]);
});

test('other extensions’ images and plain messages are left alone', () => {
    const chat = [
        { mes: 'hello' },
        { extra: { media: [{ url: 'theirs.png' }] } },
        ourMessage('ours.png'),
    ];
    assert.deepEqual(recentImages(chat, FLAG, 3).map(r => r.url), ['ours.png']);
});

test('the shown image is the one the gallery is on, not always the first', () => {
    const message = {
        extra: {
            [FLAG]: true,
            media: [{ url: 'first.png' }, { url: 'second.png' }],
            media_index: 1,
        },
    };
    assert.equal(recentImages([message], FLAG, 3)[0].url, 'second.png');
});

test('a media_index past the end falls back rather than throwing', () => {
    const message = { extra: { [FLAG]: true, media: [{ url: 'only.png' }], media_index: 7 } };
    assert.equal(recentImages([message], FLAG, 3)[0].url, 'only.png');
});

test('ours but with no image is skipped', () => {
    const chat = [
        { extra: { [FLAG]: true, media: [] } },
        { extra: { [FLAG]: true } },
        { extra: { [FLAG]: true, media: [{ title: 'no url' }] } },
        ourMessage('real.png'),
    ];
    assert.deepEqual(recentImages(chat, FLAG, 3).map(r => r.url), ['real.png']);
});

test('the limit is honoured, and a missing chat is not a crash', () => {
    const chat = [ourMessage('a.png'), ourMessage('b.png'), ourMessage('c.png'), ourMessage('d.png')];
    assert.equal(recentImages(chat, FLAG, 2).length, 2);
    assert.deepEqual(recentImages(undefined, FLAG, 3), []);
    assert.deepEqual(recentImages(chat, FLAG, 0), []);
});
