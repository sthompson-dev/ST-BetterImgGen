// ============================================================
// Image workbench: the state behind the advanced edit screen for a generated
// image — what was recorded against the image, what the user has changed
// since, and what Accept and "Save stack to config" write back.
//
// Pure module, no SillyTavern imports, so it can be tested with
// `node --test tests/image-workbench.test.js`.
//
// The screen edits three things and nothing else: the base prompt, the LoRA
// stack and the seed. Everything else — model, sampler, size, style prefix,
// negative prompt — comes from the active config, so an image reopened a week
// later still renders through whatever that config says today.
//
// "Base prompt" matters. What the chat stores against an image is the prompt
// *after* trigger words were prepended, so reopening that text and swapping a
// LoRA would leave the old LoRA's triggers behind: `applyLoraTriggers` only
// ever adds, and skips what the prompt already contains. The workbench
// therefore records the prompt as it was *before* triggers, edits that, and
// re-derives the trigger words on every attempt.
// ============================================================

import { normalizeStackRow } from './settings-model.js';
import { selectActiveLoras } from './lora-stack.js';

/** Bumped when the recorded shape changes in a way older readers cannot take. */
export const RECORD_VERSION = 1;

/**
 * The fields of a LoRA row worth storing against an image.
 *
 * `origin` comes along because it is what says how a row applies once the
 * stack is away from the panels that produced it: a style row always applies,
 * a trigger row waits for its keyword, a character row always applies because
 * the character that brought it in has already become tags in the prompt. It is also what lets "Save stack to
 * config" tell apart the rows it owns from the universal ones it must not
 * touch (Q28). The base models are deliberately left behind — gating happened
 * when the stack was composed, and re-deciding it later would silently drop a
 * row from an image the user is trying to reproduce.
 */
function trimRule(rule) {
    const r = normalizeStackRow(rule);
    const row = {
        id: r.id,
        model: r.model,
        on: r.on,
        origin: r.origin,
        keywords: r.keywords,
        sm: r.sm,
        sc: r.sc,
        linked: r.linked,
        triggers: r.triggers,
    };
    // Which character brought the row in, and the keyword that went into the
    // prompt for them. Display only, and unrecoverable later: by the time
    // anything reads this back, the name in the prompt is a list of tags.
    if (r.origin === 'character') {
        row.char = r.char;
        row.keyword = r.keyword;
    }
    return row;
}

/** The rows of a stack that belong to the config: the ones Save writes back. */
export function styleRowsOf(stack) {
    return (Array.isArray(stack) ? stack : []).map(trimRule).filter(r => r.origin === 'style');
}

/**
 * The record stored on a media attachment so the image can be reopened with
 * the settings that made it.
 *
 * The whole stack is kept, not just the rows that fired: the workbench lets
 * you switch a row on, and a row you cannot see is a row you cannot switch on.
 * At roughly 90 bytes a row this costs about a kilobyte per image in the chat
 * file, which is small beside the image itself.
 */
export function buildImageRecord({ basePrompt, rules, seed, configId }) {
    return {
        v: RECORD_VERSION,
        basePrompt: String(basePrompt ?? ''),
        seed: Number.isFinite(Number(seed)) ? Number(seed) : -1,
        // Which config rendered it. A re-render follows the image, not the
        // chat: the card's link may have changed, or the image may have been
        // made under a config that is no longer active.
        configId: typeof configId === 'string' && configId ? configId : null,
        stack: (Array.isArray(rules) ? rules : []).map(trimRule),
    };
}

/**
 * What the workbench should open with.
 *
 * `recorded` is false for an image generated before this feature existed, or
 * by anything else: there is nothing to restore, so the active config's
 * current stack stands in and the screen says so rather than pretending the
 * image came from it.
 *
 * A record from a newer version is treated as absent for the same reason — a
 * stack we half-understand would be shown as fact and then saved over the
 * config.
 *
 * @param {object} attachment  a media entry from `message.extra.media`
 * @param {object} fallback    `{ rules, prompt, seed }` from the active config
 */
