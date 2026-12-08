// ============================================================
// Config links: which configuration generates for a given character card.
//
// Pure module, no SillyTavern imports, so it can be tested with
// `node --test tests/config-links.test.js`.
//
// The map is universal, not per-config, and keyed by the card's **avatar
// filename**:
//
//   { "celeste.png": { configId: "cfg_1", label: "Celeste" } }
//
// Why the filename and not the name: SillyTavern stores group members as
// avatar filenames, names are editable and two cards can share one. `label` is
// only ever shown to the user — it is what lets a link whose card has gone say
// "Kaya" rather than "kaya_old.png".
//
// Cards only. A group chat has no link of its own and falls through to the
// active config, exactly as it did before this existed: with several members
// and possibly several links there is no non-arbitrary winner, and guessing
// one would be worse than not linking at all.
//
// Nothing here switches anything. The link is read when the generate dialog
// opens; `activeConfigId` is never written to, so a config the user picked by
// hand stays picked.
// ============================================================

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * Bring a stored map up to shape, dropping anything unusable.
 *
 * Entries are also accepted as a bare config id string, which is what the map
 * would most obviously have been written as by hand.
 */
export function normalizeConfigLinks(raw) {
    if (!isPlainObject(raw)) return {};
    const out = {};
    for (const [avatar, value] of Object.entries(raw)) {
        if (typeof avatar !== 'string' || !avatar) continue;
        const configId = typeof value === 'string'
            ? value
            : (isPlainObject(value) && typeof value.configId === 'string' ? value.configId : '');
        if (!configId) continue;
        const label = isPlainObject(value) && typeof value.label === 'string' && value.label
            ? value.label
            : avatar;
        out[avatar] = { configId, label };
    }
    return out;
}

/** The config linked to this card, or null for "whatever is active". */
export function resolveLinkedConfigId(links, avatar) {
    if (!isPlainObject(links) || typeof avatar !== 'string' || !avatar) return null;
    return links[avatar]?.configId || null;
}

/** A copy of `links` with this card pointed at `configId`. */
export function setConfigLink(links, avatar, configId, label) {
    const next = normalizeConfigLinks(links);
    if (!avatar || !configId) return next;
    next[avatar] = { configId, label: label || avatar };
    return next;
}

/** A copy of `links` with this card's link removed. */
export function clearConfigLink(links, avatar) {
    const next = normalizeConfigLinks(links);
    delete next[avatar];
    return next;
}

/**
 * Drop links pointing at configs that no longer exist.
 *
 * Called after a config is deleted. The alternative — leaving them and falling
 * back at resolve time — means a config created later could inherit a link
 * meant for a deleted one if ids were ever reused.
 *
 * @returns {{links: object, removed: string[]}} the survivors, and the labels
 *   of what went, so the caller can say what it did.
 */
export function pruneConfigLinks(links, configIds) {
    const live = new Set(Array.isArray(configIds) ? configIds : []);
    const next = {};
    const removed = [];
    for (const [avatar, link] of Object.entries(normalizeConfigLinks(links))) {
        if (live.has(link.configId)) next[avatar] = link;
        else removed.push(link.label);
    }
    return { links: next, removed };
}

/**
 * Links whose card is not in the library any more — almost always a card
 * re-imported under a new filename.
 *
 * They are reported rather than dropped: the user set them deliberately, and
 * a setting that disappears without a word is worse than one that explains
 * itself.
 */
export function danglingConfigLinks(links, cards) {
    const known = new Set((Array.isArray(cards) ? cards : []).map(c => c?.avatar).filter(Boolean));
    return Object.entries(normalizeConfigLinks(links))
        .filter(([avatar]) => !known.has(avatar))
        .map(([avatar, link]) => ({ avatar, ...link }));
}

/**
 * The rows the Card Links list shows, in display order.
 *
 * The cards of the chat the user has open come first, so the common case —
 * "link the character whose chat I am in" — needs no searching at all. Then
 * the cards that are linked, then, when `onlyLinked` is false, the rest of the
 * library. Dangling links come last, where they explain themselves without
 * getting in the way.
 *
 * @param {object[]} cards      the user's library: `{ avatar, name }`
 * @param {object} links        the link map
 * @param {string[]} hereAvatars avatars of the cards in the current chat
 * @param {boolean} onlyLinked  hide library cards that are neither linked nor here
 */
export function buildLinkRows(cards, links, hereAvatars = [], onlyLinked = true) {
    const map = normalizeConfigLinks(links);
    const here = new Set((hereAvatars || []).filter(Boolean));
    const rows = [];

    const library = (Array.isArray(cards) ? cards : []).filter(c => c && typeof c.avatar === 'string');
    const sorted = [...library].sort((a, b) => {
        const byHere = (here.has(b.avatar) ? 1 : 0) - (here.has(a.avatar) ? 1 : 0);
        if (byHere) return byHere;
        const byLinked = (map[b.avatar] ? 1 : 0) - (map[a.avatar] ? 1 : 0);
        if (byLinked) return byLinked;
        return String(a.name || '').localeCompare(String(b.name || ''));
    });

    for (const card of sorted) {
        const link = map[card.avatar];
        if (onlyLinked && !link && !here.has(card.avatar)) continue;
        rows.push({
            avatar: card.avatar,
            name: card.name || card.avatar,
            configId: link?.configId || '',
            here: here.has(card.avatar),
            dangling: false,
        });
    }

    for (const link of danglingConfigLinks(map, library)) {
        rows.push({
            avatar: link.avatar,
            name: link.label,
            configId: link.configId,
            here: false,
            dangling: true,
        });
    }

    return rows;
}

/** How many links point at a card that is actually in the library. */
export function countLiveLinks(links, cards) {
    const all = Object.keys(normalizeConfigLinks(links)).length;
    return all - danglingConfigLinks(links, cards).length;
}
