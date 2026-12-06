// Run with: node --test tests/config-links.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    normalizeConfigLinks, resolveLinkedConfigId, setConfigLink, clearConfigLink,
    pruneConfigLinks, danglingConfigLinks, buildLinkRows, countLiveLinks,
} from '../config-links.js';

const CARDS = [
    { avatar: 'celeste.png', name: 'Celeste' },
    { avatar: 'mira_v2.png', name: 'Mira' },
    { avatar: 'riverside_inn.png', name: 'Riverside Inn' },
    { avatar: 'alan.png', name: 'Alan' },
];

const links = () => ({
    'celeste.png': { configId: 'c1', label: 'Celeste' },
    'kaya_old.png': { configId: 'c3', label: 'Kaya' },
});

// ── Shape ───────────────────────────────────────────────

test('a bare config id is accepted as an entry', () => {
    const out = normalizeConfigLinks({ 'celeste.png': 'c1' });
    assert.deepEqual(out, { 'celeste.png': { configId: 'c1', label: 'celeste.png' } });
});

test('junk entries are dropped rather than carried', () => {
    const out = normalizeConfigLinks({
        'good.png': { configId: 'c1', label: 'Good' },
        'empty.png': { configId: '' },
        'wrong.png': 42,
        'null.png': null,
        '': { configId: 'c1' },
    });
    assert.deepEqual(Object.keys(out), ['good.png']);
});

test('anything that is not an object normalizes to an empty map', () => {
    for (const bad of [null, undefined, 'x', 7, []]) {
        assert.deepEqual(normalizeConfigLinks(bad), {});
    }
});

// ── Resolving ───────────────────────────────────────────

test('a linked card resolves to its config, an unlinked one to null', () => {
    assert.equal(resolveLinkedConfigId(links(), 'celeste.png'), 'c1');
    assert.equal(resolveLinkedConfigId(links(), 'mira_v2.png'), null);
});

test('resolving without a card is null, not a throw', () => {
    assert.equal(resolveLinkedConfigId(links(), ''), null);
    assert.equal(resolveLinkedConfigId(links(), undefined), null);
    assert.equal(resolveLinkedConfigId(null, 'celeste.png'), null);
});

// ── Setting and clearing ────────────────────────────────

test('setting a link does not touch the map it was given', () => {
    const before = links();
    const after = setConfigLink(before, 'mira_v2.png', 'c2', 'Mira');
    assert.equal(after['mira_v2.png'].configId, 'c2');
    assert.equal(before['mira_v2.png'], undefined, 'the original map is unchanged');
});

test('clearing a link removes only that one', () => {
    const after = clearConfigLink(links(), 'celeste.png');
    assert.equal(after['celeste.png'], undefined);
    assert.equal(after['kaya_old.png'].configId, 'c3');
});

test('setting with nothing to set changes nothing', () => {
    assert.deepEqual(setConfigLink(links(), '', 'c1', 'x'), links());
    assert.deepEqual(setConfigLink(links(), 'a.png', '', 'x'), links());
});

// ── Pruning after a config is deleted ───────────────────

test('links to a deleted config are pruned and reported by label', () => {
    const { links: kept, removed } = pruneConfigLinks(links(), ['c1', 'c2']);
    assert.deepEqual(Object.keys(kept), ['celeste.png']);
    assert.deepEqual(removed, ['Kaya'], 'reported by label, not by filename');
});

test('pruning with every config alive keeps everything', () => {
    const { links: kept, removed } = pruneConfigLinks(links(), ['c1', 'c2', 'c3']);
    assert.deepEqual(Object.keys(kept).sort(), ['celeste.png', 'kaya_old.png']);
    assert.deepEqual(removed, []);
});

// ── Dangling links ──────────────────────────────────────

test('a link whose card is gone is reported, with its label', () => {
    const gone = danglingConfigLinks(links(), CARDS);
    assert.equal(gone.length, 1);
    assert.equal(gone[0].avatar, 'kaya_old.png');
    assert.equal(gone[0].label, 'Kaya');
});

test('live links are counted apart from dangling ones', () => {
    assert.equal(countLiveLinks(links(), CARDS), 1);
    assert.equal(countLiveLinks({}, CARDS), 0);
});

// ── Row building ────────────────────────────────────────

test('cards in the current chat come first, then linked, then the rest', () => {
    const rows = buildLinkRows(CARDS, links(), ['riverside_inn.png'], false);
    assert.deepEqual(rows.map(r => r.avatar), [
        'riverside_inn.png', // in this chat
        'celeste.png',       // linked
        'alan.png',          // the rest, by name
        'mira_v2.png',
        'kaya_old.png',      // dangling, last
    ]);
    assert.equal(rows[0].here, true);
    assert.equal(rows[4].dangling, true);
});

test('onlyLinked hides library cards that are neither linked nor here', () => {
    const rows = buildLinkRows(CARDS, links(), ['mira_v2.png'], true);
    assert.deepEqual(rows.map(r => r.avatar), ['mira_v2.png', 'celeste.png', 'kaya_old.png']);
});

test('a dangling link is shown even when only linked cards are listed', () => {
    const rows = buildLinkRows(CARDS, { 'kaya_old.png': { configId: 'c3', label: 'Kaya' } }, [], true);
    assert.deepEqual(rows.map(r => r.avatar), ['kaya_old.png']);
    assert.equal(rows[0].dangling, true);
});

test('a row carries the name for display and the avatar as the key', () => {
    const rows = buildLinkRows(CARDS, links(), [], true);
    const celeste = rows.find(r => r.avatar === 'celeste.png');
    assert.equal(celeste.name, 'Celeste');
    assert.equal(celeste.configId, 'c1');
});

test('an empty library still lists the dangling links', () => {
    const rows = buildLinkRows([], links(), [], true);
    assert.deepEqual(rows.map(r => r.avatar).sort(), ['celeste.png', 'kaya_old.png']);
    assert.ok(rows.every(r => r.dangling), 'with no library, every link dangles');
});