export function readImageRecord(attachment, fallback = {}) {
    const record = attachment?.bimgRecord;
    const usable = record
        && typeof record === 'object'
        && record.v === RECORD_VERSION
        && Array.isArray(record.stack);

    if (!usable) {
        return {
            recorded: false,
            // The stored title is the post-trigger prompt. It is the only text
            // there is for an older image, so it is what the user edits; the
            // screen warns that its triggers are already baked in.
            basePrompt: String(attachment?.title ?? fallback.prompt ?? ''),
            seed: Number.isFinite(Number(attachment?.seed)) ? Number(attachment.seed) : -1,
            // No record means no config either: fall through to the active one.
            configId: null,
            stack: (Array.isArray(fallback.rules) ? fallback.rules : []).map(trimRule),
        };
    }

    return {
        recorded: true,
        basePrompt: String(record.basePrompt ?? ''),
        seed: Number.isFinite(Number(record.seed)) ? Number(record.seed) : -1,
        configId: typeof record.configId === 'string' && record.configId ? record.configId : null,
        stack: record.stack.map(trimRule),
    };
}

/** The comparable part of a row: its id names it, the rest is what it does. */
function ruleSignature(rule) {
    const r = trimRule(rule);
    return JSON.stringify([r.model, r.on, r.origin, r.keywords, r.sm, r.sc, r.linked, r.triggers]);
}

/**
 * The ids of rows in `stack` that the saved config does not have, or has
 * differently. A row the user added here counts as changed; a row they
 * removed cannot be marked on a screen that no longer shows it, so
 * `removedFromConfig` reports those separately.
 */
export function changedRuleIds(stack, savedRules) {
    const saved = new Map((Array.isArray(savedRules) ? savedRules : []).map(r => [r.id, r]));
    const out = new Set();
    // Trigger rows are universal: they are not in the config and never will
    // be, so comparing them against it would mark every one of them changed.
    for (const rule of styleRowsOf(stack)) {
        const match = saved.get(rule?.id);
        if (!match || ruleSignature(match) !== ruleSignature(rule)) out.add(rule.id);
    }
    return out;
}

/** Rows the config has that this stack has dropped. */
export function removedFromConfig(stack, savedRules) {
    const here = new Set(styleRowsOf(stack).map(r => r?.id));
    return (Array.isArray(savedRules) ? savedRules : []).filter(r => !here.has(r?.id));
}

/**
 * Do the stack's style rows differ from the saved config at all — in content,
 * in membership or in order? Order counts: the stack is chained in array
 * order, so two stacks with the same rows in a different order are two
 * different stacks. Trigger rows are left out: they are not the config's to
 * differ from (Q28).
 */
export function stackDiffers(stack, savedRules) {
    const a = styleRowsOf(stack).map(r => r.id + ruleSignature(r));
    const b = (Array.isArray(savedRules) ? savedRules : []).map(r => r.id + ruleSignature(r));
    return JSON.stringify(a) !== JSON.stringify(b);
}

/**
 * A one-line description of what the stack does to this prompt, for the
 * screen's summary: `3 of 7 applying`.
 */
export function stackSummary(stack, prompt) {
    const total = Array.isArray(stack) ? stack.length : 0;
    const active = selectActiveLoras(stack, prompt).length;
    return { total, active };
}

/**
 * The seed the next attempt should use. A locked seed is held so that a
 * difference between two attempts is the user's edit and not fresh noise;
 * unlocked, every attempt rolls its own.
 */
export function nextSeed(seed, locked) {
    if (locked) {
        const n = Number(seed);
        if (Number.isFinite(n) && n >= 0) return Math.floor(n);
    }
    return Math.floor(Math.random() * 2147483647);
}

/**
 * Hold the attempts made in one sitting. Nothing here reaches the chat until
 * Accept, so a session that is closed leaves the message exactly as it was.
 */
export function createSession(initial) {
    return { attempts: [], current: -1, draft: { ...initial } };
}

/** Record a finished attempt and make it the one on screen. */
export function addAttempt(session, attempt) {
    session.attempts.push({ n: session.attempts.length + 1, ...attempt });
    session.current = session.attempts.length - 1;
    return session.attempts[session.current];
}

/** The attempt on screen, or null before the first one (or with no session). */
export function currentAttempt(session) {
    return session?.attempts?.[session.current] ?? null;
}

/**
 * Put an earlier attempt's settings back in the controls, so the user can
 * branch off attempt 2 after deciding attempt 4 went too far.
 */
export function selectAttempt(session, index) {
    const attempt = session.attempts[index];
    if (!attempt) return null;
    session.current = index;
    session.draft = {
        ...session.draft,
        basePrompt: attempt.basePrompt,
        seed: attempt.seed,
        stack: attempt.stack.map(trimRule),
    };
    return attempt;
}
