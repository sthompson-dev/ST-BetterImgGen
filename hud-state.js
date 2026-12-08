// ============================================================
// Quick bar state: the edge rail that sits on the side of the chat so
// switching config, picking a mode and generating cost one click instead of
// three (wand → entry → Configure).
//
// Pure module, no SillyTavern imports, so it can be tested with
// `node --test tests/hud-state.test.js`.
//
// What lives here is everything the rail can decide without touching the DOM:
// where it is parked, what the progress row says, which extra input a mode
// needs, and which of the chat's images are ours. The DOM wiring is in
// index.js, next to the dialogs it opens.
// ============================================================

/** Which edge the rail is parked on. */
export const HUD_SIDES = ['right', 'left'];

/**
 * Stored rail state. `top` is null until the user drags it, so the default
 * position can move between versions without stranding anyone who never
 * touched it; once dragged, their number wins and we leave it alone.
 */
export const DEFAULT_HUD = {
    visible: true,
    open: false,
    top: null,
    side: 'right',
};

/** Smallest gap, in px, we leave above and below the rail when clamping. */
export const HUD_EDGE_MARGIN = 8;

export function normalizeHud(raw) {
    const h = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
    const top = Number(h.top);
    return {
        visible: h.visible !== false,
        open: h.open === true,
        top: Number.isFinite(top) ? top : null,
        side: HUD_SIDES.includes(h.side) ? h.side : DEFAULT_HUD.side,
    };
}

/**
 * Keep the rail on screen.
 *
 * A stored `top` outlives the window it was set in — a dragged-to-the-bottom
 * rail on a tall monitor would otherwise be invisible in a short window, with
 * no way to drag it back.
 *
 * @param {number|null} top Stored offset, or null for "put it where it starts"
 * @param {number} railHeight Measured height of the rail
 * @param {number} viewportHeight Window height
 * @returns {number} A top offset that is on screen
 */
export function clampHudTop(top, railHeight, viewportHeight) {
    const height = Math.max(0, Number(railHeight) || 0);
    const view = Math.max(0, Number(viewportHeight) || 0);
    const max = Math.max(HUD_EDGE_MARGIN, view - height - HUD_EDGE_MARGIN);
    const wanted = Number.isFinite(Number(top)) && top !== null
        ? Number(top)
        : Math.max(HUD_EDGE_MARGIN, (view - height) / 2);
    return Math.min(max, Math.max(HUD_EDGE_MARGIN, wanted));
}

/** Which edge a drop at `x` should dock to. */
export function hudSideFromDrop(x, viewportWidth) {
    const view = Number(viewportWidth) || 0;
    return Number(x) < view / 2 ? 'left' : 'right';
}

/**
 * The stages a generation passes through, in order.
 *
 * These are the real boundaries in generateImage, not a timer: ComfyUI is
 * polled through /history rather than its progress socket, so there is no
 * step count to show and claiming one would be a lie. Each stage carries the
 * share of the bar it fills when it *starts*, so the bar moves on every real
 * transition and never sits at 100% waiting.
 */
export const GEN_STAGES = [
    { id: 'prompt', label: 'asking the LLM', percent: 10 },
    { id: 'tags', label: 'building the prompt', percent: 35 },
    { id: 'render', label: 'rendering in ComfyUI', percent: 55 },
    { id: 'post', label: 'posting to chat', percent: 92 },
];

const STAGE_BY_ID = new Map(GEN_STAGES.map(s => [s.id, s]));

/**
 * What the progress row should show, or null when nothing is running.
 *
 * @param {string|null} stage One of GEN_STAGES' ids
 * @returns {{label: string, percent: number}|null}
 */
export function stageView(stage) {
    const found = STAGE_BY_ID.get(stage);
    if (!found) return null;
    return { label: found.label, percent: found.percent };
}

/**
 * The one extra input a mode needs before it can run, if any.
 *
 * Mirrors the generate dialog: a mode asks for a character name, or for free
 * text, or for neither. Nothing asks for both.
 *
 * @returns {'character'|'freeText'|''}
 */
export function modeInputKind(mode) {
    if (mode?.needsCharacter) return 'character';
    if (mode?.needsFreeText) return 'freeText';
    return '';
}

/**
 * The most recent images this extension put in the chat, newest first.
 *
 * Read from the chat rather than from the in-memory generation history, so the
 * strip survives a reload and so each entry carries the message id the
 * workbench needs to reopen it.
 *
 * @param {Array} chat The host's chat array
 * @param {string} flag The extra key that marks a message as ours
 * @param {number} limit How many to return
 * @returns {Array<{messageId: number, url: string, title: string}>}
 */
export function recentImages(chat, flag, limit = 3) {
    const messages = Array.isArray(chat) ? chat : [];
    const max = Math.max(0, Number(limit) || 0);
    const out = [];
    for (let i = messages.length - 1; i >= 0 && out.length < max; i--) {
        const extra = messages[i]?.extra;
        if (!extra || extra[flag] !== true) continue;
        const media = Array.isArray(extra.media) ? extra.media : [];
        if (media.length === 0) continue;
        const index = typeof extra.media_index === 'number' ? extra.media_index : 0;
        const attachment = media[index] || media[0];
        if (!attachment?.url) continue;
        out.push({ messageId: i, url: attachment.url, title: attachment.title || '' });
    }
    return out;
}
