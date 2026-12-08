// ============================================================
// ST-BetterImgGen v2.0.0 — ComfyUI Image Generation Extension for SillyTavern 
// Extension ID: ST-BetterImgGen
// Display Name: Better Image Generation
// ============================================================

import { extension_settings, getContext } from '../../../extensions.js';
import { saveSettingsDebounced, generateQuietPrompt, getRequestHeaders } from '../../../../script.js';
import {
    normalizeSettings, createSettingsView, createDraftView, getActiveConfig, makeId,
    createStyleRule, createTriggerLora, splitLoraList,
    normalizeCharacter, characterLoraApplies, withLoraLabel,
    LORA_STRENGTH_MIN, LORA_STRENGTH_MAX, BASE_MODELS,
} from './settings-model.js';
import {
    createDraft, dirtyPanels, isDirty, validateDraft, commitDraft,
    validateConfigName, uniqueName, addConfig, duplicateConfig, renameConfig, deleteConfig,
    addMode, removeMode, loadTemplateIntoMode, serverOptions, missingServerValues,
} from './config-draft.js';
import {
    normalizeHud, clampHudTop, hudSideFromDrop, stageView, modeInputKind, recentImages,
} from './hud-state.js';
import {
    missingModeInput, buildModeInstruction, buildLlmPrompt, assemblePositivePrompt,
    buildCharacterTestScene, resolveCharacterTest,
} from './prompt-pipeline.js';
import {
    selectActiveLoras, applyLoraTriggers, applyLoraStack, describeLoraStack, composeStack,
    pendingLoraTriggers, loraStrength, loraClipStrength, loraDisplayName, markLikelyTriggers,
    loraLabel, loraMatchesText,
    isTriggerRow, eligibleTriggerLoras, deadTriggerLoras, characterStackRows,
    buildLoraGuidance, loraGuidanceLines, guidedTriggerLoras, unnameableTriggerLoras,
} from './lora-stack.js';
import {
    buildImageRecord, readImageRecord, changedRuleIds, removedFromConfig, stackDiffers,
    stackSummary, styleRowsOf, nextSeed, createSession, addAttempt, currentAttempt, selectAttempt,
} from './image-workbench.js';
import {
    resolveLinkedConfigId, setConfigLink, clearConfigLink, normalizeConfigLinks,
    buildLinkRows, countLiveLinks,
} from './config-links.js';

// ── Verify imports ───────────────────────────────────────
console.log('[BetterImgGen] generateQuietPrompt imported:', typeof generateQuietPrompt);
if (typeof generateQuietPrompt !== 'function') {
    console.error('[BetterImgGen] generateQuietPrompt is NOT a function — LLM calls will fail');
}

// ── Build stamp ───────────────────────────────────────────
// Logged at module scope, before any other work, so the browser console shows
// which build is actually being served. If this line is missing or the version
// is stale, the deployed file (or a cached copy of it) is not the current one.
const BETTERIMGGEN_BUILD = '2.0.0+configs.2026-12-04';
console.log(`%c[BetterImgGen] module loaded — build ${BETTERIMGGEN_BUILD}`, 'color:#e07b39;font-weight:bold');
window.BETTERIMGGEN_BUILD = BETTERIMGGEN_BUILD;

// ── Constants ─────────────────────────────────────────────

const EXTENSION_ID = 'ST-BetterImgGen';
const EXTENSION_NAME = 'Better Image Generation';
const SETTINGS_KEY = 'ST-BetterImgGen';
const LOCALSTORAGE_KEY = 'ST-BetterImgGen-settings';
// One-time copy of the pre-config (v1) settings, written just before migration.
const LOCALSTORAGE_V1_BACKUP_KEY = 'ST-BetterImgGen-settings-v1-backup';

// ── SillyTavern media constants ──────────────────────────────
// Mirrored from public/scripts/constants.js. getContext() does not expose
// these enums and a third-party extension cannot import that module, so the
// literals are repeated here. They are part of the saved chat format, so they
// change rarely — but if a generated message ever renders without the gallery
// arrows, check these against the host's constants.js first.
const MEDIA_TYPE_IMAGE = 'image';
const MEDIA_DISPLAY_GALLERY = 'gallery';
const MEDIA_SOURCE_GENERATED = 'generated';
const SCROLL_BEHAVIOR_KEEP = 'keep';
const SWIPE_DIRECTION_RIGHT = 'right';
const IMAGE_OVERSWIPE_ROLLOVER = 'rollover';

// Marks the messages and attachments this extension owns. The IMAGE_SWIPED
// event fires for every image message in the chat, including the built-in
// Stable Diffusion extension's, so the swipe handler needs a way to tell ours
// apart and leave the rest alone.
const BETTERIMGGEN_GENERATION_TYPE = 'better_img_gen';
const BETTERIMGGEN_MESSAGE_FLAG = 'better_img_gen';

// ── Default Settings ──────────────────────────────────────

// Defaults, the universal/per-config split and the v1 → v2 migration live in
// settings-model.js. getSettings() returns a view whose per-config keys read
// and write the active config.

// Maximum cache age: 1 hour
const CACHE_MAX_AGE_MS = 60 * 60 * 1000;

// ── State ─────────────────────────────────────────────────

let isGenerationRunning = false;

// Wand menu entry bookkeeping
const WAND_ENTRY_ID = `${EXTENSION_ID}-wand-entry`;
let wandMenuObserver = null;
let wandMenuButtonHooked = false;

// ── Initialisation ────────────────────────────────────────

/**
 * Run one init step in isolation so a failure in it cannot take down the others.
 * In particular the wand entry must register even if settings loading throws,
 * otherwise the extension silently disappears from the UI.
 */
function initStep(label, fn) {
    try {
        return fn();
    } catch (err) {
        console.error(`[BetterImgGen] Init step failed: ${label}`, err);
        toastr?.error?.(`Better Image Generation: ${label} failed. Check console for details.`);
        return undefined;
    }
}

jQuery(async () => {
    // The wand entry goes in first and on its own: it is the only way back into
    // the extension, so it must not depend on any other step succeeding.
    initStep('wand menu registration', registerExtension);

    try {
        await loadSettings();
    } catch (err) {
        console.error('[BetterImgGen] Settings load failed, continuing with defaults:', err);
        toastr?.error?.('Better Image Generation: settings failed to load. Check console for details.');
    }

    initStep('event listener registration', registerEventListeners);
    // After settings, because the rail reads where it was parked; its own step
    // so a failure here cannot take the wand entry or the listeners with it.
    initStep('quick bar', mountHud);

    console.log('[BetterImgGen] Extension initialized');
});

// ── Settings ──────────────────────────────────────────────

function loadFromLocalStorage() {
    try {
        const raw = localStorage.getItem(LOCALSTORAGE_KEY);
        if (raw === null) return null;
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') return parsed;
        console.warn('[BetterImgGen] localStorage data was not an object, ignoring');
        return null;
    } catch (err) {
        console.warn('[BetterImgGen] Could not read from localStorage:', err.message);
        return null;
    }
}

function saveToLocalStorage(settings) {
    try {
        localStorage.setItem(LOCALSTORAGE_KEY, JSON.stringify(settings));
    } catch (err) {
        console.warn('[BetterImgGen] Could not write to localStorage:', err.message);
    }
}

function persistSettings() {
    saveSettingsDebounced();
    saveToLocalStorage(getStoredSettings());
    // One place to catch every config switch, rename and delete. Guarded: the
    // rail is a convenience, and a fault in it must never cost a save.
    try {
        renderHud();
    } catch (err) {
        console.error('[BetterImgGen] Quick bar refresh failed:', err);
    }
}

/**
 * Replace the stored settings with a normalised v2 copy of `input` (nothing,
 * v1 or v2). Before converting v1 data, keep a one-time copy of it in
 * localStorage, since migration is one-way.
 */
function installSettings(input) {
    const { settings, migrated, splitLoras, clearedCharacters } = normalizeSettings(input);
    // The v3 → v4 wipe. Characters are keyed to cards from v4 and a v3 record
    // could not say which, so the store starts again. Announced because the
    // alternative is a user opening the panel to an empty list and concluding
    // their settings were lost.
    if (clearedCharacters) {
        const message = `${clearedCharacters} stored character${clearedCharacters === 1 ? '' : 's'} `
            + `cleared. Characters are now kept against the cards they appear on, which the old records had `
            + `no room for. Add them again under 👤 Characters — with a chat open they link themselves.`;
        console.log(`[BetterImgGen] ${message}`);
        // toastr is not loaded when this runs at module scope on a cold start.
        setTimeout(() => globalThis.toastr?.info(message, 'Character tags reset', { timeOut: 15000 }), 0);
    }
    // Q25: moving a keyword row out of a config, and merging two configs' rows
    // into one, changes what the user set up. Said out loud, once, rather than
    // left for them to find.
    if (splitLoras?.movedTriggers) {
        const { movedTriggers, mergedFiles } = splitLoras;
        const message = `${movedTriggers} triggered LoRA${movedTriggers === 1 ? '' : 's'} moved out of your `
            + `configs into the universal Trigger LoRAs list`
            + (mergedFiles ? `, merging ${mergedFiles} duplicate row${mergedFiles === 1 ? '' : 's'} of the same file` : '')
            + '. Check their base models under ⚡ Trigger LoRAs.';
        console.log(`[BetterImgGen] ${message}`);
        // toastr is not loaded when this runs at module scope on a cold start.
        setTimeout(() => globalThis.toastr?.info(message, 'LoRA settings updated', { timeOut: 12000 }), 0);
    }
    if (migrated) {
        try {
            if (localStorage.getItem(LOCALSTORAGE_V1_BACKUP_KEY) === null) {
                localStorage.setItem(LOCALSTORAGE_V1_BACKUP_KEY, JSON.stringify(input));
            }
        } catch (err) {
            console.warn('[BetterImgGen] Could not back up v1 settings:', err.message);
        }
        console.log('[BetterImgGen] Migrated settings to named configurations (v2). Created config "Default".');
    }
    extension_settings[SETTINGS_KEY] = settings;
    return settings;
}

async function loadSettings() {
    // The localStorage safety net wins over ST's copy, as before. Migration
    // runs inside normalizeSettings, before any defaults are merged (Q12).
    const localData = loadFromLocalStorage();
    installSettings(localData || extension_settings[SETTINGS_KEY]);
    persistSettings();
}

/** The raw stored object: universal keys at the top level, per-config keys in `configs`. */
function getStoredSettings() {
    // Normalise on first touch too, in case anything reads settings before
    // loadSettings has run (ST may already hold v1 data at that point).
    const stored = extension_settings[SETTINGS_KEY];
    if (!stored || !Array.isArray(stored.configs)) return installSettings(stored);
    return stored;
}

/**
 * Settings as existing callers expect them: per-config keys (model, steps,
 * workflowJson, loraRules, …) read and write the active config; everything
 * else is the universal top level.
 */
function getSettings() {
    return createSettingsView(getStoredSettings());
}

function saveSettings() {
    persistSettings();
}

// ── Card links ────────────────────────────────────────────
//
// Which config generates for the chat you are in. Resolved when the generate
// dialog opens; `activeConfigId` is never written to, so a config you picked
// by hand stays picked. Cards only — a group chat falls through to the active
// config, as it did before links existed.

function getConfigLinks() {
    return normalizeConfigLinks(getStoredSettings().configLinks);
}

function writeConfigLinks(links) {
    getStoredSettings().configLinks = links;
    persistSettings();
}

/** The one card this chat is about, or null in a group chat or with no card. */
function getLinkedCard(context = getContext()) {
    if (!context || context.groupId) return null;
    const characters = Array.isArray(context.characters) ? context.characters : [];
    const card = characters[context.characterId];
    return card?.avatar ? card : null;
}

/** A config by id, or null. */
function configById(id) {
    if (!id) return null;
    return (getStoredSettings().configs || []).find(c => c.id === id) || null;
}

/** Settings as a view over one config, or over the active one when id is null. */
function settingsFor(configId) {
    return createSettingsView(getStoredSettings(), configId || null);
}

/**
 * Which config should run for the chat that is open, and why.
 *
 * `linkedCard` is set only when a link decided it, so the UI can say what it
 * followed rather than leaving the user to guess.
 *
 * @returns {{config: object, linkedCard: object|null}}
 */
function resolveConfigForChat() {
    const card = getLinkedCard();
    const linkedId = card ? resolveLinkedConfigId(getConfigLinks(), card.avatar) : null;
    const linked = configById(linkedId);
    if (linked) return { config: linked, linkedCard: card };
    return { config: savedActiveConfig(), linkedCard: null };
}

// ── Extension Registration ────────────────────────────────

function registerExtension() {
    // Add a button to SillyTavern's wand menu (#extensionsMenu)
    addToWandMenu();
}

/**
 * Insert our entry into the wand menu if it is not already there.
 *
 * Never reuse or rebind an entry we did not create: every item in
 * #extensionsMenu carries the .list-group-item class, so a bare
 * '#extensionsMenu .list-group-item' lookup matches whichever extension
 * rendered first (Data Bank, Attach a File, ...) rather than anything of ours.
 *
 * @param {HTMLElement} wandMenu - The live #extensionsMenu element
 * @returns {boolean} true if an entry was inserted by this call
 */
function insertWandEntry(wandMenu) {
    if (!wandMenu || document.getElementById(WAND_ENTRY_ID)) return false;

    const html = `
        <div id="${WAND_ENTRY_ID}" class="list-group-item flex-container flexGap5 interactable" title="Better Image Generation">
            <div class="fa-fw fa-solid fa-wand-magic-sparkles extensionsMenuExtensionButton"></div>
            <span>Better Image Generation</span>
        </div>
    `;
    wandMenu.insertAdjacentHTML('beforeend', html);

    const el = document.getElementById(WAND_ENTRY_ID);
    if (!el) {
        console.warn('[BetterImgGen] Wand entry did not survive insertion');
        return false;
    }

    el.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        showWandMenuDialog();
    });

    console.log('[BetterImgGen] Added wand entry: Better Image Generation');
    return true;
}

/**
 * Re-add the entry whenever SillyTavern rebuilds the wand menu underneath us.
 * ST strips injected nodes on some re-renders, which previously left the
 * extension with no visible entry until a full page reload.
 */
function watchWandMenu(wandMenu) {
    if (wandMenuObserver) wandMenuObserver.disconnect();

    wandMenuObserver = new MutationObserver(() => {
        // Guarded by the id check in insertWandEntry, so re-inserting here does
        // not re-trigger this observer into a loop.
        insertWandEntry(document.getElementById('extensionsMenu'));
    });
    wandMenuObserver.observe(wandMenu, { childList: true });
    wandMenuObserver._target = wandMenu;

    // The menu node itself can be replaced, which would orphan the observer
    // above. Re-check (and re-attach) each time the user opens the menu.
    if (!wandMenuButtonHooked) {
        document.addEventListener('click', (e) => {
            if (!e.target.closest?.('#extensionsMenuButton')) return;
            const live = document.getElementById('extensionsMenu');
            if (!live) return;
            if (live !== wandMenuObserver?._target) watchWandMenu(live);
            insertWandEntry(live);
        }, true);
        wandMenuButtonHooked = true;
    }
}

function addToWandMenu(retries = 40) {
    const wandMenu = document.getElementById('extensionsMenu');
    if (!wandMenu) {
        if (retries > 0) {
            setTimeout(() => addToWandMenu(retries - 1), 250);
        } else {
            console.warn('[BetterImgGen] Could not find #extensionsMenu after retries');
        }
        return;
    }

    insertWandEntry(wandMenu);
    watchWandMenu(wandMenu);

    // Log available SillyTavern context info
    try {
        const ctx = getContext();
        console.log('[BetterImgGen] ST context available:', !!ctx);
        console.log('[BetterImgGen] ST context.characterId:', ctx?.characterId);
        console.log('[BetterImgGen] ST context.characters length:', ctx?.characters?.length ?? 0);
        console.log('[BetterImgGen] ST context.chat length:', ctx?.chat?.length ?? 0);
    } catch (e) {
        console.log('[BetterImgGen] Could not access ST context at init (expected before full load):', e.message);
    }
}

/**
 * Show a dialog with the three main actions (Configure, Characters, Generate Portraits).
 * This avoids fighting ST's wand menu rendering which strips injected .extension_container divs.
 */
function showWandMenuDialog() {
    const dialogHtml = `
        <div id="better-img-gen-wand-dialog" title="Better Image Generation" style="display:none;">
            <div style="padding:12px;display:flex;flex-direction:column;gap:8px;">
                <button class="menu-button" id="bimg-wand-configure" style="padding:10px;font-size:14px;text-align:left;">
                    ⚙ Configure
                </button>
                <button class="menu-button" id="bimg-wand-char-tags" style="padding:10px;font-size:14px;text-align:left;">
                    👤 Characters
                </button>
                <button class="menu-button" id="bimg-wand-portraits" style="padding:10px;font-size:14px;text-align:left;">
                    🎨 Generate Image
                </button>
                <button class="menu-button" id="bimg-wand-hud" style="padding:10px;font-size:14px;text-align:left;">
                    ${hudState().visible ? '◈ Hide quick bar' : '◈ Show quick bar'}
                </button>
            </div>
        </div>
    `;

    $('body').append(dialogHtml);
    const dlg = $('#better-img-gen-wand-dialog').dialog({
        dialogClass: 'better-img-gen-dialog',
        width: 320,
        modal: true,
        close: function () {
            $(this).dialog('destroy').remove();
        },
    });

    document.getElementById('bimg-wand-configure').addEventListener('click', () => {
        dlg.dialog('close');
        openSettingsModal();
    });
    document.getElementById('bimg-wand-char-tags').addEventListener('click', () => {
        dlg.dialog('close');
        openTagGenerationDialog();
    });
    document.getElementById('bimg-wand-portraits').addEventListener('click', () => {
        dlg.dialog('close');
        showGenerateImageDialog();
    });
    // Hiding the rail has to be undoable from somewhere that is always there,
    // which is this menu — otherwise hiding it once would hide it for good.
    document.getElementById('bimg-wand-hud').addEventListener('click', () => {
        dlg.dialog('close');
        writeHudState({ visible: !hudState().visible });
        mountHud();
    });
}

// ── Quick bar (edge rail) ─────────────────────────────────
//
// Why this exists: everything the user does often sat three clicks deep —
// wand → "Better Image Generation" → Configure — including switching config
// and firing a generation. The rail parks those on the edge of the window:
// one click to slide it out, one to generate. The settings modal is still
// where editing happens; this is only the shortcut to it.
//
// It lives on document.body, not inside any host container, because ST
// rebuilds its panels and would take the rail with them (the wand entry needs
// a MutationObserver for exactly that reason). Pure state — where it is
// parked, what the progress row says, which input a mode needs — is in
// hud-state.js.

const HUD_ID = 'better-img-gen-hud';

/** Which generation stage is running, or null. Drives the progress row. */
let hudStage = null;
/** Set while the user is dragging, so a background save cannot re-render under them. */
let hudDragging = false;

function hudState() {
    const stored = getStoredSettings();
    stored.hud = normalizeHud(stored.hud);
    return stored.hud;
}

function writeHudState(patch) {
    const stored = getStoredSettings();
    stored.hud = normalizeHud({ ...normalizeHud(stored.hud), ...patch });
    persistSettings();
    return stored.hud;
}

/**
 * What the status dot can honestly say.
 *
 * Only two things are known without spending a request: whether a URL is set,
 * and whether ComfyUI answered within the cache window. "Connected" is never
 * claimed on the strength of a URL alone.
 */
function hudConnection() {
    const s = getSettings();
    if (!s.comfyuiUrl) return { cls: 'bad', title: 'No ComfyUI URL set — open Settings → Server' };
    if (isCacheValid(s)) return { cls: 'good', title: `ComfyUI answered recently: ${s.comfyuiUrl}` };
    return { cls: 'unknown', title: `Not checked recently: ${s.comfyuiUrl}` };
}

/**
 * A path safe to drop inside url('...') inside a style="" attribute.
 *
 * encodeURI leaves quotes alone, and a generated filename can carry one —
 * which would end the attribute and let the rest of the path become markup.
 */
function cssUrl(url) {
    return encodeURI(String(url || '')).replace(/'/g, '%27').replace(/"/g, '%22');
}

/** Keep what the user has typed across a re-render. */
function readHudInputs(el) {
    return {
        mode: el.querySelector(`#${HUD_ID}-mode`)?.value || '',
        character: el.querySelector(`#${HUD_ID}-char`)?.value || '',
        freeText: el.querySelector(`#${HUD_ID}-text`)?.value || '',
    };
}

function mountHud() {
    if (!hudState().visible) {
        document.getElementById(HUD_ID)?.remove();
        return;
    }
    if (document.getElementById(HUD_ID)) {
        renderHud();
        return;
    }
    const el = document.createElement('div');
    el.id = HUD_ID;
    el.className = 'better-img-gen-hud';
    document.body.appendChild(el);
    renderHud();
    window.addEventListener('resize', positionHud);
}

/**
 * Put the rail where it was left, on screen.
 *
 * Called after every render and on resize: the stored offset outlives the
 * window it was set in, and a rail parked off the bottom of a shorter window
 * could not be dragged back.
 */
function positionHud() {
    const el = document.getElementById(HUD_ID);
    if (!el) return;
    const state = hudState();
    el.style.top = `${clampHudTop(state.top, el.offsetHeight, window.innerHeight)}px`;
}

function renderHud() {
    const el = document.getElementById(HUD_ID);
    if (!el || hudDragging) return;

    const state = hudState();
    // Importing settings can switch the rail off while it is on screen, and
    // this is the one path every save goes through.
    if (!state.visible) {
        el.remove();
        return;
    }
    const { config, linkedCard } = resolveConfigForChat();
    const active = savedActiveConfig();
    const stored = getStoredSettings();
    const modes = config?.modes || [];
    const kept = readHudInputs(el);
    const conn = hudConnection();

    // The select sets the *active* config. A card link overrides it for this
    // chat only and never writes activeConfigId, so the two can disagree —
    // the line under the select is what says which one will actually run.
    const configOptions = (stored.configs || []).map(c =>
        `<option value="${escapeHtml(c.id)}"${c.id === active?.id ? ' selected' : ''}>${escapeHtml(c.name)}</option>`,
    ).join('');

    const selectedMode = modes.some(m => m.id === kept.mode) ? kept.mode : (modes[0]?.id || '');
    const modeOptions = modes.map(m =>
        `<option value="${escapeHtml(m.id)}"${m.id === selectedMode ? ' selected' : ''}>${escapeHtml(m.name)}</option>`,
    ).join('');

    const recent = recentImages(getContext()?.chat, BETTERIMGGEN_MESSAGE_FLAG, 3);
    const recentHtml = recent.length
        ? recent.map(r => `<div class="better-img-gen-hud-recent-item" data-hud-message="${r.messageId}"
                                title="${escapeHtml(r.title || 'Open in the workbench')}"
                                style="background-image:url('${cssUrl(r.url)}')"></div>`).join('')
        : '<div class="better-img-gen-hud-empty">nothing generated here yet</div>';

    el.dataset.side = state.side;
    el.classList.toggle('open', state.open);

    el.innerHTML = `
        <div class="better-img-gen-hud-tab" id="${HUD_ID}-tab" title="Better Image Generation">
            <span class="better-img-gen-hud-logo">◈</span>
            <span class="better-img-gen-hud-vtext">IMAGE GEN</span>
            <span class="better-img-gen-hud-grip" id="${HUD_ID}-grip" title="Drag to move">⠿</span>
        </div>
        <div class="better-img-gen-hud-body">
            <div class="better-img-gen-hud-head">
                <span class="better-img-gen-hud-dot ${conn.cls}" title="${escapeHtml(conn.title)}">●</span>
                <span class="better-img-gen-hud-name" title="${escapeHtml(config?.dialect || '')}">${escapeHtml(config?.name || '—')}</span>
                <button class="better-img-gen-btn better-img-gen-btn-small" id="${HUD_ID}-close" title="Collapse">✕</button>
            </div>

            <div class="better-img-gen-field">
                <label>Active config</label>
                <select class="better-img-gen-select" id="${HUD_ID}-cfg">${configOptions}</select>
            </div>
            ${linkedCard ? `<div class="better-img-gen-hud-linked">
                ● “${escapeHtml(linkedCard.name || linkedCard.avatar)}” is linked to
                <b>${escapeHtml(config?.name || '')}</b> — that runs here, whatever is active.
            </div>` : ''}

            <div class="better-img-gen-field">
                <label>Mode</label>
                <select class="better-img-gen-select" id="${HUD_ID}-mode">${modeOptions}</select>
            </div>
            <div class="better-img-gen-field" data-hud-needs="character" hidden>
                <label>Character name</label>
                <input type="text" class="better-img-gen-input" id="${HUD_ID}-char"
                       value="${escapeHtml(kept.character)}" placeholder="Who?">
            </div>
            <div class="better-img-gen-field" data-hud-needs="freeText" hidden>
                <label>Prompt</label>
                <textarea class="better-img-gen-textarea" id="${HUD_ID}-text" rows="2"
                          placeholder="What should it draw?">${escapeHtml(kept.freeText)}</textarea>
            </div>

            <button class="better-img-gen-btn better-img-gen-btn-primary better-img-gen-hud-gen"
                    id="${HUD_ID}-gen">▶ Generate</button>

            <div class="better-img-gen-hud-prog" id="${HUD_ID}-prog" hidden>
                <div class="better-img-gen-hud-prog-label">
                    <span id="${HUD_ID}-prog-text"></span><span id="${HUD_ID}-prog-pct"></span>
                </div>
                <div class="better-img-gen-hud-prog-bar"><i id="${HUD_ID}-prog-fill"></i></div>
            </div>

            <div class="better-img-gen-hud-section">Recent</div>
            <div class="better-img-gen-hud-recent">${recentHtml}</div>

            <div class="better-img-gen-hud-actions">
                <button class="better-img-gen-btn" id="${HUD_ID}-settings">⚙ Settings</button>
                <button class="better-img-gen-btn" id="${HUD_ID}-tags">🤖 Tags</button>
            </div>
        </div>
    `;

    wireHud(el, modes);
    syncHudMode(el, modes);
    renderHudProgress();
    positionHud();
}

function wireHud(el, modes) {
    const tab = el.querySelector(`#${HUD_ID}-tab`);
    tab.addEventListener('click', (e) => {
        // The grip moves the rail; only the rest of the tab opens it.
        if (e.target.closest(`#${HUD_ID}-grip`)) return;
        writeHudState({ open: !hudState().open });
    });
    el.querySelector(`#${HUD_ID}-close`).addEventListener('click', () => writeHudState({ open: false }));

    el.querySelector(`#${HUD_ID}-cfg`).addEventListener('change', (e) => {
        const stored = getStoredSettings();
        if (!stored.configs.some(c => c.id === e.target.value)) return;
        stored.activeConfigId = e.target.value;
        persistSettings();
        toastr.info(`Active config: ${savedActiveConfig()?.name || ''}`);
    });

    el.querySelector(`#${HUD_ID}-mode`).addEventListener('change', () => syncHudMode(el, modes));
    el.querySelector(`#${HUD_ID}-gen`).addEventListener('click', hudGenerate);
    el.querySelector(`#${HUD_ID}-settings`).addEventListener('click', openSettingsModal);
    el.querySelector(`#${HUD_ID}-tags`).addEventListener('click', () => openTagGenerationDialog());

    el.querySelector('.better-img-gen-hud-recent').addEventListener('click', (e) => {
        const item = e.target.closest('[data-hud-message]');
        if (!item) return;
        const id = Number(item.dataset.hudMessage);
        if (Number.isInteger(id)) openImageWorkbench(id);
    });

    el.querySelector(`#${HUD_ID}-grip`).addEventListener('mousedown', startHudDrag);
}

/** Show the one extra input the selected mode needs, and nothing else. */
function syncHudMode(el, modes) {
    const id = el.querySelector(`#${HUD_ID}-mode`)?.value;
    const kind = modeInputKind(modes.find(m => m.id === id));
    el.querySelectorAll('[data-hud-needs]').forEach((field) => {
        field.hidden = field.dataset.hudNeeds !== kind;
    });
}

async function hudGenerate() {
    const el = document.getElementById(HUD_ID);
    if (!el) return;

    // Resolved now, not when the rail was drawn: it is always open, so the
    // chat may have changed under it since.
    const { config } = resolveConfigForChat();
    const mode = (config?.modes || []).find(m => m.id === el.querySelector(`#${HUD_ID}-mode`)?.value);
    if (!mode) {
        toastr.warning('That mode no longer exists — pick another.');
        renderHud();
        return;
    }

    const inputs = {
        characterName: mode.needsCharacter ? (el.querySelector(`#${HUD_ID}-char`)?.value || '') : '',
        freeText: mode.needsFreeText ? (el.querySelector(`#${HUD_ID}-text`)?.value || '') : '',
    };
    const missing = missingModeInput(mode, inputs);
    if (missing) {
        toastr.warning(missing);
        return;
    }

    await generateImage(mode.id, inputs, config?.id || null);
    renderHud();
}

/**
 * Report where a generation has got to.
 *
 * Called from generateImage at its real boundaries. ComfyUI is polled through
 * /history rather than its progress socket, so there is no step count to show
 * — the bar moves on stage changes only, and never claims a percentage it
 * cannot stand behind.
 *
 * @param {string|null} stage A GEN_STAGES id, or null when nothing is running
 */
function setGenStage(stage) {
    hudStage = stage;
    renderHudProgress();
}

function renderHudProgress() {
    const el = document.getElementById(HUD_ID);
    if (!el) return;
    const wrap = el.querySelector(`#${HUD_ID}-prog`);
    const button = el.querySelector(`#${HUD_ID}-gen`);
    if (!wrap || !button) return;

    const view = stageView(hudStage);
    button.disabled = isGenerationRunning;
    button.textContent = isGenerationRunning ? '… working' : '▶ Generate';
    wrap.hidden = !view;
    if (!view) return;

    el.querySelector(`#${HUD_ID}-prog-text`).textContent = view.label;
    el.querySelector(`#${HUD_ID}-prog-pct`).textContent = `${view.percent}%`;
    el.querySelector(`#${HUD_ID}-prog-fill`).style.width = `${view.percent}%`;
}

/** Drag the rail up and down its edge, and across to the other one. */
function startHudDrag(event) {
    const el = document.getElementById(HUD_ID);
    if (!el) return;
    event.preventDefault();

    hudDragging = true;
    el.classList.add('dragging');
    const offsetY = event.clientY - el.getBoundingClientRect().top;

    const onMove = (e) => {
        el.style.top = `${clampHudTop(e.clientY - offsetY, el.offsetHeight, window.innerHeight)}px`;
        el.dataset.side = hudSideFromDrop(e.clientX, window.innerWidth);
    };
    const onUp = (e) => {
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
        el.classList.remove('dragging');
        hudDragging = false;
        writeHudState({
            top: clampHudTop(e.clientY - offsetY, el.offsetHeight, window.innerHeight),
            side: hudSideFromDrop(e.clientX, window.innerWidth),
        });
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
}

// ── Event Listeners ───────────────────────────────────────

function registerEventListeners() {
    // Listen for character list changes to refresh tags display
    $(document).on('characterSelected', () => {
        // Refresh character tags display if modal is open
        refreshCharacterTags();
    });

    // Right-swiping past the last image of one of our messages generates
    // another one. Older hosts have no IMAGE_SWIPED event; the rest of the
    // extension still works without it, so warn rather than fail the init step.
    const context = getContext();
    const swipeEvent = context?.eventTypes?.IMAGE_SWIPED;
    if (context?.eventSource && swipeEvent) {
        context.eventSource.on(swipeEvent, onImageSwiped);
    } else {
        console.warn('[BetterImgGen] IMAGE_SWIPED unavailable — swiping an image will not regenerate it.');
    }

    // A different chat can mean a different linked config and a different set
    // of recent images, so the rail is redrawn with it. The Characters panel
    // follows too: which characters belong to the chat is the whole of how it
    // is sorted, so a panel left open across a switch would be sorted by a
    // card that is no longer in play. Older hosts without the event keep both
    // merely one chat stale.
    const chatEvent = context?.eventTypes?.CHAT_CHANGED;
    if (context?.eventSource && chatEvent) {
        context.eventSource.on(chatEvent, () => {
            try {
                renderHud();
            } catch (err) {
                console.error('[BetterImgGen] Quick bar refresh failed:', err);
            }
            try {
                refreshCharactersPanel();
            } catch (err) {
                console.error('[BetterImgGen] Characters panel refresh failed:', err);
            }
        });
    } else {
        console.warn('[BetterImgGen] CHAT_CHANGED unavailable — the quick bar and the Characters panel '
            + 'will not follow chat switches.');
    }

    // The Edit button on our images. Delegated, because the host rebuilds
    // message DOM whenever the chat re-renders.
    $(document).on('click', `.${EDIT_BUTTON_CLASS}`, function (event) {
        event.preventDefault();
        event.stopPropagation();
        const mes = this.closest('.mes');
        const id = Number(mes?.getAttribute('mesid'));
        if (Number.isInteger(id)) openImageWorkbench(id);
    });
    watchChatForImages();
}

function refreshCharacterTags() {
    // Will fetch current characters and their tags when modal opens
}

// ── Server Proxy Helper ───────────────────────────────────

// Mount point for the extension's server-side router.
// SillyTavern mounts server extensions at /api/plugins/<name>/
const PROXY_BASE = '/api/plugins/st-betterimgen';

// Standalone proxy port (discovered from server)
let standaloneProxyPort = null;
let standaloneProxyDiscovered = false;

/**
 * Discover the standalone proxy port from ST's plugin endpoint.
 * This avoids CSRF issues caused by Cloudflare Zero Trust stripping cookies.
 */
async function discoverProxyPort() {
    if (standaloneProxyDiscovered) return;
    try {
        const response = await fetch(PROXY_BASE + '/proxy-port', { method: 'GET' });
        if (response.ok) {
            const data = await response.json();
            if (data.ok && data.port) {
                standaloneProxyPort = data.port;
                standaloneProxyDiscovered = true;
                console.log('[BetterImgGen] Discovered standalone proxy on port', standaloneProxyPort);
            }
        }
    } catch (err) {
        console.warn('[BetterImgGen] Could not discover standalone proxy port:', err.message);
    }
}

/**
 * Send a request to the ComfyUI proxy endpoint on the SillyTavern server.
 * Uses GET-based proxy only (no CSRF). POST fallback is removed because
 * Cloudflare Zero Trust strips the _csrf cookie, making POST requests
 * impossible. GET bypasses CSRF entirely.
 *
 * @param {string} comfyUrl - The base ComfyUI URL (e.g. http://127.0.0.1:8188)
 * @param {string} endpoint - The ComfyUI endpoint path (e.g. /object_info)
 * @param {object} [options]
 * @param {string} [options.method] - HTTP method (default GET)
 * @param {object} [options.query] - URL query params
 * @param {any} [options.body] - JSON body for POST/PUT
 * @param {boolean} [options.binary] - If true, returns base64 data instead of parsed JSON
 * @returns {Promise<any>} The response data from ComfyUI
 */
async function proxyFetch(comfyUrl, endpoint, { method = 'GET', query, body, binary } = {}) {
    const payload = {
        comfyuiUrl: comfyUrl,
        endpoint: endpoint,
        method: method,
    };

    if (query) payload.query = query;
    if (body !== undefined) payload.body = body;
    if (binary) payload.binary = true;

    // ── GET-based proxy (no CSRF needed) ──────────────────
    const payloadJson = JSON.stringify(payload);
    const proxyEndpoint = `${PROXY_BASE}/proxy?payload=${encodeURIComponent(payloadJson)}`;
    const response = await fetch(proxyEndpoint, {
        method: 'GET',
    });

    const result = await response.json();

    if (!result.ok) {
        throw new Error(result.error || `ComfyUI returned HTTP ${result.status}`);
    }

    return result.data;
}

// ── ComfyUI Connection (Epic 3) ──────────────────────────

async function fetchObjectInfo(comfyUrl) {
    try {
        const data = await proxyFetch(comfyUrl, '/object_info', { method: 'GET' });
        return data;
    } catch (err) {
        throw new Error(`Connection failed: ${err.message}`);
    }
}

/**
 * Parse a ComfyUI object_info field value into an array of option strings.
 *
 * ComfyUI returns combo parameter data in several formats:
 *
 * Format A (unprocessed): comma-separated string + metadata object
 *   ["euler, heun, dpmpp_2m, ...", {"default": "euler"}]
 *   -> Split the first element by comma, return individual values.
 *
 * Format B (checkpoints/VAEs/LoRAs with subfolders):
 *   [["name1.safetensors", ["checkpoints"]], ["name2.safetensors", ["checkpoints"]]]
 *   -> Return first element of each sub-array.
 *
 * Format C (already preprocessed by ComfyUI frontend):
 *   ["euler", "heun", "dpmpp_2m", ...]
 *   -> Return as-is, filtering out non-string items.
 */
function parseComfyField(field) {
    // ComfyUI returns combo parameters in this format:
    //   [["option1", "option2", ...], {"tooltip": "..."}]
    // field[0] is the array of option strings, field[1] is a metadata object.
    // Find the first element that is a non-empty array and return its string contents.
    if (!Array.isArray(field)) return [];
    for (const item of field) {
        if (Array.isArray(item) && item.length > 0) {
            return item.filter(v => typeof v === 'string');
        }
    }
    return [];
}

function extractModels(objectInfo) {
    if (!objectInfo) return [];
    const loader = objectInfo['CheckpointLoaderSimple'] || objectInfo['CheckpointLoader'];
    if (loader && loader.input && loader.input.required) {
        const ckptField = loader.input.required.ckpt_name || loader.input.required.ckpt_path;
        return parseComfyField(ckptField);
    }
    return [];
}

function extractVAEs(objectInfo) {
    if (!objectInfo) return [];
    const loader = objectInfo['VAELoader'] || objectInfo['VAEDecode'];
    if (loader && loader.input && loader.input.required) {
        const vaeField = loader.input.required.vae_name;
        return parseComfyField(vaeField);
    }
    return [];
}

function extractSamplers(objectInfo) {
    if (!objectInfo) return [];
    const sampler = objectInfo['KSampler'];
    if (sampler && sampler.input && sampler.input.required) {
        const nameField = sampler.input.required.sampler_name;
        return parseComfyField(nameField);
    }
    return [];
}

function extractSchedulers(objectInfo) {
    if (!objectInfo) return [];
    const sampler = objectInfo['KSampler'];
    if (sampler && sampler.input && sampler.input.required) {
        const schedField = sampler.input.required.scheduler;
        return parseComfyField(schedField);
    }
    return [];
}

function extractLoRAs(objectInfo) {
    if (!objectInfo) return [];
    const loader = objectInfo['LoraLoader'];
    if (loader && loader.input && loader.input.required) {
        const loraField = loader.input.required.lora_name;
        return parseComfyField(loraField);
    }
    return [];
}

/**
 * A LoRA's training metadata, for the trigger-word picker.
 *
 * ComfyUI serves the safetensors header at /view_metadata/loras. LoRAs trained
 * with kohya carry `ss_tag_frequency`: how often each caption tag appeared in
 * the training set. A real trigger word is usually a made-up token on nearly
 * every image, which is why the counts are shown rather than a guess being
 * made for the user.
 */
async function fetchLoraMetadata(comfyUrl, filename) {
    const raw = await proxyFetch(comfyUrl, '/view_metadata/loras', { query: { filename } });
    if (!raw || typeof raw !== 'object') return null;

    const totals = new Map();
    try {
        const freq = JSON.parse(raw.ss_tag_frequency || '{}');
        for (const tags of Object.values(freq)) {
            for (const [tag, count] of Object.entries(tags || {})) {
                const key = String(tag).trim();
                if (key) totals.set(key, (totals.get(key) || 0) + Number(count || 0));
            }
        }
    } catch {
        // No usable tag data: the picker says so rather than showing nothing.
    }

    const arch = `${raw['modelspec.architecture'] || ''} ${raw.ss_base_model_version || ''}`;
    return {
        title: raw['modelspec.title'] || raw.ss_output_name || loraDisplayName(filename),
        arch: /xl/i.test(arch) ? 'SDXL' : (/flux/i.test(arch) ? 'Flux' : (arch.trim() ? 'SD' : '')),
        dim: raw.ss_network_dim || null,
        alpha: raw.ss_network_alpha || null,
        images: raw.ss_num_train_images || null,
        date: String(raw['modelspec.date'] || '').slice(0, 10),
        tags: [...totals.entries()].sort((a, b) => b[1] - a[1]),
    };
}

// ── LoRA nicknames and thumbnails ────────────────────────
//
// Filenames are a poor way to tell LoRAs apart and their metadata is no
// better: across a sample of real files `modelspec.title` and `ss_output_name`
// are usually the trainer's output folder, so they read as "lora" or "sdxl"
// rather than as anything a person would say. So the name is the user's to
// give, stored against the filename in `loraLabels`, and the picture comes
// from ComfyUI.
//
// ComfyUI serves a preview for any model file from two core routes:
//
//   GET /experiment/models/loras
//       → [{ name: "style/mjV6.safetensors", pathIndex: 0 }, …]
//   GET /experiment/models/preview/loras/<pathIndex>/<name>
//       → image/webp, or 404 when the file has no preview
//
// It builds that image from a companion file sitting beside the LoRA with the
// same stem (`mjV6.png`, `mjV6.preview.png`, any image type), or from cover
// images embedded in the safetensors. Both routes are plain ComfyUI — no
// custom node, no CivitAI, nothing to install.

/** What the user calls this LoRA file, falling back to the stemmed filename. */
function loraName(model) {
    return loraLabel(model, getStoredSettings().loraLabels);
}

/**
 * Store or clear one nickname.
 *
 * Nicknames are universal, like trigger LoRAs, so they are written straight
 * through rather than held in the modal's draft: the name belongs to the file,
 * and cancelling out of a config should not take it back.
 */
function saveLoraLabel(model, nick) {
    const s = getStoredSettings();
    s.loraLabels = withLoraLabel(s.loraLabels, model, nick);
    persistSettings();
}

/**
 * Preview state for this session only.
 *
 * `loraFolderIndex` maps a filename to the index of the models folder it was
 * found in, which the preview route needs for setups with several LoRA
 * folders. `null` means not looked up yet; an empty map means the server
 * answered but knows nothing, and 0 is then the sane guess.
 *
 * None of this is persisted: it is the server's answer, not the user's
 * settings, and a stale folder index would point thumbnails at the wrong file.
 */
let loraFolderIndex = null;
/** 'raw' (bytes from the proxy), 'data' (base64 fallback), 'off' (no previews). */
let loraPreviewMode = null;
/** The in-flight probe, so concurrent panels ask the server once between them. */
let loraPreviewProbe = null;
/** Base64 previews already fetched, in 'data' mode only. filename → data URI or ''. */
const loraPreviewCache = new Map();

/** Normalised for lookups and URLs: ComfyUI reports Windows paths with "\". */
function loraPathKey(model) {
    return String(model || '').replace(/\\/g, '/');
}

/**
 * Does the server plugin hand back raw bytes?
 *
 * Asked once, from the plugin's own status endpoint, because the alternative —
 * loading an image and seeing whether it decodes — cannot tell an old plugin
 * returning JSON from a LoRA that simply has no preview.
 */
async function proxySupportsRaw() {
    try {
        const response = await fetch(`${PROXY_BASE}/status`, { method: 'GET' });
        const status = await response.json();
        return status?.raw === true;
    } catch {
        return false;
    }
}

/**
 * Work out, once per session, whether thumbnails are available at all and how
 * to fetch them. A ComfyUI too old for /experiment/models has no preview route
 * either, so the one call settles both questions.
 */
function ensureLoraPreviews() {
    if (loraPreviewMode !== null) return Promise.resolve(loraPreviewMode);
    loraPreviewProbe = loraPreviewProbe || probeLoraPreviews();
    return loraPreviewProbe;
}

async function probeLoraPreviews() {
    // The answer is only written to loraPreviewMode once it is known: a panel
    // that hydrates while this is in flight waits on the same promise rather
    // than reading a half-finished 'off'.
    const comfyUrl = getStoredSettings().comfyuiUrl;
    if (!comfyUrl) return (loraPreviewMode = 'off');

    try {
        const list = await proxyFetch(comfyUrl, '/experiment/models/loras');
        if (!Array.isArray(list)) throw new Error('unexpected shape');
        loraFolderIndex = new Map();
        for (const entry of list) {
            if (entry && typeof entry.name === 'string') {
                loraFolderIndex.set(loraPathKey(entry.name), Number(entry.pathIndex) || 0);
            }
        }
    } catch (err) {
        console.log('[BetterImgGen] No LoRA previews: ComfyUI did not answer '
            + '/experiment/models/loras —', err.message);
        return (loraPreviewMode = 'off');
    }

    loraPreviewMode = await proxySupportsRaw() ? 'raw' : 'data';
    if (loraPreviewMode === 'data') {
        console.log('[BetterImgGen] LoRA thumbnails are using the base64 fallback. '
            + 'Update the server plugin to v1.2.0 for faster, browser-cached previews.');
    }
    return loraPreviewMode;
}

/** The ComfyUI path that serves this LoRA's preview image. */
function loraPreviewEndpoint(model) {
    const name = loraPathKey(model);
    const index = loraFolderIndex?.get(name) ?? 0;
    const encoded = name.split('/').map(encodeURIComponent).join('/');
    return `/experiment/models/preview/loras/${index}/${encoded}`;
}

/** A URL an <img> can load directly, in 'raw' mode. */
function loraPreviewUrl(model) {
    const payload = JSON.stringify({
        comfyuiUrl: getStoredSettings().comfyuiUrl,
        endpoint: loraPreviewEndpoint(model),
        method: 'GET',
        raw: true,
    });
    return `${PROXY_BASE}/proxy?payload=${encodeURIComponent(payload)}`;
}

/**
 * The same image as a data URI, for an older server plugin.
 *
 * The media type is not guessed: ComfyUI re-encodes every preview to WebP
 * before sending it, whatever the file on disk was.
 */
async function loraPreviewDataUri(model) {
    const key = loraPathKey(model);
    if (loraPreviewCache.has(key)) return loraPreviewCache.get(key);
    let uri = '';
    try {
        const base64 = await proxyFetch(getStoredSettings().comfyuiUrl, loraPreviewEndpoint(model), { binary: true });
        if (typeof base64 === 'string' && base64) uri = `data:image/webp;base64,${base64}`;
    } catch {
        // No preview for this one. Cached as empty so it is asked for once.
    }
    loraPreviewCache.set(key, uri);
    return uri;
}

/** The placeholder a thumbnail starts as, before anything is known about it. */
function loraThumbHtml(model, extraClass = '') {
    const cls = `better-img-gen-lora-thumb empty${extraClass ? ` ${extraClass}` : ''}`;
    return `<span class="${cls}" data-lora-thumb="${escapeHtml(model || '')}" aria-hidden="true"></span>`;
}

/**
 * Fill in every thumbnail placeholder under `root` that has not been done yet.
 *
 * Called after a panel is drawn rather than from the markup, so a card can be
 * rebuilt without worrying about images: a placeholder that never resolves
 * just stays a placeholder, which is the honest state for most libraries.
 */
async function hydrateLoraThumbs(root) {
    const scope = root || document;
    const slots = [...scope.querySelectorAll('[data-lora-thumb]')]
        .filter(el => !el.dataset.thumbState);
    if (slots.length === 0) return;
    for (const el of slots) el.dataset.thumbState = 'pending';

    const mode = await ensureLoraPreviews();
    const fallback = [];
    for (const el of slots) {
        const model = el.dataset.loraThumb;
        if (!model || mode === 'off' || !el.isConnected) {
            el.dataset.thumbState = 'none';
            continue;
        }
        const img = document.createElement('img');
        img.alt = '';
        img.loading = 'lazy';
        img.addEventListener('load', () => {
            el.classList.remove('empty');
            el.dataset.thumbState = 'shown';
        });
        img.addEventListener('error', () => {
            img.remove();
            el.dataset.thumbState = 'none';
        });
        el.appendChild(img);
        if (mode === 'raw') img.src = loraPreviewUrl(model);
        else fallback.push([el, img, model]);
    }

    // The base64 fallback cannot lean on the browser's own lazy loading, so a
    // picker listing eighty LoRAs is fetched a few at a time: all at once
    // would swamp the proxy, one after another would crawl.
    while (fallback.length > 0) {
        await Promise.all(fallback.splice(0, 6).map(async ([el, img, model]) => {
            const uri = await loraPreviewDataUri(model);
            if (uri) {
                img.src = uri;
            } else {
                img.remove();
                el.dataset.thumbState = 'none';
            }
        }));
    }
}

function isCacheValid(settings) {
    if (!settings.cacheTimestamp) return false;
    return (Date.now() - settings.cacheTimestamp) < CACHE_MAX_AGE_MS;
}

async function testConnection(comfyUrl) {
    try {
        const info = await fetchObjectInfo(comfyUrl);
        const s = getSettings();
        s.cachedModels = extractModels(info);
        s.cachedVAEs = extractVAEs(info);
        s.cachedSamplers = extractSamplers(info);
        s.cachedSchedulers = extractSchedulers(info);
        s.cachedLoRAs = extractLoRAs(info);
        s.cacheTimestamp = Date.now();
        // Possibly a different server, so what is known about previews is not.
        loraFolderIndex = null;
        loraPreviewMode = null;
        loraPreviewProbe = null;
        loraPreviewCache.clear();
        persistSettings();
        return { success: true, data: s };
    } catch (err) {
        return { success: false, error: err.message };
    }
}

/** The saved workflow of the active config. Never the modal's unsaved draft. */
function getWorkflowJson(s = getSettings()) {
    let val = s.workflowJson;
    if (typeof val !== 'string') {
        console.warn('[BetterImgGen] workflowJson is not a string (type=' + typeof val + '), resetting to empty string.');
        val = '';
        s.workflowJson = '';
    }
    return val.trim();
}

function validateWorkflowJson(jsonString) {
    try {
        const parsed = JSON.parse(jsonString);
        if (!parsed || typeof parsed !== 'object') {
            return { valid: false, error: 'Workflow must be a JSON object.' };
        }
        return { valid: true, data: parsed };
    } catch (err) {
        // Try to extract JSON object from the string — handles cases where
        // placeholder substitution leaves garbage before/after the JSON (e.g.,
        // %seed% placed before the opening brace in the workflow template).
        const firstBrace = jsonString.indexOf('{');
        if (firstBrace !== -1) {
            // Find the matching closing brace, skipping braces inside strings
            const matchEnd = findMatchingBrace(jsonString, firstBrace);
            if (matchEnd !== -1) {
                const extracted = jsonString.substring(firstBrace, matchEnd + 1);
                try {
                    const parsed = JSON.parse(extracted);
                    if (parsed && typeof parsed === 'object') {
                        console.warn('[BetterImgGen] Workflow JSON had extra characters before/after the JSON object; extracted valid JSON.');
                        return { valid: true, data: parsed };
                    }
                } catch (e) {
                    console.error('[BetterImgGen] Extraction attempt failed.');
                    console.error('[BetterImgGen] Extraction parse error:', e.message);
                    console.error('[BetterImgGen] firstBrace:', firstBrace, 'matchEnd:', matchEnd, 'extracted length:', extracted.length);

                    // Log the FULL extracted JSON for diagnosis
                    console.log('[BetterImgGen] === FULL EXTRACTED JSON ===');
                    console.log(extracted);
                    console.log('[BetterImgGen] === END FULL EXTRACTED JSON ===');

                    // Also log the area around the error location (line 34)
                    const lines = extracted.split('\n');
                    const errLineMatch = e.message.match(/line (\d+)/);
                    if (errLineMatch) {
                        const errLine = parseInt(errLineMatch[1]);
                        const start = Math.max(0, errLine - 5);
                        const end = Math.min(lines.length, errLine + 4);
                        console.error('[BetterImgGen] Lines ' + (start + 1) + '-' + end + ' (error at line ' + errLine + '):');
                        for (let i = start; i < end; i++) {
                            const marker = (i + 1) === errLine ? ' >>> ' : '     ';
                            console.error(marker + 'Line ' + (i + 1) + ': ' + lines[i]);
                        }
                    }
                }
            } else {
                console.error('[BetterImgGen] Could not find matching closing brace.');
                console.error('[BetterImgGen] firstBrace:', firstBrace);
            }
        }
        console.error('[BetterImgGen] validateWorkflowJson failed. First 200 chars of input:', jsonString.substring(0, 200));
        console.error('[BetterImgGen] Input length:', jsonString.length);
        return { valid: false, error: 'Invalid JSON: ' + err.message };
    }
}

/**
 * Find the matching closing brace for the opening brace at startPos.
 * Skips braces that appear inside JSON strings.
 * Returns the position of the matching '}', or -1 if not found.
 */
function findMatchingBrace(str, startPos) {
    let depth = 0;
    let inString = false;
    let escapeNext = false;

    for (let i = startPos; i < str.length; i++) {
        const ch = str[i];

        if (escapeNext) {
            escapeNext = false;
            continue;
        }

        if (ch === '\\' && inString) {
            escapeNext = true;
            continue;
        }

        if (ch === '"' && !escapeNext) {
            inString = !inString;
            continue;
        }

        if (!inString) {
            if (ch === '{') depth++;
            if (ch === '}') {
                depth--;
                if (depth === 0) return i;
            }
        }
    }

    return -1; // No matching brace found
}

// ── LoRA stack (Epic 5) ─────────────────────────────────
//
// The stack itself lives in lora-stack.js so it can be tested without
// SillyTavern. Only the settings lookups belong here.

/** The active config's own style LoRAs — on for every image it makes. */
function getStyleRules() {
    return getSettings().loraRules || [];
}

/** The universal trigger LoRAs, shared by every config. */
function getTriggerLoras() {
    return getStoredSettings().triggerLoras || [];
}

/**
 * The stack a config would use right now: its style rows, then the trigger
 * rows its base model allows, then whatever character rows this generation
 * called for. `s` may be a view over a card's linked config, so the base model
 * comes from it rather than from whatever is active.
 *
 * `characterRows` is empty for anything that is not a fresh generation — a
 * re-render reads the rows off the image's own record instead, because by then
 * the prompt holds tags where the character's name used to be.
 */
function stackFor(s, characterRows = []) {
    return composeStack(s.loraRules || [], getTriggerLoras(), s.baseModel, characterRows);
}

// ── Character Tag System (Epic 6) ────────────────────────

/** The whole store: `{ name: record }` — see normalizeCharacter. */
function getCharacters() {
    return getSettings().characterTags || {};
}

/** One character's record, in full shape even when nothing is stored yet. */
function getCharacter(name) {
    return normalizeCharacter(getCharacters()[name]);
}

/**
 * Write part of a character's record, leaving the rest alone.
 *
 * Patching rather than replacing because the card edits the tags and the LoRA
 * independently: the tag box has a Save button, while the LoRA fields commit
 * as they change, and neither may wipe the other.
 */
function saveCharacter(name, patch) {
    const s = getSettings();
    if (!s.characterTags) s.characterTags = {};
    s.characterTags[name] = normalizeCharacter({ ...getCharacter(name), ...patch });
    persistSettings();
}

/** Forget a character entirely — tags, LoRA and all. */
function deleteCharacter(name) {
    const s = getSettings();
    if (s.characterTags) delete s.characterTags[name];
    persistSettings();
}

function getCharacterTagGenPrompt() {
    return getSettings().characterTagGenPrompt;
}

function saveCharacterTagGenPrompt(prompt) {
    getSettings().characterTagGenPrompt = prompt;
    persistSettings();
}

// ── Generation Pipeline (Epic 7) ─────────────────────────

/**
 * Escape a string for literal use inside a RegExp.
 */
function escapeRegExp(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Narrative fields of a character card, labelled and concatenated.
 *
 * A card is not a character. Cards routinely describe a whole cast, and a
 * card's name is frequently the setting, the narrator or the scenario rather
 * than any person in it — so the name is not a reliable way to find the
 * character we want. Every field is included because appearance details are as
 * likely to sit in the scenario or the opening message as in the description.
 *
 * @param {object} char A SillyTavern character card.
 * @returns {string} Labelled text, or '' if the card carries nothing usable.
 */
function getCardText(char) {
    if (!char) return '';
    const d = char.data || {};
    const fields = [
        ['Name', char.name || d.name],
        ['Description', char.description || d.description],
        ['Personality', char.personality || d.personality],
        ['Scenario', char.scenario || d.scenario],
        ['First message', char.first_mes || d.first_mes],
        ['Example dialogue', char.mes_example || d.mes_example],
    ];
    return fields
        .filter(([, value]) => typeof value === 'string' && value.trim())
        .map(([label, value]) => label + ': ' + value.trim())
        .join('\n\n');
}

/**
 * Entries from a card's embedded lorebook that mention `name`.
 *
 * Side characters are usually defined here rather than in the description, so
 * for any name that is not the card's own this is the likeliest place they are
 * actually described. Entries are filtered by mention to keep the prompt
 * bounded: a character book can be many times larger than the card itself.
 *
 * @returns {string[]} Matching entry bodies.
 */
function getCardBookEntriesMentioning(char, name) {
    const book = char?.data?.character_book;
    const entries = Array.isArray(book?.entries) ? book.entries : [];
    if (!entries.length || !name) return [];
    const needle = name.toLowerCase();
    return entries
        .filter(entry => {
            const keys = Array.isArray(entry?.keys) ? entry.keys.join(' ') : '';
            const haystack = (keys + ' ' + (entry?.comment || '') + ' ' + (entry?.content || '')).toLowerCase();
            return haystack.includes(needle);
        })
        .map(entry => (entry?.content || '').trim())
        .filter(Boolean);
}

/**
 * The character cards in play for the current chat.
 *
 * Deliberately not context.characters, which is the user's entire library and
 * can run to hundreds of cards. In a group chat every member counts, since the
 * character being described may belong to any of them.
 *
 * @returns {object[]} Active cards, possibly empty.
 */
function getActiveCards(context) {
    if (!context) return [];
    const characters = Array.isArray(context.characters) ? context.characters : [];

    if (context.groupId) {
        const group = (context.groups || []).find(g => String(g.id) === String(context.groupId));
        const members = Array.isArray(group?.members) ? group.members : [];
        // Members are stored as avatar filenames, not names or indices.
        return members
            .map(avatar => characters.find(c => c.avatar === avatar))
            .filter(Boolean);
    }

    const active = characters[context.characterId];
    return active ? [active] : [];
}

/**
 * Gather every source that might describe `charName`, for the tag generator.
 *
 * Searches the *content* of the cards in play rather than matching their names.
 * A card called "Riverside Inn" can still be the only place Celeste is
 * described, and the character the user wants may have no card of their own at
 * all — they may exist only in the card's lorebook or in the chat.
 *
 * @returns {{material: string, mentioned: boolean, canonicalName: string}}
 *   `material` is the prompt-ready text. `mentioned` is false when the name
 *   appears nowhere in it, which is the caller's cue to stop rather than ask
 *   the model to invent someone. `canonicalName` is the spelling as it appears
 *   in the source, so stored tags match how the character is actually written.
 */
function collectCharacterSources(charName, context) {
    const blocks = [];
    const cards = getActiveCards(context);

    // A card named after the character is the best source when one happens to
    // exist, so add it — but as a bonus on top of the content search, never as
    // a substitute for it.
    const characters = Array.isArray(context?.characters) ? context.characters : [];
    const namesake = characters.find(c => c?.name?.toLowerCase() === charName.toLowerCase());
    if (namesake && !cards.includes(namesake)) cards.push(namesake);

    for (const card of cards) {
        const text = getCardText(card);
        if (text) blocks.push('--- Character card: "' + card.name + '" ---\n' + text);

        const bookEntries = getCardBookEntriesMentioning(card, charName);
        if (bookEntries.length) {
            blocks.push(
                '--- Lorebook entries from "' + card.name + '" mentioning ' + charName + ' ---\n'
                + bookEntries.join('\n\n'),
            );
        }
    }

    const chat = getChatContext('');
    if (chat) blocks.push('--- Recent chat ---\n' + chat);

    const material = blocks.join('\n\n');
    const match = material.match(new RegExp(escapeRegExp(charName), 'i'));

    return {
        material,
        mentioned: !!match,
        canonicalName: match ? match[0] : charName,
    };
}

function getChatContext(modeName) {
    // Get recent chat messages from SillyTavern's context
    const context = getContext();
    if (!context || !context.chat) return '';
        const messages = context.chat.slice(-5);
    return messages.map(msg => {
        const role = msg.is_user ? 'User' : msg.name || 'Character';
        return `${role}: ${msg.mes}`;
    }).join('\n');
}

/**
 * Attach one-shot listeners that log the fully assembled prompt SillyTavern
 * sends to the model.
 *
 * Only used on the generateQuietPrompt() fallback path, where what we pass is
 * a fragment: Generate() injects it into a prompt that also carries the system
 * prompt, character card, persona, example dialogue, chat history, World Info
 * and Author's Note. These two events fire after that assembly, so they show
 * what the model actually receives. The direct completion path sends exactly
 * the payload it logs, so it has nothing to reconcile.
 *
 * @returns {() => void} Detach function. Always call it — a listener left
 *   attached would dump the user's ordinary chat generations to the console.
 */
function attachPromptLogging() {
    let ctx;
    try {
        ctx = getContext();
    } catch (err) {
        console.warn('[BetterImgGen] Prompt logging unavailable (no context):', err);
        return () => {};
    }

    const events = ctx?.eventSource;
    const types = ctx?.eventTypes;
    if (!events || !types) {
        console.warn('[BetterImgGen] Prompt logging unavailable (no event source on context)');
        return () => {};
    }

    // Text completion APIs get a single assembled string.
    const onTextPrompt = (data) => {
        if (data?.dryRun) return;
        const prompt = data?.prompt ?? '';
        // Generate() emits this event from more than one path; an empty payload
        // is not the prompt we are after and only adds noise.
        if (!prompt) return;
        console.log(
            `[BetterImgGen] ===== FINAL PROMPT (text completion, ${prompt.length} chars) =====\n`
            + prompt
            + '\n[BetterImgGen] ===== END FINAL PROMPT =====',
        );
    };

    // Chat completion APIs get an array of role/content messages instead.
    const onChatPrompt = (data) => {
        if (data?.dryRun) return;
        const messages = Array.isArray(data?.chat) ? data.chat : [];

        // Rendered as one flat string rather than console groups or an object:
        // collapsed groups and expandable objects cannot be selected and copied
        // out of the browser console, which is the whole point of this log.
        const rendered = messages.map((msg, i) => {
            const role = msg?.role ?? 'unknown';
            const content = typeof msg?.content === 'string'
                ? msg.content
                : JSON.stringify(msg?.content);
            return `--- [${i}] ${role} ---\n${content}`;
        }).join('\n');

        console.log(
            `[BetterImgGen] ===== FINAL PROMPT (chat completion, ${messages.length} messages) =====\n`
            + rendered
            + '\n[BetterImgGen] ===== END FINAL PROMPT =====',
        );
    };

    events.on(types.GENERATE_AFTER_COMBINE_PROMPTS, onTextPrompt);
    events.on(types.CHAT_COMPLETION_PROMPT_READY, onChatPrompt);

    return () => {
        events.removeListener(types.GENERATE_AFTER_COMBINE_PROMPTS, onTextPrompt);
        events.removeListener(types.CHAT_COMPLETION_PROMPT_READY, onChatPrompt);
    };
}

// Our requests are short by construction: a tag list or a single image prompt,
// so the cap mainly stops a model that ignores the instruction and starts
// narrating from running to the full roleplay response length.
//
// It is nonetheless generous, because a reasoning model bills its thinking
// against the same allowance. At 600 tokens DeepSeek v4.1 spent the entire
// budget reasoning and returned an empty message: the request succeeded, cost
// money, and produced nothing. We deliberately leave the preset's reasoning
// settings alone — thinking usually improves the tag list — so the budget has
// to cover a think and an answer, not just an answer.
//
// 3000 was still not enough: the same model spent ~2500 tokens thinking and
// had its tag list cut off mid-line. Thinking scales with how much source
// material the character has, so the budget has to leave room for a long think
// and a complete answer after it.
const LLM_MAX_TOKENS = 6000;

// Budget for the single retry issued when a model reasons past LLM_MAX_TOKENS
// anyway. Anything that still cannot answer in this much has misread the task,
// and retrying further would only burn tokens.
const LLM_MAX_TOKENS_RETRY = 12000;

// Deliberately blunt. These requests are issued from inside a roleplay session,
// and without an explicit frame models tend to answer in character or open with
// an "[OOC: ...]" note before the actual answer.
const LLM_SYSTEM_PROMPT = 'You are a utility assistant for an image-prompt tool. '
    + 'Follow the instruction exactly and reply with the requested output only: '
    + 'no preamble, no commentary, no roleplay, no OOC notes, no markdown fences.';

/**
 * The instruction wrapped as a two-message conversation.
 *
 * Text completion gets the same array; TextCompletionService renders it through
 * the active instruct template, or joins it plainly if there is none.
 */
function buildLlmMessages(llmPrompt) {
    return [
        { role: 'system', content: LLM_SYSTEM_PROMPT },
        { role: 'user', content: llmPrompt },
    ];
}

/**
 * Normalise what a completion service hands back.
 *
 * @returns {{content: string, reasoning: string}}
 */
function unwrapCompletionResult(result) {
    if (typeof result === 'function') {
        // stream: false should make this unreachable. Fail loudly rather than
        // stringify a generator function into the prompt.
        throw new Error('Completion service returned a stream despite stream: false');
    }
    return {
        content: typeof result?.content === 'string' ? result.content : '',
        reasoning: typeof result?.reasoning === 'string' ? result.reasoning : '',
    };
}

/**
 * One-off chat completion using the user's current connection and preset.
 *
 * The preset supplies temperature, proxy details and every source-specific
 * field; the payload below overrides only what has to differ for an
 * out-of-band request. If the preset cannot be resolved the service warns and
 * proceeds, which is why source and model are passed explicitly.
 */
async function requestChatCompletion(context, llmPrompt, maxTokens) {
    const settings = context.chatCompletionSettings || {};
    const presetName = context.getPresetManager?.('openai')?.getSelectedPresetName?.();
    const payload = {
        stream: false,
        messages: buildLlmMessages(llmPrompt),
        model: context.getChatCompletionModel ? context.getChatCompletionModel() : undefined,
        chat_completion_source: settings.chat_completion_source,
        max_tokens: maxTokens,
        // No include_reasoning or reasoning_effort here on purpose: whatever
        // the user's preset asks for is what we send. Thinking costs tokens
        // but produces better tags, so the fix for running out of room is a
        // larger max_tokens, not a quieter model.
    };

    console.log(
        '[BetterImgGen] Direct chat completion \u2014',
        payload.chat_completion_source, '/', payload.model,
        '| preset:', presetName || '(none)',
        '| max_tokens:', maxTokens,
    );

    return unwrapCompletionResult(
        await context.ChatCompletionService.processRequest(payload, { presetName }, true, null),
    );
}

/**
 * One-off text completion using the user's current backend, preset and
 * instruct template.
 */
async function requestTextCompletion(context, llmPrompt, maxTokens) {
    const settings = context.textCompletionSettings || {};
    const presetName = context.getPresetManager?.('textgenerationwebui')?.getSelectedPresetName?.();
    const instructName = context.getPresetManager?.('instruct')?.getSelectedPresetName?.();
    const payload = {
        stream: false,
        prompt: buildLlmMessages(llmPrompt),
        max_tokens: maxTokens,
        api_type: settings.type,
    };

    console.log(
        '[BetterImgGen] Direct text completion \u2014',
        payload.api_type,
        '| preset:', presetName || '(none)',
        '| instruct:', instructName || '(none)',
        '| max_tokens:', maxTokens,
    );

    return unwrapCompletionResult(
        await context.TextCompletionService.processRequest(payload, { presetName, instructName }, true, null),
    );
}

/**
 * Ask the model for a prompt or a tag list.
 *
 * Deliberately does not go through generateQuietPrompt()/Generate(). Routing
 * through the roleplay pipeline made our request inherit the whole roleplay
 * turn: the full chat history and world info were prepended (measured at
 * ~120k tokens and 124 messages on a real chat), which buried the instruction —
 * and, the actual cause of the "the LLM never responds" bug, the reply was then
 * passed through cleanUpMessage(), which runs the user's regex scripts for AI
 * output. A script that strips "[OOC: ...]" notes deleted the entire reply,
 * because the roleplay framing had induced the model to open with one. The
 * request had succeeded and the tags had arrived; SillyTavern erased them
 * before this extension ever saw them.
 *
 * The completion services post straight to the backend, so none of the
 * roleplay context, world info or output post-processing applies.
 *
 * @param {string} llmPrompt The full instruction to send.
 * @returns {Promise<string>} The reply, trimmed; '' if the model produced none.
 */
async function callLlmForPrompt(llmPrompt) {
    console.log('[BetterImgGen] callLlmForPrompt called');

    console.log(
        `[BetterImgGen] ===== INJECTED FRAGMENT (${llmPrompt?.length || 0} chars) =====\n`
        + llmPrompt
        + '\n[BetterImgGen] ===== END INJECTED FRAGMENT =====',
    );

    const context = getContext();
    const api = context?.mainApi;

    const request = async (maxTokens) => {
        try {
            if (api === 'openai' && context.ChatCompletionService) {
                return await requestChatCompletion(context, llmPrompt, maxTokens);
            }
            if (api === 'textgenerationwebui' && context.TextCompletionService) {
                return await requestTextCompletion(context, llmPrompt, maxTokens);
            }
            // Older SillyTavern, or a backend with no direct-request service
            // (KoboldAI, NovelAI, Horde). The pipeline call still works, with
            // all the caveats above, so warn rather than fail.
            console.warn(
                `[BetterImgGen] No direct completion service for main API "${api}" \u2014 falling back `
                + 'to generateQuietPrompt(). The reply will be sent with the full chat context and '
                + "passed through SillyTavern's AI-output regex scripts, so it may be altered or emptied.",
            );
            const detachPromptLogging = attachPromptLogging();
            try {
                return unwrapCompletionResult({
                    content: await generateQuietPrompt({ quietPrompt: llmPrompt }),
                });
            } finally {
                detachPromptLogging();
            }
        } catch (err) {
            console.error('[BetterImgGen] LLM request failed:', err);
            console.error('[BetterImgGen] Error name:', err?.name);
            console.error('[BetterImgGen] Error message:', err?.message);
            console.error('[BetterImgGen] Error stack:', err?.stack);
            throw new Error('LLM generation failed: ' + (err?.message || err));
        }
    };

    let data = await request(LLM_MAX_TOKENS);

    // Reasoning and no answer means the model was cut off mid-thought: the
    // reply it was working towards was never emitted. How long a model thinks
    // is its own business and cannot be predicted from the prompt, so buy more
    // room once rather than report a failure the user can do nothing about.
    if (!data.content.trim() && data.reasoning) {
        console.warn(
            `[BetterImgGen] Got ${data.reasoning.length} chars of reasoning and no answer \u2014 the `
            + `${LLM_MAX_TOKENS}-token budget went entirely on thinking. Retrying once at `
            + `${LLM_MAX_TOKENS_RETRY}.`,
        );
        data = await request(LLM_MAX_TOKENS_RETRY);
    }

    const trimmed = data.content.trim();

    // Both lengths are logged on purpose: an empty result here means the model
    // genuinely said nothing, and can no longer be confused with a reply this
    // extension received and then lost.
    console.log(
        `[BetterImgGen] ===== LLM RESPONSE (${data.content.length} chars raw, `
        + `${trimmed.length} after trim`
        + (data.reasoning ? `, ${data.reasoning.length} chars of reasoning` : '')
        + ') =====\n'
        + data.content
        + '\n[BetterImgGen] ===== END LLM RESPONSE =====',
    );

    if (!trimmed) {
        console.warn(
            '[BetterImgGen] The model returned nothing usable'
            + (data.reasoning
                ? `, only reasoning, even at ${LLM_MAX_TOKENS_RETRY} tokens. This model thinks past any `
                    + 'budget it is given for this instruction \u2014 lower the reasoning effort in your preset, '
                    + 'or shorten the source material it has to read.'
                : '. The request reached the backend and came back empty \u2014 check the network tab for the raw reply.'),
        );
    }

    return trimmed;
}

function substitutePlaceholders(workflowJson, settings, positivePrompt, negativePrompt, seed) {
    let result = workflowJson;
    const actualSeed = seed === -1 ? Math.floor(Math.random() * 2147483647) : seed;

    // JSON-escape string values that may contain special characters (quotes,
    // backslashes, newlines). We use JSON.stringify to produce a complete,
    // properly-quoted JSON string literal.  Workflow templates MUST use
    // unquoted placeholders for string fields:
    //   CORRECT:   "ckpt_name": %model%
    //   CORRECT:   "text": %positive_prompt%
    //   WRONG:     "ckpt_name": "%model%"
    function esc(s) {
        return JSON.stringify(s);
    }

    const replacements = {
        '%seed%': String(actualSeed),
        '%steps%': String(settings.steps),
        '%cfg%': String(settings.cfgScale),
        '%sampler%': esc(settings.sampler || 'euler'),
        '%scheduler%': esc(settings.scheduler || 'normal'),
        '%model%': esc(settings.model || ''),
        '%vae%': esc(settings.vae || ''),
        '%positive_prompt%': esc(positivePrompt || ''),
        '%negative_prompt%': esc(negativePrompt || ''),
        '%width%': String(settings.width),
        '%height%': String(settings.height),
        '%denoising_strength%': String(settings.denoisingStrength || 0.7),
        '%clip_skip%': String(settings.clipSkip || 1),
    };

    for (const [placeholder, value] of Object.entries(replacements)) {
        result = result.replace(new RegExp(placeholder.replace(/%/g, '%'), 'g'), value);
    }

    return result;
}

async function submitToComfyUI(workflowJson, comfyUrl) {
    try {
        const data = await proxyFetch(comfyUrl, '/prompt', {
            method: 'POST',
            body: { prompt: workflowJson },
        });
        if (data.error) throw new Error(data.error.message || data.error);
        return data.prompt_id;
    } catch (err) {
        throw new Error(`ComfyUI submit failed: ${err.message}`);
    }
}

async function pollForResult(promptId, comfyUrl) {
    const maxAttempts = 300; // 5 minutes at 1s intervals
    const delay = 1000;

    for (let i = 0; i < maxAttempts; i++) {
        await new Promise(resolve => setTimeout(resolve, delay));
        try {
            const data = await proxyFetch(comfyUrl, '/history/' + promptId, {
                method: 'GET',
            });
            const history = data[promptId];
            if (history && history.outputs) {
                const outputs = history.outputs;
                for (const nodeId of Object.keys(outputs)) {
                    const nodeOutputs = outputs[nodeId];
                    if (nodeOutputs.images && nodeOutputs.images.length > 0) {
                        const image = nodeOutputs.images[0];
                        return {
                            filename: image.filename || image.name,
                            subfolder: image.subfolder || '',
                            type: image.type || 'output',
                        };
                    }
                }
            }
            if (history && history.status && history.status.completed === false) {
                throw new Error('Generation failed on ComfyUI side.');
            }
        } catch (err) {
            if (err.message.includes('Generation failed')) throw err;
            // Continue polling
        }
    }
    throw new Error('ComfyUI generation timed out.');
}

async function fetchGeneratedImage(imageInfo, comfyUrl) {
    // Fetch the generated image via the GET-based proxy (no CSRF).
    try {
        const data = await proxyFetch(comfyUrl, '/view', {
            method: 'GET',
            query: {
                filename: imageInfo.filename,
                subfolder: imageInfo.subfolder,
                type: imageInfo.type,
            },
            binary: true,
        });

        // Decode base64 to binary
        const binaryStr = atob(data);
        const bytes = new Uint8Array(binaryStr.length);
        for (let i = 0; i < binaryStr.length; i++) {
            bytes[i] = binaryStr.charCodeAt(i);
        }

        return new Blob([bytes], { type: 'image/png' });
    } catch (err) {
        throw new Error(`Failed to fetch generated image: ${err.message}`);
    }
}

/**
 * Persist a generated image and return the URL the chat message should point
 * at. Uploads to SillyTavern's own image store so that extra.media[].url is a
 * short path: that field is written into the chat file by saveChat(), and a
 * data URL there would add several megabytes to the chat for every image.
 *
 * @param {Blob} imageBlob - the PNG fetched from ComfyUI
 * @returns {Promise<string>} a /user/images/... path, or a data URL on failure
 */
async function saveImageToStorage(imageBlob) {
    const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(String(reader.result));
        reader.onerror = () => reject(new Error('Could not read the generated image.'));
        reader.readAsDataURL(imageBlob);
    });

    // /api/images/upload wants the raw payload, not the "data:image/png;base64,"
    // prefix — the same as the host's own saveBase64AsFile().
    const rawBase64 = dataUrl.slice(dataUrl.indexOf(',') + 1);

    try {
        const context = getContext();
        const subFolder = (context && context.name2) || EXTENSION_NAME;
        const stamp = context && typeof context.humanizedDateTime === 'function'
            ? context.humanizedDateTime()
            : new Date().toISOString();
        // Dots in the name would be read as a file extension by the server.
        const fileName = `${subFolder}_${stamp}`.replace(/\./g, '_');

        const response = await fetch('/api/images/upload', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({
                image: rawBase64,
                format: 'png',
                ch_name: subFolder,
                filename: fileName,
            }),
        });
        if (!response.ok) {
            throw new Error(`server responded ${response.status}`);
        }
        const data = await response.json();
        if (!data || !data.path) {
            throw new Error('upload returned no path');
        }
        return data.path;
    } catch (err) {
        // The image is still worth showing, so fall back to embedding it. This
        // is a last resort, not a second option: it bloats the chat file.
        console.warn('[BetterImgGen] Image upload failed, embedding a data URL instead:', err);
        return dataUrl;
    }
}

/**
 * Build the MediaAttachment record the host renders from. The prompt goes in
 * `title`, which is where SillyTavern reads the caption and the img title
 * attribute from — that is what makes the prompt visible on click rather than
 * printed under the image.
 *
 * @param {{url: string, prompt: string, seed: number, negative: string, width: number, height: number}} result
 */
function buildMediaAttachment(result) {
    return {
        url: result.url,
        type: MEDIA_TYPE_IMAGE,
        title: result.prompt,
        generation_type: BETTERIMGGEN_GENERATION_TYPE,
        negative: result.negative || '',
        source: MEDIA_SOURCE_GENERATED,
        width: result.width,
        height: result.height,
        seed: result.seed,
        // What the workbench needs to reopen this image with the settings that
        // made it: the prompt *before* activation tags, and the stack as it was.
        // `title` above is the post-trigger prompt, which is what the host and
        // the user see, but editing it would strand the old triggers.
        bimgRecord: buildImageRecord({
            basePrompt: result.basePrompt,
            rules: result.rules,
            seed: result.seed,
            configId: result.configId,
        }),
    };
}

/**
 * Post a finished image as a native SillyTavern media message, matching what
 * the built-in image generation produces: a thumbnail with an enlarge control,
 * the prompt behind the caption rather than printed in the body, and gallery
 * arrows for generating another one.
 *
 * @param {{url: string, prompt: string, seed: number, negative: string, width: number, height: number}} result
 */
async function postImageToChat(result) {
    const context = getContext();
    if (!context) return;

    const message = {
        name: context.name2 || EXTENSION_NAME,
        is_user: false,
        is_system: true,
        send_date: new Date().toISOString(),
        // The host hides this text because of inline_image: false below, but
        // it is what an unhidden message would show and what the built-in
        // extension writes, so keep it consistent with the attachment.
        mes: result.prompt,
        extra: {
            media: [buildMediaAttachment(result)],
            // 'gallery' is what draws the left/right arrows and the counter.
            // With 'list' the image renders but there is nothing to swipe.
            media_display: MEDIA_DISPLAY_GALLERY,
            media_index: 0,
            // Adds .inline_media to .mes_text, which style.css hides. This is
            // what keeps the prompt out of the message body.
            inline_image: false,
            [BETTERIMGGEN_MESSAGE_FLAG]: true,
        },
    };

    // Push before rendering, and emit the same events the host does, so the
    // message is a real chat entry rather than a floating DOM node: it
    // persists, it can be deleted, and other extensions see it.
    context.chat.push(message);
    const messageId = context.chat.length - 1;
    await context.eventSource.emit(context.eventTypes.MESSAGE_RECEIVED, messageId, 'extension');
    context.addOneMessage(message);
    await context.eventSource.emit(context.eventTypes.CHARACTER_MESSAGE_RENDERED, messageId, 'extension');
    await context.saveChat();
    setTimeout(() => context.scrollOnMediaLoad?.(), 200);
}

/**
 * Run an assembled positive prompt through the ComfyUI pipeline and return the
 * finished image. Everything from LoRA keyword matching to the stored file
 * lives here so that both entry points and the swipe handler share one path;
 * it deliberately does not touch the chat, so the caller decides whether the
 * result starts a new message or joins an existing one.
 *
 * @param {string} sdPrompt - the final positive prompt, before LoRA replacement
 * @param {object} s - current settings
 * @param {object} [options] - overrides for the image workbench:
 *   `loraRules` a stack to use instead of the active config's, `characterRows`
 *   the character LoRAs this prompt called for, `seed` a seed to
 *   hold instead of rolling one, and `store: false` to keep the result out of
 *   SillyTavern's image store (an attempt the user may well throw away).
 * @returns {Promise<{url: string, blob: Blob, stored: boolean, prompt: string, basePrompt: string, rules: object[], seed: number, negative: string, width: number, height: number}>}
 */
async function renderPromptToImage(sdPrompt, s, options = {}) {
    // Decide the LoRA stack for this prompt, then add its activation tags. Both
    // read the prompt as the LLM wrote it: matching must not see the triggers
    // we are about to prepend, or one row's trigger could fire another row.
    // Both come from `s`, not from the ambient active config: `s` may be a
    // view over a card's linked config, or over the config recorded on the
    // image being re-rendered.
    const rules = Array.isArray(options.loraRules) ? options.loraRules : stackFor(s, options.characterRows);
    const activeLoras = selectActiveLoras(rules, sdPrompt);
    const loraPrompt = applyLoraTriggers(sdPrompt, activeLoras);
    if (activeLoras.length) console.log('[BetterImgGen] LoRA stack:', describeLoraStack(activeLoras));

    const workflowStr = getWorkflowJson(s);
    if (!workflowStr) {
        throw new Error('No workflow JSON configured.');
    }

    // Log raw workflow template (first 300 chars) for debugging
    console.log('[BetterImgGen] Raw workflow JSON template (first 300 chars):', workflowStr.substring(0, 300));
    console.log('[BetterImgGen] Workflow JSON template length:', workflowStr.length);

    // Roll the random seed here, once, and pass it down. substitutePlaceholders
    // rolls its own when it is handed -1, which used to mean the seed recorded
    // against the image was never the seed ComfyUI actually rendered with.
    // A seed from the workbench wins: holding it is what makes two attempts
    // comparable.
    const heldSeed = Number(options.seed);
    const actualSeed = Number.isFinite(heldSeed) && heldSeed >= 0
        ? Math.floor(heldSeed)
        : (s.seed === -1 ? Math.floor(Math.random() * 2147483647) : s.seed);

    // Substitute placeholders (before validation to allow %placeholders% in template)
    const workflow = substitutePlaceholders(
        workflowStr, s, loraPrompt, s.negativePrompt, actualSeed
    );

    // Log after substitution for debugging
    console.log('[BetterImgGen] Workflow JSON after substitution (first 300 chars):', workflow.substring(0, 300));
    console.log('[BetterImgGen] Workflow JSON after substitution length:', workflow.length);

    const validated = validateWorkflowJson(workflow);
    if (!validated.valid) {
        throw new Error('Invalid workflow JSON: ' + validated.error);
    }

    const finalWorkflow = validated.data;
    const applied = applyLoraStack(finalWorkflow, rules, activeLoras);
    console.log(`[BetterImgGen] LoRA stack applied via ${applied.mode}`
        + (applied.nodeId ? ` (node ${applied.nodeId})` : '') + `: ${applied.applied} on`);

    // Pass the object, not a string — proxyFetch serializes it correctly
    const promptId = await submitToComfyUI(finalWorkflow, s.comfyuiUrl);
    const imageInfo = await pollForResult(promptId, s.comfyuiUrl);
    const imageBlob = await fetchGeneratedImage(imageInfo, s.comfyuiUrl);

    // An unstored attempt lives as an object URL for as long as the workbench
    // is open. Only the attempt the user accepts is written to SillyTavern, so
    // a six-attempt session does not leave five orphan files behind.
    const stored = options.store !== false;
    const url = stored ? await saveImageToStorage(imageBlob) : URL.createObjectURL(imageBlob);

    return {
        url,
        blob: imageBlob,
        stored,
        prompt: loraPrompt,
        basePrompt: sdPrompt,
        rules,
        configId: options.configId || null,
        seed: actualSeed,
        negative: s.negativePrompt || '',
        width: s.width,
        height: s.height,
    };
}

/**
 * Regenerate into an existing message when the user swipes right past its last
 * image. The host emits IMAGE_SWIPED before its own "only one image, nothing to
 * swipe" early return, so this fires on a freshly posted single image too —
 * which is what makes the arrows useful straight away.
 *
 * @param {{message: object, element: object, direction: string}} payload
 */
async function onImageSwiped({ message, element, direction }) {
    // Every image message in the chat raises this, the built-in Stable
    // Diffusion extension's included. Only act on messages we posted.
    if (!message || !message.extra || message.extra[BETTERIMGGEN_MESSAGE_FLAG] !== true) return;
    if (direction !== SWIPE_DIRECTION_RIGHT) return;

    const media = message.extra.media;
    if (!Array.isArray(media) || media.length === 0) return;

    // Only the rightmost image generates. A right swipe anywhere else is the
    // user paging forward through images they already have.
    const index = typeof message.extra.media_index === 'number' ? message.extra.media_index : 0;
    if (index !== media.length - 1) return;

    const context = getContext();
    // The user can ask for swipes to wrap around instead of generating.
    if (context?.powerUserSettings?.image_overswipe === IMAGE_OVERSWIPE_ROLLOVER) return;

    if (isGenerationRunning) {
        toastr.warning('A generation is already in progress.');
        return;
    }

    // A re-render follows the image, not the chat: the card's link may have
    // changed since, and the image may predate the link entirely.
    const previous = media[index] || {};
    const record = readImageRecord(previous, { rules: stackFor(getSettings()) });
    const s = settingsFor(record.configId);
    if (!s.comfyuiUrl) {
        toastr.error('Please configure the ComfyUI URL in settings first.');
        return;
    }

    // Offer the prompt that produced the image on screen, so the user can
    // adjust it rather than re-rolling the same thing.
    const edited = await showPromptEditor(previous.title || '');
    if (edited === null) return;

    isGenerationRunning = true;
    toastr.info('Generating...');

    try {
        // The stack recorded on the image, so a swipe reproduces what it was
        // rather than what the config holds today.
        const result = await renderPromptToImage(edited, s, {
            loraRules: record.stack,
            configId: record.configId,
        });

        message.extra.media.push(buildMediaAttachment(result));
        message.extra.media_index = message.extra.media.length - 1;
        message.extra.inline_image = false;
        context.appendMediaToMessage(message, element, SCROLL_BEHAVIOR_KEEP);
        await context.saveChat();

        generationHistory.push({
            imagePath: result.url,
            prompt: result.prompt,
            seed: result.seed,
            timestamp: Date.now(),
        });

        toastr.success('Image generated!');
    } catch (err) {
        toastr.error('Generation failed: ' + err.message);
        console.error('[BetterImgGen]', err);
    } finally {
        isGenerationRunning = false;
    }
}

// ── Image workbench ───────────────────────────────────────
//
// The advanced edit screen for one generated image: the image and its
// attempts on the left, the prompt, seed and LoRA stack on the right.
//
// Three rules shape it:
//   - It edits the prompt, the stack and the seed, nothing else. Model,
//     sampler, size, style prefix and negative prompt stay the active
//     config's, so an image reopened later renders through today's config.
//   - Attempts are held here. Nothing reaches the chat until Accept, and
//     nothing is written to SillyTavern's image store until then either, so a
//     session of ten attempts leaves no orphan files behind.
//   - The seed is locked by default. Without that, a strength you nudged and
//     a seed that rerolled are indistinguishable in the result.

const WORKBENCH_ID = 'better-img-gen-workbench';
const EDIT_BUTTON_CLASS = 'better-img-gen-edit-image';

/** The open workbench, or null. Only one at a time. */
let workbench = null;

/**
 * Open the workbench on an image already in the chat.
 *
 * @param {number} messageId index into `context.chat`
 */
function openImageWorkbench(messageId) {
    if (workbench) {
        workbench.$el.dialog('moveToTop');
        return;
    }
    const context = getContext();
    const message = context?.chat?.[messageId];
    const media = message?.extra?.media;
    if (!Array.isArray(media) || media.length === 0) {
        toastr.error('That message has no image to edit.');
        return;
    }
    const index = typeof message.extra.media_index === 'number' ? message.extra.media_index : 0;
    const attachment = media[index] || media[0];

    const state = readImageRecord(attachment, { rules: stackFor(getSettings()), seed: getSettings().seed });

    const session = createSession({
        basePrompt: state.basePrompt,
        seed: state.seed,
        // A seed we do not know cannot be held, so the lock starts off and the
        // first attempt rolls one the user can then keep.
        locked: state.seed >= 0,
        stack: state.stack,
    });

    // The image they clicked is attempt #1, so the screen opens on something
    // rather than an empty frame. It is already in the chat, so Accept has
    // nothing to add while it is the one on screen.
    addAttempt(session, {
        url: attachment.url,
        existing: true,
        basePrompt: state.basePrompt,
        prompt: attachment.title || state.basePrompt,
        seed: state.seed,
        stack: state.stack.map(r => ({ ...r })),
        width: attachment.width,
        height: attachment.height,
        negative: attachment.negative || '',
    });

    // The config that made this image, so Regenerate uses its workflow and
    // model, and Save writes the stack back where it came from. Falls back to
    // the active one for an image with no record, or whose config is gone.
    const config = configById(state.configId) || savedActiveConfig();

    workbench = {
        mode: 'image',
        messageId,
        session,
        recorded: state.recorded,
        configId: config?.id || null,
        char: null,
        busy: false,
        $el: null,
    };

    mountWorkbench(`Edit Image — ${config?.name || 'no config'}`);
}

/**
 * Open the same screen with no image in it, to see what one character's tags
 * and LoRA actually render.
 *
 * Opened from the Characters panel, so the config it runs through is the
 * *draft* the settings modal is holding, not the saved one: a test of a base
 * model or style prefix you have just changed and not yet saved is the test
 * you meant to run.
 *
 * There is nothing to test under a prose config. The `[[Name]]` substitution
 * is the whole mechanism by which stored tags and character LoRAs reach an
 * image, and prose configs do not run it, so the screen would show an empty
 * stack and a scene with a bare name in it and call that a result.
 */
function openCharacterTest(name, { tags } = {}) {
    if (workbench) {
        workbench.$el.dialog('moveToTop');
        return;
    }
    const config = configDraft || savedActiveConfig();
    if (!config) {
        toastr.error('There is no config to test through.');
        return;
    }
    if (config.dialect !== 'tags') {
        toastr.warning(`"${config.name}" writes natural language, so stored tags and character LoRAs are `
            + 'never used by it. Test from a config set to Danbooru tags.');
        return;
    }

    // What the card has in its tag box, which may be ahead of the store: the
    // user types tags and reaches for this button before pressing Save Tags,
    // and testing the old ones would be a quiet lie.
    const record = normalizeCharacter({
        ...getCharacter(name),
        ...(typeof tags === 'string' ? { tags } : {}),
    });
    const scene = buildCharacterTestScene(name);
    const { fired } = resolveCharacterTest(scene, name, record, {
        dialect: config.dialect,
        baseModel: config.baseModel,
    });

    workbench = {
        mode: 'character',
        messageId: null,
        session: createSession({
            basePrompt: scene,
            // No seed worth holding until the first attempt has rolled one,
            // and a likeness is better judged across compositions anyway.
            seed: -1,
            locked: false,
            stack: composeStack(config.loraRules || [], getTriggerLoras(),
                config.baseModel, characterStackRows(fired)),
        }),
        recorded: true,
        configId: config.id,
        // The working copy of what is stored for her. Nothing here reaches the
        // store until Save, so a sitting that is closed leaves her as she was.
        char: { name, work: { tags: record.tags, keyword: record.keyword } },
        busy: false,
        $el: null,
    };

    mountWorkbench(`Test image — ${name}`);
}

/** Put the workbench on screen for whichever mode `workbench` was built for. */
function mountWorkbench(title) {
    document.body.insertAdjacentHTML('beforeend', workbenchHtml());
    workbench.$el = $(`#${WORKBENCH_ID}`).dialog({
        dialogClass: 'better-img-gen-dialog',
        title,
        width: Math.min(1120, Math.max(820, window.innerWidth - 80)),
        height: Math.min(760, Math.max(560, window.innerHeight - 80)),
        modal: true,
        draggable: true,
        resizable: true,
        close: function () {
            releaseWorkbenchUrls();
            $(this).dialog('destroy').remove();
            workbench = null;
        },
    });

    wireWorkbench($(`#${WORKBENCH_ID}`));
    renderWorkbench();
}

/** Is this a character test rather than an edit of an image in the chat? */
function isCharacterTest() {
    return workbench?.mode === 'character';
}

/**
 * The character as the test screen currently has her: what is stored, with
 * the two fields the screen edits laid over it.
 */
function testCharacterRecord() {
    const { name, work } = workbench.char;
    return normalizeCharacter({ ...getCharacter(name), tags: work.tags, keyword: work.keyword });
}

/**
 * The test's scene run through passes 2 and 3, as a generation would run it.
 *
 * Re-derived on every keystroke rather than held: the tags are being edited,
 * and a cached resolution is a screen describing the character as she was a
 * moment ago.
 */
function testResolution() {
    const config = workbenchConfig();
    return resolveCharacterTest(
        workbench.session.draft.basePrompt, workbench.char.name, testCharacterRecord(), {
            dialect: config?.dialect,
            baseModel: config?.baseModel,
            stylePrefix: config?.stylePrefix || '',
        });
}

/**
 * The text the LoRA stack matches against and ComfyUI receives.
 *
 * In an image edit the prompt box holds the prompt itself. In a test it holds
 * a scene with `[[Name]]` still in it, which has to be resolved before
 * anything looks at it: trigger keywords must match her tags, not her name.
 */
function workbenchPrompt() {
    return isCharacterTest() ? testResolution().prompt : workbench.session.draft.basePrompt;
}

/**
 * The settings a test generates through: the draft's per-config values when
 * the modal is holding one for this config, so what is on screen is what is
 * rendered.
 */
function workbenchSettings() {
    if (isCharacterTest() && workbenchConfig() === configDraft) {
        return createDraftView(getStoredSettings(), configDraft);
    }
    return settingsFor(workbench.configId);
}

/**
 * Drop the object URLs the attempts were displayed through. An accepted
 * attempt was re-saved to SillyTavern under a real URL before this runs, so
 * every blob here is finished with either way.
 */
function releaseWorkbenchUrls() {
    for (const attempt of workbench?.session.attempts || []) {
        if (attempt.url?.startsWith('blob:')) URL.revokeObjectURL(attempt.url);
    }
}

function workbenchHtml() {
    return `
        <div id="${WORKBENCH_ID}" class="better-img-gen-wb">
            <div class="better-img-gen-wb-body">
                <div class="better-img-gen-wb-image">
                    <div class="better-img-gen-wb-main">
                        <div class="better-img-gen-wb-viewer" id="bimg-wb-viewer"></div>
                        <div class="better-img-gen-wb-caption" id="bimg-wb-caption"></div>
                    </div>
                    <div class="better-img-gen-wb-strip-wrap">
                        <div class="better-img-gen-wb-strip-label" id="bimg-wb-strip-label"></div>
                        <div class="better-img-gen-wb-strip" id="bimg-wb-strip"></div>
                    </div>
                </div>
                <div class="better-img-gen-wb-controls">
                    <div class="better-img-gen-wb-scroll">
                        <div class="better-img-gen-wb-notice" id="bimg-wb-notice" hidden></div>

                        <div class="better-img-gen-wb-block">
                            <div class="better-img-gen-wb-block-head">
                                <h3 id="bimg-wb-prompt-head">Prompt</h3>
                                <span class="better-img-gen-wb-spacer"></span>
                                <button class="better-img-gen-btn better-img-gen-btn-small"
                                        id="bimg-wb-scene-reset" hidden>Reset scene</button>
                            </div>
                            <textarea class="better-img-gen-textarea" id="bimg-wb-prompt" rows="6"></textarea>
                            <p class="better-img-gen-field-hint" id="bimg-wb-scene-hint" hidden></p>
                            <div class="better-img-gen-wb-derived" id="bimg-wb-derived"></div>
                        </div>

                        <div class="better-img-gen-wb-char" id="bimg-wb-char" hidden></div>

                        <div class="better-img-gen-wb-block">
                            <div class="better-img-gen-wb-block-head"><h3>Seed</h3></div>
                            <div class="better-img-gen-wb-seedrow">
                                <input type="number" class="better-img-gen-input" id="bimg-wb-seed">
                                <button class="better-img-gen-btn better-img-gen-btn-small" id="bimg-wb-seed-lock"></button>
                                <button class="better-img-gen-btn better-img-gen-btn-small" id="bimg-wb-seed-roll"
                                        title="Roll a new seed now">🎲</button>
                            </div>
                            <div class="better-img-gen-field-hint" id="bimg-wb-seed-hint"></div>
                        </div>

                        <div class="better-img-gen-wb-block">
                            <div class="better-img-gen-wb-block-head">
                                <h3>LoRA stack</h3>
                                <span class="better-img-gen-wb-spacer"></span>
                                <button class="better-img-gen-btn better-img-gen-btn-small" id="bimg-wb-add">+ Add</button>
                                <button class="better-img-gen-btn better-img-gen-btn-small" id="bimg-wb-collapse">Collapse</button>
                            </div>
                            <div class="better-img-gen-wb-summary" id="bimg-wb-summary"></div>
                            <input type="text" class="better-img-gen-input" id="bimg-wb-filter"
                                   placeholder="Filter this stack…">
                            <div id="bimg-wb-stack"></div>
                            <p class="better-img-gen-field-hint" id="bimg-wb-no-match" hidden>
                                Nothing in this stack matches that filter.
                            </p>
                        </div>
                    </div>
                </div>
            </div>
            <div class="better-img-gen-wb-footer">
                <span class="better-img-gen-wb-dirty" id="bimg-wb-dirty"></span>
                <button class="better-img-gen-btn better-img-gen-btn-small" id="bimg-wb-save-stack">Save style LoRAs to config…</button>
                <span class="better-img-gen-wb-spacer"></span>
                <button class="better-img-gen-btn" id="bimg-wb-cancel">Cancel</button>
                <button class="better-img-gen-btn better-img-gen-btn-primary" id="bimg-wb-regen">↻ Regenerate</button>
                <button class="better-img-gen-btn better-img-gen-btn-accept" id="bimg-wb-accept">✓ Accept → add to chat</button>
            </div>
        </div>
    `;
}

// The three places a row in a stack can have come from, in the order they
// are chained. A row only moves within its own section: the order between
// them is the pipeline's, not the user's.
const WB_SECTIONS = [
    {
        key: 'style',
        name: 'Style',
        note: 'This config’s own look, applied to every image it makes. The only rows Save writes back.',
        empty: 'This config has no style LoRAs.',
    },
    {
        key: 'trigger',
        name: 'Triggered',
        note: 'Universal rows held against this image. They apply only while one of their keywords is in the prompt.',
        empty: 'No trigger LoRA was held against this image.',
    },
    {
        key: 'character',
        name: 'Character',
        note: 'One row per character the prompt named. Their keyword is already in the text above, with that character’s tags.',
        empty: 'No character in this prompt had a LoRA.',
    },
];

const wbOrigin = (rule) => rule?.origin || 'style';
const wbSectionOf = (rule) => WB_SECTIONS.find(s => s.key === wbOrigin(rule)) || WB_SECTIONS[0];
const wbRowsOf = (stack, key) => (stack || []).filter(r => wbOrigin(r) === key);

/**
 * What a section is, said for the screen it is on.
 *
 * A test's rows did not come off an image — they are the config's as it
 * stands in the draft, and the trigger rows match the character's own tags,
 * which is the surprise worth naming before it turns up in a render.
 */
function wbSectionNote(section) {
    if (!isCharacterTest()) return section.note;
    if (section.key === 'style') {
        return 'This config’s own look, as the settings modal currently has it. The only rows the button '
            + 'below writes back.';
    }
    if (section.key === 'trigger') {
        return 'Universal rows this config’s base model allows. They apply while one of their keywords is '
            + 'in the prompt — and the tags below count, so a tag of hers can pull one in.';
    }
    return `${escapeHtml(workbench.char.name)}’s own LoRA, the row this test is for. Her keyword is already `
        + 'in the prompt, sitting with her tags — nothing is prepended.';
}

/**
 * Why a section has nothing in it.
 *
 * A test's Character section is the one place this is worth more than a flat
 * "none": the whole point of the screen is to find out whether her LoRA loads,
 * and "No character in this prompt had a LoRA" is not an answer when the
 * character is the thing being tested. Which of the two reasons it is —
 * no file, or a file ticked for other base models — is exactly what the user
 * came here to learn.
 */
function wbSectionEmpty(section) {
    if (section.key !== 'character' || !isCharacterTest()) return section.empty;
    const { name } = workbench.char;
    const record = testCharacterRecord();
    if (!record.model) {
        return `${escapeHtml(name)} has no LoRA — her tags are the whole of her, which is a complete `
            + 'setup. Nothing is reported missing when an image is generated.';
    }
    if (!record.on) {
        return `${escapeHtml(name)}’s LoRA is switched off on her card, so it never loads. Turn it on `
            + 'under 👤 Characters.';
    }
    const config = workbenchConfig();
    return `${escapeHtml(name)}’s LoRA is ticked for `
        + `<b>${escapeHtml(record.bases.length ? record.bases.map(baseModelLabel).join(', ') : 'no base model')}</b>, `
        + `so it cannot load for a config on <b>${escapeHtml(baseModelLabel(config?.baseModel) || 'no base model')}</b>. `
        + 'Her tags still go in; the likeness does not. Fix the ticked bases under 👤 Characters.';
}

/** One compact row of the workbench's stack. `i` and `len` are its section's. */
function workbenchRow(rule, i, len, prompt, changed) {
    const character = wbOrigin(rule) === 'character';
    const kw = isTriggerRow(rule);
    const firing = selectActiveLoras([rule], prompt).length > 0;
    const badge = character
        ? '<span class="better-img-gen-wb-badge character">character</span>'
        : !kw
            ? '<span class="better-img-gen-wb-badge">always</span>'
            : firing
                ? '<span class="better-img-gen-wb-badge firing">firing</span>'
                : '<span class="better-img-gen-wb-badge triggered">triggered</span>';
    const triggers = splitLoraList(rule.triggers);
    const chips = triggers.length
        ? triggers.map(t => `<span class="better-img-gen-wb-tag">${escapeHtml(t)}</span>`).join('')
        : '<span class="better-img-gen-wb-tag none">none set</span>';
    const origin = character
        ? (isCharacterTest()
            // In a test the row *is* the thing under test, and the Save button in the
            // Character block above writes its strength back to her.
            ? `${escapeHtml(rule.char || 'this character')}’s own LoRA. Its strength here is hers: “Save to `
              + `${escapeHtml(rule.char || 'her')}” above writes it back. Switching the row off leaves it out of `
              + 'this attempt only.'
            : `Brought in by ${escapeHtml(rule.char || 'a character')}. Changes here apply to this image only — to keep them, edit them under 👤 Characters.`)
        : kw
            ? 'A universal trigger LoRA. Changes here apply to this image only — to keep them, edit it under ⚡ Trigger LoRAs.'
            : 'A style LoRA of this image’s config. The Save button below writes this row back.';

    return `
        <div class="better-img-gen-wb-row${rule.on ? '' : ' off'}${changed ? ' changed' : ''}" data-id="${rule.id}">
            <div class="better-img-gen-wb-row-head">
                <label class="better-img-gen-wb-stop">
                    <input type="checkbox" data-wb-field="on"${rule.on ? ' checked' : ''}>
                </label>
                ${loraThumbHtml(rule.model, 'better-img-gen-wb-thumb')}
                <span class="better-img-gen-wb-row-name" title="${escapeHtml(rule.model)}"
                      ${character && rule.char ? '' : `data-model="${escapeHtml(rule.model || '')}"`}>
                    ${escapeHtml(character && rule.char ? rule.char : loraName(rule.model))}
                </span>
                ${badge}
                <span class="better-img-gen-wb-stop">
                    <input type="range" data-wb-field="sm" min="${LORA_STRENGTH_MIN}" max="${LORA_STRENGTH_MAX}"
                           step="0.05" value="${loraStrength(rule.sm)}">
                </span>
                <span class="better-img-gen-wb-readout">${loraStrengthLabel(rule)}</span>
                <span class="better-img-gen-wb-caret">▶</span>
            </div>
            <div class="better-img-gen-wb-row-body">
                <div class="better-img-gen-field">
                    <label>Where this row comes from</label>
                    <div class="better-img-gen-field-hint">${origin}</div>
                </div>
                ${character ? `
                <div class="better-img-gen-field">
                    <label>LoRA file</label>
                    <div class="better-img-gen-wb-readonly">${escapeHtml(loraName(rule.model))}</div>
                </div>
                <div class="better-img-gen-field">
                    <label>Keyword</label>
                    <div class="better-img-gen-wb-readonly">${rule.keyword
                        ? `Already in the prompt, with ${escapeHtml(rule.char)}’s tags: <b>${escapeHtml(rule.keyword)}</b>`
                        : 'This LoRA needs no keyword.'}</div>
                    <div class="better-img-gen-field-hint">${isCharacterTest()
                        ? 'Edit it in the Character block above, where it belongs to her rather than to this attempt.'
                        : 'Edit it in the prompt box above, where it actually sits. Switching this row off drops '
                          + 'the LoRA from this image only.'}
                    </div>
                </div>` : ''}
                <div class="better-img-gen-field"${kw ? '' : ' hidden'}>
                    <label>Trigger keywords</label>
                    <input type="text" class="better-img-gen-input" data-wb-field="keywords"
                           value="${escapeHtml(rule.keywords)}" placeholder="moonlit, night">
                </div>
                <label class="better-img-gen-wb-check">
                    <input type="checkbox" data-wb-field="linked"${rule.linked ? ' checked' : ''}>
                    One strength for model and CLIP
                </label>
                <div class="better-img-gen-field"${rule.linked ? ' hidden' : ''}>
                    <label>CLIP strength</label>
                    <input type="number" class="better-img-gen-input" data-wb-field="sc"
                           min="${LORA_STRENGTH_MIN}" max="${LORA_STRENGTH_MAX}" step="0.05" value="${loraClipStrength(rule)}">
                </div>
                <div class="better-img-gen-field"${character ? ' hidden' : ''}>
                    <label>Activation tags</label>
                    <div class="better-img-gen-wb-tags">
                        ${chips}
                        <button class="better-img-gen-btn better-img-gen-btn-small" data-wb-act="pick">Pick from file…</button>
                    </div>
                </div>
                <div class="better-img-gen-wb-rowacts">
                    <button class="better-img-gen-btn better-img-gen-btn-small" data-wb-act="up"${i === 0 ? ' disabled' : ''}>↑ earlier</button>
                    <button class="better-img-gen-btn better-img-gen-btn-small" data-wb-act="down"${i === len - 1 ? ' disabled' : ''}>↓ later</button>
                    <span class="better-img-gen-field-hint">within ${escapeHtml(wbSectionOf(rule).name)}</span>
                    <span class="better-img-gen-wb-spacer"></span>
                    <button class="better-img-gen-btn better-img-gen-btn-small better-img-gen-btn-danger" data-wb-act="remove">✕ Remove</button>
                </div>
            </div>
        </div>
    `;
}

// ── The Character block, shown only by a test ────────────

/** The one character row in a test's stack, or null when her LoRA is not in it. */
function testCharRow() {
    return workbench.session.draft.stack.find(r => wbOrigin(r) === 'character') || null;
}

/**
 * What the screen holds for her that the store does not, as a list of names
 * for the Save button to report. Strength counts: it is hers, not this
 * attempt's, so a test that tuned it and did not save it has unsaved work.
 */
function testCharChanges() {
    const stored = getCharacter(workbench.char.name);
    const { work } = workbench.char;
    const row = testCharRow();
    const out = [];
    if (work.tags !== stored.tags) out.push('tags');
    if (work.keyword !== stored.keyword) out.push('keyword');
    if (row && (loraStrength(row.sm) !== loraStrength(stored.sm)
        || loraClipStrength(row) !== loraClipStrength(stored)
        || !!row.linked !== !!stored.linked)) out.push('strength');
    return out;
}

/** The two fields a test edits, and everything that says what they will do. */
function workbenchCharBlock() {
    const { name, work } = workbench.char;
    const config = workbenchConfig();
    const record = testCharacterRecord();
    const applies = characterLoraApplies(record, config?.baseModel);
    const badge = !record.model
        ? '<span class="better-img-gen-wb-badge">tags only</span>'
        : applies
            ? '<span class="better-img-gen-wb-badge character">LoRA loads here</span>'
            : '<span class="better-img-gen-wb-badge never">LoRA cannot load</span>';

    const lorabar = !record.model
        ? `No character LoRA. <span class="better-img-gen-wb-spacer"></span>`
          + '<span class="better-img-gen-field-hint">Add one on her card under 👤 Characters.</span>'
        : `LoRA <b>${escapeHtml(loraName(record.model))}</b>`
          + ` · trained for <b>${escapeHtml(record.bases.length
              ? record.bases.map(baseModelLabel).join(', ') : 'nothing ticked')}</b>`
          + '<span class="better-img-gen-wb-spacer"></span>'
          + (applies
              ? '<span class="better-img-gen-field-hint">Tune its strength on her row in the stack below.</span>'
              : '<span class="better-img-gen-field-hint warn">Not chained for this config.</span>');

    return `
        <div class="better-img-gen-wb-block-head">
            <h3>Character — <span class="better-img-gen-wb-who">${escapeHtml(name)}</span></h3>
            <span class="better-img-gen-wb-spacer"></span>
            ${badge}
        </div>
        <p class="better-img-gen-wb-char-sub">
            What replaces <code>[[${escapeHtml(name)}]]</code> in the prompt above. Everything here is hers,
            not this image’s — Save writes it to 👤 Characters, for every config.
        </p>
        <div class="better-img-gen-field">
            <label>SD tags</label>
            <textarea class="better-img-gen-textarea" id="bimg-wb-char-tags" rows="4"
                      placeholder="Enter SD tags (comma-separated)...">${escapeHtml(work.tags)}</textarea>
        </div>
        <div class="better-img-gen-field">
            <label>Keyword</label>
            <input type="text" class="better-img-gen-input" id="bimg-wb-char-keyword"
                   value="${escapeHtml(work.keyword)}" placeholder="the token this LoRA answers to"
                   ${record.model ? '' : 'disabled'}>
            <div class="better-img-gen-field-hint">
                Goes in front of her tags rather than at the front of the prompt, so in an image of several
                people it stays with her. Leave it empty for a LoRA that needs none.
            </div>
        </div>
        <div class="better-img-gen-wb-derived" id="bimg-wb-char-derived"></div>
        <div class="better-img-gen-wb-lorabar" id="bimg-wb-char-lorabar">${lorabar}</div>
        <div class="better-img-gen-wb-saverow">
            <button class="better-img-gen-btn better-img-gen-btn-small better-img-gen-btn-char"
                    id="bimg-wb-char-save">👤 Save to ${escapeHtml(name)}</button>
            <span class="better-img-gen-wb-dirty clean" id="bimg-wb-char-dirty"></span>
        </div>
    `;
}

/** The parts of the Character block that move as she is typed into. */
function refreshTestCharacter() {
    const { name } = workbench.char;
    const { substitution, stored } = testResolution();
    const record = testCharacterRecord();
    const applies = characterLoraApplies(record, workbenchConfig()?.baseModel);

    document.getElementById('bimg-wb-char-derived').innerHTML =
        `<b>[[${escapeHtml(name)}]] becomes:</b> ${stored
            ? escapeHtml(substitution)
            : `<span class="missing">${escapeHtml(substitution)}</span>`}`
        + `<div class="better-img-gen-field-hint">${!stored
            ? 'Nothing is stored for her, so the bare name goes to ComfyUI — exactly what a chat asking '
              + 'for her gets today.'
            : applies
                ? 'Keyword first, then tags, so the keyword rides with her.'
                : record.model
                    ? 'Her keyword is left out: a keyword with no LoRA behind it is a stray token.'
                    : 'No LoRA, so no keyword — the tags carry her on their own.'}</div>`;

    const changes = testCharChanges();
    const dirty = document.getElementById('bimg-wb-char-dirty');
    dirty.classList.toggle('clean', changes.length === 0);
    dirty.textContent = changes.length
        ? `● ${changes.join(', ')} changed, not stored yet`
        : `Matches what is stored for ${name}`;
}

/**
 * Write the screen's tags, keyword and strength back to the character.
 *
 * Live, with no confirm: the Characters panel this was opened from saves the
 * same fields the same way, and a test that could not keep what it found
 * would be a worse tool than the panel.
 */
function workbenchSaveCharacter() {
    if (!isCharacterTest()) return;
    const { name, work } = workbench.char;
    const changes = testCharChanges();
    if (!changes.length) {
        toastr.info(`Nothing here differs from what is stored for ${name}.`);
        return;
    }

    const row = testCharRow();
    const patch = { tags: work.tags, keyword: work.keyword };
    if (row) {
        patch.sm = loraStrength(row.sm);
        patch.sc = loraClipStrength(row);
        patch.linked = !!row.linked;
    }
    saveCharacter(name, { ...patch, ...linkPatchForNew(name) });

    // The panel behind this screen is showing the old values in its own card.
    refreshCharactersPanel();
    renderWorkbench();
    toastr.success(`Saved to ${name}: ${changes.join(', ')}.`);
}

/**
 * The config this screen runs through: the one recorded on the image, falling
 * back to the active one.
 *
 * A character test is the exception. It was opened from inside the settings
 * modal, which is holding a draft of the very config being tested, so the
 * draft is what the test must read — and what its Save button writes back to,
 * since a write past the draft would be overwritten the moment the modal saved.
 */
function workbenchConfig() {
    if (isCharacterTest() && configDraft?.id === workbench.configId) return configDraft;
    return configById(workbench?.configId) || savedActiveConfig();
}

function renderWorkbench() {
    if (!workbench) return;
    const { session } = workbench;
    const draft = session.draft;
    const attempt = currentAttempt(session);
    const saved = workbenchConfig()?.loraRules || [];
    const changed = changedRuleIds(draft.stack, saved);
    // What the rows actually match against. In a test that is the scene with
    // her tags already in it, not the scene with her name in it.
    const prompt = workbenchPrompt();

    // The Character block, and the wording the prompt box needs beside it.
    const charEl = document.getElementById('bimg-wb-char');
    charEl.hidden = !isCharacterTest();
    if (isCharacterTest()) charEl.innerHTML = workbenchCharBlock();
    document.getElementById('bimg-wb-prompt-head').textContent =
        isCharacterTest() ? 'Test prompt' : 'Prompt';
    document.getElementById('bimg-wb-scene-reset').hidden = !isCharacterTest();
    const sceneHint = document.getElementById('bimg-wb-scene-hint');
    sceneHint.hidden = !isCharacterTest();
    if (isCharacterTest()) {
        sceneHint.innerHTML = `<code>[[${escapeHtml(workbench.char.name)}]]</code> is replaced by the block `
            + 'below, by the same pass a real generation uses. The scene around it is yours to change for '
            + 'this sitting and is not stored.';
    }

    // Image and caption
    const viewer = document.getElementById('bimg-wb-viewer');
    viewer.classList.toggle('busy', workbench.busy);
    viewer.innerHTML = attempt
        ? `<img class="better-img-gen-wb-img" src="${escapeHtml(attempt.url)}" alt="">`
        : '';

    // A test's attempt records both the scene and what it resolved to; the
    // rows fired against the latter.
    const applied = selectActiveLoras(attempt?.stack || [], attempt?.resolved ?? attempt?.basePrompt ?? '').length;
    document.getElementById('bimg-wb-caption').innerHTML = attempt
        ? `<span class="better-img-gen-wb-pill">attempt ${attempt.n}</span>`
          + `<span>seed <b>${attempt.seed >= 0 ? attempt.seed : 'unknown'}</b></span>`
          + (attempt.width && attempt.height ? `<span>${attempt.width} × ${attempt.height}</span>` : '')
          + `<span><b>${applied}</b> LoRA${applied === 1 ? '' : 's'} applied</span>`
          + (attempt.existing ? '<span class="better-img-gen-wb-pill">already in the chat</span>' : '')
        : '';

    // Filmstrip
    const held = session.attempts.filter(a => !a.existing).length;
    document.getElementById('bimg-wb-strip-label').textContent = held
        ? `Attempts · ${held} held here, ${isCharacterTest() ? 'written nowhere' : 'none in the chat yet'}`
        : 'Attempts';
    document.getElementById('bimg-wb-strip').innerHTML = session.attempts.map((a, i) => `
        <div class="better-img-gen-wb-thumb${i === session.current ? ' on' : ''}" data-i="${i}"
             title="seed ${a.seed}">
            <img src="${escapeHtml(a.url)}" alt="">
            <span class="better-img-gen-wb-thumb-n">#${a.n}</span>
        </div>`).join('');

    // Seed
    document.getElementById('bimg-wb-seed').value = draft.seed;
    const lock = document.getElementById('bimg-wb-seed-lock');
    lock.textContent = draft.locked ? '🔒 Locked' : '🔓 Reroll each time';
    lock.classList.toggle('better-img-gen-btn-primary', draft.locked);
    document.getElementById('bimg-wb-seed-hint').textContent = draft.locked
        ? 'Held between attempts, so a difference you see is your edit and not new noise.'
        : 'A new seed is rolled on every Regenerate — composition changes as well as style.';

    // Stack. Rebuilt only here: every handler that can fire while the user is
    // typing or dragging goes through refreshWorkbenchState instead, which
    // patches the rows in place rather than replacing the element under them.
    const open = new Set([...document.querySelectorAll('.better-img-gen-wb-row.open')].map(el => el.dataset.id));
    document.getElementById('bimg-wb-stack').innerHTML = draft.stack.length
        ? WB_SECTIONS.map((section) => {
            const rows = wbRowsOf(draft.stack, section.key);
            const live = rows.filter(r => selectActiveLoras([r], prompt).length > 0).length;
            return `
                <div class="better-img-gen-wb-sect ${section.key}" data-sect="${section.key}">
                    <div class="better-img-gen-wb-sect-head">
                        <span class="better-img-gen-wb-sect-name">${section.name}</span>
                        <span class="better-img-gen-wb-sect-count">${rows.length
                            ? `${rows.length} row${rows.length === 1 ? '' : 's'} · ${live} applying`
                            : 'none'}</span>
                    </div>
                    <p class="better-img-gen-wb-sect-note">${wbSectionNote(section)}</p>
                    ${rows.length
                        ? rows.map((rule, i) =>
                            workbenchRow(rule, i, rows.length, prompt, changed.has(rule.id))).join('')
                        : `<div class="better-img-gen-wb-sect-empty">${wbSectionEmpty(section)}</div>`}
                </div>`;
        }).join('')
        : '<p class="better-img-gen-field-hint">This stack is empty. Press + Add to put a LoRA in it.</p>';
    open.forEach(id => {
        document.querySelector(`.better-img-gen-wb-row[data-id="${id}"]`)?.classList.add('open');
    });
    hydrateLoraThumbs(document.getElementById('bimg-wb-stack'));
    applyWorkbenchFilter();

    // Notice for an image we have no record for
    const notice = document.getElementById('bimg-wb-notice');
    notice.hidden = workbench.recorded;
    if (!workbench.recorded) {
        notice.textContent = 'This image was generated before LoRA stacks were recorded, so there is nothing '
            + 'to restore. The active config’s current stack is shown instead, and the prompt above still '
            + 'has its original activation tags in it — regenerating may not reproduce the image.';
    }

    document.getElementById('bimg-wb-regen').disabled = workbench.busy;
    const acceptable = attempt && !attempt.existing && !workbench.busy;
    const acceptBtn = document.getElementById('bimg-wb-accept');
    // A test has no message to accept into, and a test image is not something
    // to keep: its job was to tell you whether the tags are right.
    acceptBtn.hidden = isCharacterTest();
    acceptBtn.disabled = !acceptable;
    acceptBtn.title = attempt?.existing
        ? 'This is the image already in the chat. Regenerate to make something to accept.'
        : 'Add this attempt to the chat message and close';
    document.getElementById('bimg-wb-cancel').textContent = isCharacterTest() ? 'Close' : 'Cancel';

    refreshWorkbenchState();
}

/**
 * Everything that changes as the user types or drags, patched in place.
 *
 * Rebuilding the stack's HTML here would pull the focused input or the
 * half-dragged slider out from under them, so each row's live parts — its
 * badge, strength readout and off/changed classes — are updated on the
 * elements that are already there.
 */
function refreshWorkbenchState() {
    if (!workbench) return;
    const draft = workbench.session.draft;
    const config = workbenchConfig();
    const saved = config?.loraRules || [];
    const changed = changedRuleIds(draft.stack, saved);

    // What the stack contributes to the prompt, as it currently reads. In a
    // test the character block is live too, so it is refreshed from the same
    // keystroke that refreshes everything downstream of it.
    if (isCharacterTest()) refreshTestCharacter();
    const prompt = workbenchPrompt();
    const active = selectActiveLoras(draft.stack, prompt);
    const added = pendingLoraTriggers(prompt, active);
    const finalPrompt = applyLoraTriggers(prompt, active);
    document.getElementById('bimg-wb-derived').innerHTML =
        `<b>Sent to ComfyUI:</b> ${escapeHtml(finalPrompt.replace(/\s+/g, ' ').trim().slice(0, 220))}`
        + `<div class="better-img-gen-field-hint">${added.length
            ? `${added.length} activation tag${added.length === 1 ? '' : 's'} prepended by the active rows.`
            : 'No activation tags to add from the active rows.'
        } ${isCharacterTest()
            ? 'The config’s style prefix is already in the line above; its negative prompt is not shown.'
            : 'Style prefix and negative prompt come from the config.'}</div>`;

    const summary = stackSummary(draft.stack, prompt);
    document.getElementById('bimg-wb-summary').innerHTML =
        `<b>${summary.active}</b> of ${summary.total} applying to this prompt · `
        + WB_SECTIONS.map(s => `${wbRowsOf(draft.stack, s.key).length} ${s.name.toLowerCase()}`).join(' · ')
        + (changed.size
            ? ` · <b>${changed.size}</b> style row${changed.size === 1 ? '' : 's'} differ from `
              + `${isCharacterTest() ? 'the config draft' : 'the saved config'}`
            : '');

    for (const rule of draft.stack) {
        const row = document.querySelector(`.better-img-gen-wb-row[data-id="${rule.id}"]`);
        if (!row) continue;
        row.classList.toggle('off', !rule.on);
        row.classList.toggle('changed', changed.has(rule.id));
        row.querySelector('.better-img-gen-wb-readout').textContent = loraStrengthLabel(rule);

        // A character row's badge names where the row came from and never
        // changes, so it is left exactly as the row was rendered. Rewriting it
        // here would relabel it 'always' on the first refresh after a render.
        if (wbOrigin(rule) === 'character') continue;
        const badge = row.querySelector('.better-img-gen-wb-badge');
        const kw = isTriggerRow(rule);
        const firing = selectActiveLoras([rule], prompt).length > 0;
        badge.textContent = !kw ? 'always' : (firing ? 'firing' : 'triggered');
        badge.classList.toggle('triggered', kw && !firing);
        badge.classList.toggle('firing', kw && firing);
    }

    const dirty = document.getElementById('bimg-wb-dirty');
    const differs = stackDiffers(draft.stack, saved);
    dirty.classList.toggle('clean', !differs);
    // A test is reading the draft the settings modal is holding, so what it
    // differs from is that draft, and what it writes to is that draft.
    const where = isCharacterTest()
        ? `the "${config?.name || 'config'}" draft`
        : `"${config?.name || 'the config'}"`;
    dirty.textContent = differs
        ? `● style LoRAs differ from ${where}`
        : `Style LoRAs match ${where}`;
    // The button names the config recorded on the image, not whatever is
    // active: a stack tuned here belongs where the image came from.
    document.getElementById('bimg-wb-save-stack').textContent = isCharacterTest()
        ? `Apply style LoRAs to ${where}…`
        : `Save style LoRAs to "${config?.name || 'config'}"…`;
}

/** Hide the rows whose LoRA does not match what is typed in the filter box. */
function applyWorkbenchFilter() {
    const filter = String(document.getElementById('bimg-wb-filter')?.value || '').trim().toLowerCase();
    const stack = workbench?.session.draft.stack || [];
    let shown = 0;
    for (const rule of stack) {
        const row = document.querySelector(`.better-img-gen-wb-row[data-id="${rule.id}"]`);
        if (!row) continue;
        const hit = !filter || loraMatchesText(rule.model, getStoredSettings().loraLabels, filter);
        row.hidden = !hit;
        if (hit) shown++;
    }
    // A heading above nothing reads as a section that lost its rows, so a
    // section the filter has emptied goes with them.
    for (const section of document.querySelectorAll('.better-img-gen-wb-sect')) {
        const rows = [...section.querySelectorAll('.better-img-gen-wb-row')];
        section.hidden = !!filter && rows.length > 0 && rows.every(row => row.hidden);
    }
    const empty = document.getElementById('bimg-wb-no-match');
    if (empty) empty.hidden = shown > 0 || stack.length === 0;
}

function wireWorkbench($el) {
    const draft = () => workbench.session.draft;
    const ruleOf = (el) => draft().stack.find(r => r.id === el.closest('.better-img-gen-wb-row').dataset.id);

    $el.on('click', '.better-img-gen-wb-row', function (event) {
        const target = event.target;
        const act = target.dataset?.wbAct;
        const rule = ruleOf(target);
        const i = draft().stack.indexOf(rule);

        if (act === 'up' || act === 'down') {
            // Within its own section only. Style, then triggered, then
            // character is the order the LoRAs are chained in, and that is the
            // pipeline's to decide, not the user's.
            const stack = draft().stack;
            const peers = wbRowsOf(stack, wbOrigin(rule));
            const peer = peers[peers.indexOf(rule) + (act === 'up' ? -1 : 1)];
            if (!peer) return;
            const j = stack.indexOf(peer);
            [stack[i], stack[j]] = [stack[j], stack[i]];
        } else if (act === 'remove') {
            draft().stack.splice(i, 1);
        } else if (act === 'pick') {
            askLoraTriggers(rule.model, splitLoraList(rule.triggers)).then(chosen => {
                if (chosen === null) return;
                rule.triggers = chosen.join(', ');
                renderWorkbench();
            });
            return;
        } else if (target.closest('.better-img-gen-wb-row-head')
            && !target.closest('.better-img-gen-wb-stop')) {
            // Only the header folds the row. A click on a control inside the
            // body — the keywords box especially — must not close it.
            this.classList.toggle('open');
            return;
        } else {
            return;
        }
        renderWorkbench();
    });

    // In-place updates only: a full render would replace the slider mid-drag
    // and take the focus out of the keywords box after the first character.
    $el.on('input change', '.better-img-gen-wb-row [data-wb-field]', function () {
        const rule = ruleOf(this);
        const field = this.dataset.wbField;
        const row = this.closest('.better-img-gen-wb-row');

        if (field === 'on' || field === 'linked') {
            rule[field] = this.checked;
        } else if (field === 'keywords') {
            rule.keywords = this.value;
        } else {
            rule[field] = Math.min(LORA_STRENGTH_MAX, Math.max(LORA_STRENGTH_MIN, loraStrength(this.value)));
        }

        if (rule.linked) {
            rule.sc = loraStrength(rule.sm);
            const clip = row.querySelector('[data-wb-field="sc"]');
            if (clip && document.activeElement !== clip) clip.value = rule.sc;
        }
        if (field === 'linked') {
            // The CLIP field is the only part of a row that appears and
            // disappears, so it is worth patching rather than re-rendering.
            row.querySelector('[data-wb-field="sc"]')?.closest('.better-img-gen-field')
                ?.toggleAttribute('hidden', rule.linked);
        }
        refreshWorkbenchState();
    });

    $el.on('input', '#bimg-wb-prompt', function () {
        draft().basePrompt = this.value;
        refreshWorkbenchState();
    });
    $el.on('input', '#bimg-wb-filter', applyWorkbenchFilter);
    $el.on('input', '#bimg-wb-seed', function () {
        const n = parseInt(this.value, 10);
        draft().seed = Number.isFinite(n) ? n : -1;
    });
    $el.on('click', '#bimg-wb-seed-lock', () => { draft().locked = !draft().locked; renderWorkbench(); });
    $el.on('click', '#bimg-wb-seed-roll', () => {
        draft().seed = Math.floor(Math.random() * 2147483647);
        renderWorkbench();
    });
    $el.on('click', '#bimg-wb-collapse', () => {
        $el.find('.better-img-gen-wb-row.open').removeClass('open');
    });

    $el.on('click', '#bimg-wb-add', async () => {
        const have = new Set(draft().stack.map(r => r.model).filter(Boolean));
        const files = await askLoraFiles(have, 'Add LoRAs to this image');
        // Added here, it is a style row: saving to the config is the only way
        // to keep it, and that writes style rows (Q28).
        // After the last style row rather than at the end, so the sections
        // stay in chain order and the new row is where Save will look for it.
        const style = wbRowsOf(draft().stack, 'style');
        const at = style.length ? draft().stack.indexOf(style[style.length - 1]) + 1 : 0;
        draft().stack.splice(at, 0, ...files.map(model => (
            { ...createStyleRule({ model }), origin: 'style', keywords: '' })));
        if (files.length) renderWorkbench();
    });

    $el.on('click', '.better-img-gen-wb-thumb', function () {
        if (workbench.busy) return;
        selectAttempt(workbench.session, Number(this.dataset.i));
        document.getElementById('bimg-wb-prompt').value = draft().basePrompt;
        renderWorkbench();
    });

    // The two fields of the Character block belong to her, not to this
    // attempt, so they are held apart from the draft until Save.
    $el.on('input', '#bimg-wb-char-tags', function () {
        workbench.char.work.tags = this.value;
        refreshWorkbenchState();
    });
    $el.on('input', '#bimg-wb-char-keyword', function () {
        workbench.char.work.keyword = this.value;
        // Her row shows the keyword that went into the prompt, so it follows.
        const row = testCharRow();
        if (row) row.keyword = this.value;
        refreshWorkbenchState();
    });
    $el.on('click', '#bimg-wb-char-save', workbenchSaveCharacter);
    $el.on('click', '#bimg-wb-scene-reset', () => {
        draft().basePrompt = buildCharacterTestScene(workbench.char.name);
        document.getElementById('bimg-wb-prompt').value = draft().basePrompt;
        renderWorkbench();
    });

    $el.on('click', '#bimg-wb-regen', workbenchRegenerate);
    $el.on('click', '#bimg-wb-accept', workbenchAccept);
    $el.on('click', '#bimg-wb-save-stack', workbenchSaveStack);
    $el.on('click', '#bimg-wb-cancel', () => workbench.$el.dialog('close'));

    // Ctrl+Enter from anywhere in the screen is the fast path round the loop.
    $el.on('keydown', (event) => {
        if (event.ctrlKey && event.key === 'Enter') {
            event.preventDefault();
            workbenchRegenerate();
        }
    });

    document.getElementById('bimg-wb-prompt').value = workbench.session.draft.basePrompt;
}

async function workbenchRegenerate() {
    if (!workbench || workbench.busy) return;
    if (isGenerationRunning) {
        toastr.warning('A generation is already in progress.');
        return;
    }
    // The image's own config: its workflow, model and size, not the active
    // config's, which may be set up for something else entirely. For a test,
    // the draft on screen rather than what was last saved.
    const s = workbenchSettings();
    if (!s.comfyuiUrl) {
        toastr.error('Please configure the ComfyUI URL in settings first.');
        return;
    }

    const draft = workbench.session.draft;
    workbench.busy = true;
    isGenerationRunning = true;
    renderWorkbench();

    try {
        const seed = nextSeed(draft.seed, draft.locked);
        const result = await renderPromptToImage(workbenchPrompt(), s, {
            loraRules: draft.stack,
            configId: workbench.configId,
            seed,
            store: false,
        });
        draft.seed = result.seed;
        addAttempt(workbench.session, {
            url: result.url,
            blob: result.blob,
            // A test's prompt box holds the scene, so that is what going back
            // to this attempt should put back in it. What it resolved to is
            // kept beside it, because that is what the rows fired against.
            basePrompt: isCharacterTest() ? draft.basePrompt : result.basePrompt,
            resolved: result.basePrompt,
            prompt: result.prompt,
            seed: result.seed,
            stack: draft.stack.map(r => ({ ...r })),
            width: result.width,
            height: result.height,
            negative: result.negative,
        });
    } catch (err) {
        toastr.error('Generation failed: ' + err.message);
        console.error('[BetterImgGen]', err);
    } finally {
        workbench.busy = false;
        isGenerationRunning = false;
        renderWorkbench();
    }
}

/**
 * Put the attempt on screen into the chat message the workbench was opened
 * from, as the newest image of its gallery. Only now is it written to
 * SillyTavern's image store.
 */
async function workbenchAccept() {
    // A test has no message behind it to accept into.
    if (!workbench || workbench.busy || isCharacterTest()) return;
    const attempt = currentAttempt(workbench.session);
    if (!attempt || attempt.existing) return;

    const context = getContext();
    const message = context?.chat?.[workbench.messageId];
    if (!message?.extra?.media) {
        toastr.error('That message is no longer in the chat.');
        return;
    }

    workbench.busy = true;
    renderWorkbench();
    try {
        const url = await saveImageToStorage(attempt.blob);
        message.extra.media.push(buildMediaAttachment({
            url,
            prompt: attempt.prompt,
            basePrompt: attempt.basePrompt,
            rules: attempt.stack,
            configId: workbench.configId,
            seed: attempt.seed,
            negative: attempt.negative,
            width: attempt.width,
            height: attempt.height,
        }));
        message.extra.media_index = message.extra.media.length - 1;
        message.extra.inline_image = false;

        const element = $(`#chat .mes[mesid="${workbench.messageId}"]`);
        context.appendMediaToMessage(message, element, SCROLL_BEHAVIOR_KEEP);
        await context.saveChat();

        generationHistory.push({
            imagePath: url,
            prompt: attempt.prompt,
            seed: attempt.seed,
            timestamp: Date.now(),
        });

        const discarded = workbench.session.attempts.filter(a => !a.existing).length - 1;
        workbench.$el.dialog('close');
        toastr.success(discarded > 0
            ? `Image added to the chat. ${discarded} other attempt${discarded === 1 ? '' : 's'} discarded.`
            : 'Image added to the chat.');
    } catch (err) {
        toastr.error('Could not save the image: ' + err.message);
        console.error('[BetterImgGen]', err);
        workbench.busy = false;
        renderWorkbench();
    }
}

/**
 * Write the stack on screen over the active config's.
 *
 * This is the one place outside the settings modal that commits a config
 * change, so it is deliberately loud: it states what is replaced and that
 * Revert cannot bring the old stack back. It is refused while the settings
 * modal is open, because that modal is holding its own draft of the same
 * config and would write it back over this on Save.
 */
function workbenchSaveStack() {
    if (!workbench) return;
    // Where the image came from, not what happens to be active.
    const config = workbenchConfig();
    if (!config) return;
    // A character test was opened from inside that modal and is reading its
    // draft, so it writes to the draft instead of being refused by it.
    const toDraft = config === configDraft;
    if (settingsModal && !toDraft) {
        toastr.warning('Close the settings modal first — it is holding its own copy of this config.');
        return;
    }

    const stack = workbench.session.draft.stack;
    // Q28: only the style rows are the config's to be written. The trigger
    // rows in this stack are universal — one image must not be able to retune
    // a LoRA that every other config is using.
    const style = styleRowsOf(stack);
    const triggers = stack.length - style.length;
    if (!stackDiffers(stack, config.loraRules || [])) {
        toastr.info('The style LoRAs here already match the config — nothing to save.');
        return;
    }

    const changed = changedRuleIds(stack, config.loraRules || []).size;
    const removed = removedFromConfig(stack, config.loraRules || []).length;
    const parts = [];
    if (changed) parts.push(`${changed} changed or added`);
    if (removed) parts.push(`${removed} removed`);

    const ok = confirm(
        `Replace the style LoRAs of "${config.name}" with the ${style.length} row`
        + `${style.length === 1 ? '' : 's'} in this screen?`
        + (parts.length ? `\n\n${parts.join(', ')}.` : '')
        + (triggers
            ? `\n\nThe ${triggers} trigger LoRA${triggers === 1 ? '' : 's'} in this stack stay as they are: `
              + 'they are universal, so anything changed on them applies to this image only.'
            : '')
        + (toDraft
            ? '\n\nThis goes into the draft the settings modal is holding, not to disk: Save there commits '
              + 'it and Revert throws it away, as usual.'
            : '\n\nThis writes straight to the saved config. Revert in the settings modal will not bring '
              + 'the old stack back.'),
    );
    if (!ok) return;

    // A style row carries nothing the workbench cannot see, so it is written
    // whole. `origin` and `keywords` belong to the stack, not to the config's
    // own shape, and are dropped on the way back in.
    config.loraRules = style.map(({ origin, keywords, ...rule }) => rule);
    if (toDraft) {
        // The panel behind this screen is showing the rows as they were, and
        // the modal does not yet know it has something to save.
        setPanelHtml('lora', buildLoraPanel(configDraft));
        updateDraftState();
    } else {
        saveSettings();
    }
    renderWorkbench();
    toastr.success(toDraft
        ? `Style LoRAs applied to the "${config.name}" draft. Save the modal to keep them.`
        : `Style LoRAs saved to "${config.name}".`);
}

// ── The Edit button on an image in the chat ───────────────

/**
 * Where to hang the button on one of our messages. The host wraps each image
 * in `.mes_img_container`; falling back to whatever holds the `img` keeps the
 * button working on a host that has restyled that.
 */
function imageBoxesOf(mes) {
    const boxes = [...mes.querySelectorAll('.mes_img_container')];
    if (boxes.length) return boxes;
    return [...mes.querySelectorAll('img.mes_img')].map(img => img.parentElement).filter(Boolean);
}

/** Put an Edit button on every image of ours in the chat that lacks one. */
function decorateImageMessages() {
    const context = getContext();
    if (!context?.chat) return;

    for (const mes of document.querySelectorAll('#chat .mes')) {
        const id = Number(mes.getAttribute('mesid'));
        if (!Number.isInteger(id)) continue;
        if (context.chat[id]?.extra?.[BETTERIMGGEN_MESSAGE_FLAG] !== true) continue;

        for (const box of imageBoxesOf(mes)) {
            if (box.querySelector(`.${EDIT_BUTTON_CLASS}`)) continue;
            box.classList.add('better-img-gen-img-box');
            const button = document.createElement('div');
            button.className = `${EDIT_BUTTON_CLASS} fa-solid fa-sliders`;
            button.title = 'Edit this image — prompt, LoRAs and seed';
            box.appendChild(button);
        }
    }
}

/**
 * Keep the buttons on as the chat re-renders. The host rebuilds message DOM on
 * swipes, edits, chat switches and lazy loads, and emits no one event that
 * covers them all, so watch the chat instead of guessing at hooks.
 *
 * Our own insertions trigger the observer, but `decorateImageMessages` only
 * adds a button where there is none, so the extra pass it schedules finds
 * nothing to do and the loop stops there.
 */
function watchChatForImages() {
    const chat = document.getElementById('chat');
    if (!chat) {
        console.warn('[BetterImgGen] No #chat element — the Edit button on images is unavailable.');
        return;
    }
    let queued = false;
    const observer = new MutationObserver(() => {
        if (queued) return;
        queued = true;
        requestAnimationFrame(() => {
            queued = false;
            decorateImageMessages();
        });
    });
    observer.observe(chat, { childList: true, subtree: true });
    decorateImageMessages();
}

// ── Generation Orchestrator ───────────────────────────────

let generationHistory = [];

/**
 * Run one mode of the active config end to end. This is the single generation
 * function (Q17): the generate dialog is its only caller. It
 * reads the saved config, never an unsaved draft.
 *
 * @param {string} modeId Stable id of a mode in the active config.
 * @param {{characterName?: string, freeText?: string}} inputs What the mode asked the user for.
 */
async function generateImage(modeId, inputs = {}, configId = null) {
    if (isGenerationRunning) {
        toastr.warning('A generation is already in progress.');
        return;
    }

    // The config the dialog resolved — a card's link, or the active one. Every
    // per-config value below is read through this view, so a linked config
    // brings its own workflow, model and LoRA stack with it.
    const config = configById(configId) || savedActiveConfig();
    const s = settingsFor(config?.id);
    if (!s.comfyuiUrl) {
        toastr.error('Please configure the ComfyUI URL in settings first.');
        return;
    }

    const mode = config?.modes.find(m => m.id === modeId);
    if (!mode) {
        toastr.error(`That mode no longer exists in "${config?.name || 'this config'}".`);
        return;
    }
    const missing = missingModeInput(mode, inputs);
    if (missing) {
        toastr.warning(missing);
        return;
    }

    isGenerationRunning = true;
    toastr.info('Generating...');
    setGenStage('prompt');

    try {
        // 1. Pass 1: fill [[loras]] / [[CharacterName]] / [[prompt]], add chat
        // context if the mode uses it
        const instruction = buildModeInstruction(mode, {
            ...inputs,
            loraGuidance: buildLoraGuidance(getTriggerLoras(), config.baseModel),
        });
        const chatContext = mode.usesChatContext ? getChatContext() : '';
        const llmPrompt = buildLlmPrompt(instruction, chatContext);
        console.log(`[BetterImgGen] Config "${config.name}" (${config.dialect}), mode "${mode.name}". Full LLM prompt being sent:\n` + llmPrompt);

        // 2. Call the LLM for the image prompt
        let sdPrompt = llmPrompt ? await callLlmForPrompt(llmPrompt) : '';

        // 3. Passes 2 and 3: character tags (tags dialect only), then style prefix.
        // Done before the editor so the user sees resolved tags, not [[Name]].
        setGenStage('tags');
        const { prompt: finalPrompt, unmatched, fired } = assemblePositivePrompt(sdPrompt, {
            characters: getCharacters(),
            dialect: config.dialect,
            stylePrefix: config.stylePrefix,
            baseModel: config.baseModel,
        });
        if (unmatched.length) {
            toastr.warning(`No stored tags for ${unmatched.join(', ')}`);
        }
        // Two likenesses in one image tend to bleed into each other. Both load
        // — quietly dropping one the user set up would be worse — but they are
        // told, so a blended face is not a mystery.
        if (fired.length > 1) {
            toastr.info(`${fired.length} character LoRAs loaded (${fired.map(c => c.name).join(', ')})`
                + ' — faces may blend. Switch one off for a single attempt in the workbench.');
        }
        const characterRows = characterStackRows(fired);

        // 4. Edit prompt before generation if enabled
        if (s.editBeforeGenerate && finalPrompt) {
            const edited = await showPromptEditor(finalPrompt);
            if (edited === null) {
                toastr.info('Generation cancelled.');
                return;
            }
            sdPrompt = edited;
        } else {
            sdPrompt = finalPrompt;
        }

        // 5. Render it: LoRA matching, workflow, ComfyUI, stored image
        setGenStage('render');
        const result = await renderPromptToImage(sdPrompt, s, { configId: config?.id || null, characterRows });

        // 6. Post it to chat as a native media message
        setGenStage('post');
        await postImageToChat(result);

        // 7. Store in generation history for swiping
        generationHistory.push({
            imagePath: result.url,
            prompt: result.prompt,
            seed: result.seed,
            timestamp: Date.now(),
        });

        toastr.success('Image generated!');
    } catch (err) {
        toastr.error('Generation failed: ' + err.message);
        console.error('[BetterImgGen]', err);
    } finally {
        isGenerationRunning = false;
        setGenStage(null);
    }
}

async function showPromptEditor(prompt) {
    return new Promise((resolve) => {
        const editorHtml = `
            <div id="better-img-gen-prompt-editor" title="Edit Prompt Before Generation">
                <div style="padding:12px;">
                    <p style="color:#8a7a60;margin-bottom:8px;">Edit the generated prompt below:</p>
                    <textarea id="better-img-gen-prompt-edit-textarea"
                              style="width:100%;min-height:100px;background:#2f2a26;color:#d4c4a8;
                                     border:1px solid #5a4a3a;border-radius:3px;padding:8px;
                                     font-family:Cascadia Code,Consolas,monospace;font-size:12px;
                                     resize:vertical;box-sizing:border-box;">${escapeHtml(prompt)}</textarea>
                </div>
            </div>
        `;

        $('body').append(editorHtml);
        const dlg = $('#better-img-gen-prompt-editor').dialog({
            dialogClass: 'better-img-gen-dialog',
            width: 600,
            modal: true,
            buttons: [
                {
                    text: 'Send to ComfyUI',
                    class: 'menu-button',
                    click: function() {
                        const val = $('#better-img-gen-prompt-edit-textarea').val();
                        $(this).dialog('destroy').remove();
                        resolve(val);
                    }
                },
                {
                    text: 'Cancel',
                    class: 'menu-button',
                    click: function() {
                        $(this).dialog('destroy').remove();
                        resolve(null);
                    }
                }
            ],
            close: function() {
                $(this).dialog('destroy').remove();
                resolve(null);
            }
        });
    });
}

// ── Wand Menu (Epic 8) ──────────────────────────────────
// Extension buttons are registered directly in addToWandMenu() above.

/**
 * Dialog for generating a character's SD tags via the LLM.
 *
 * @param {string} presetName Character name to pre-fill. The characters panel
 *   passes the card's name so the user does not have to retype it; retyping was
 *   how tags ended up stored under a differently-cased key than the one
 *   [[Placeholder]] lookups use.
 */
function openTagGenerationDialog(presetName = '') {
    const dialogHtml = `
        <div id="better-img-gen-tag-dialog" title="Generate Character Tags">
            <div style="padding:12px;">
                <div class="better-img-gen-field" style="margin-bottom:12px;">
                    <label>Character Name</label>
                    <input type="text" class="better-img-gen-input" id="better-img-gen-tag-char-name"
                           placeholder="Enter character name" value="${escapeHtml(presetName || '')}">
                </div>
                <button class="better-img-gen-btn better-img-gen-btn-primary" id="better-img-gen-tag-generate-btn"
                        style="width:100%;">Generate Tags</button>
            </div>
        </div>
    `;

    $('body').append(dialogHtml);
    const dlg = $('#better-img-gen-tag-dialog').dialog({
        dialogClass: 'better-img-gen-dialog',
        width: 400,
        modal: true,
        close: function() { $(this).dialog('destroy').remove(); }
    });

    document.getElementById('better-img-gen-tag-generate-btn').addEventListener('click', async () => {
        let charName = document.getElementById('better-img-gen-tag-char-name').value.trim();
        if (!charName) {
            toastr.warning('Please enter a character name.');
            return;
        }

        try {
            const context = getContext();

            console.log('[BetterImgGen] Tag generation for char:', charName);
            console.log('[BetterImgGen] Context available:', !!context);

            const sources = collectCharacterSources(charName, context);
            console.log('[BetterImgGen] Source material length:', sources.material.length);
            console.log('[BetterImgGen] Name mentioned in sources:', sources.mentioned);

            if (!sources.mentioned) {
                // Generating anyway would hand the model a name and no subject,
                // which produces either an invented character or nothing at all.
                console.warn('[BetterImgGen] No mention of', charName, 'in the active cards, their lorebooks, or recent chat.');
                toastr.warning(
                    'Nothing in the current chat or its character cards mentions "' + charName + '". '
                    + 'Nothing was saved \u2014 check the spelling, or open the chat where they appear.',
                );
                return;
            }

            // Store under the spelling the source material uses, so the tags a
            // [[Placeholder]] resolves to line up with how the character is
            // actually written in the story.
            charName = sources.canonicalName;

            const genPrompt = getCharacterTagGenPrompt();
            const fullPrompt = genPrompt
                + '\n\nTarget character: ' + charName + '\n'
                + 'The source material below may describe several characters. Describe only '
                + charName + ', and ignore everyone else.\n\n'
                + sources.material;
            console.log('[BetterImgGen] Full prompt length:', fullPrompt.length);
            console.log('[BetterImgGen] Calling callLlmForPrompt...');
            const tags = await callLlmForPrompt(fullPrompt);
            console.log('[BetterImgGen] callLlmForPrompt returned tags length:', tags?.length ?? 0);

            const trimmedTags = (tags || '').trim();
            if (!trimmedTags) {
                // The LLM returned nothing usable. Saving here would create an
                // empty entry and still report success, which reads as "it
                // worked but there is no entry".
                console.warn('[BetterImgGen] LLM returned no tags for', charName);
                toastr.warning(`No tags returned for ${charName}. Nothing was saved — try again or check the LLM connection.`);
                return;
            }

            // A character the generator has just invented is linked to the
            // chat it was read out of — that is the card they came from.
            saveCharacter(charName, { tags: trimmedTags, ...linkPatchForNew(charName) });
            refreshCharactersPanel();
            toastr.success(`Tags generated for ${charName}`);
            dlg.dialog('close');
        } catch (err) {
            console.error('[BetterImgGen] Tag generation caught error:', err);
            toastr.error('Tag generation failed: ' + err.message);
        }
    });
}

// ── Generate Image Dialog ─────────────────────────────────

/**
 * Dialog for generating an image with one of the active config's modes (Q15).
 * Shows which config will run; switching configs happens in settings (Q16).
 * The character and prompt fields appear according to the mode's flags.
 *
 * @param {string} preselectedModeId Mode to select when the dialog opens.
 */
function showGenerateImageDialog(preselectedModeId = '') {
    // Resolved here, once, and used for the mode list as well as the
    // generation: modes belong to a config, so listing the active config's
    // modes while a linked config runs would offer modes it does not have.
    const { config, linkedCard } = resolveConfigForChat();
    const modes = config?.modes || [];
    const source = linkedCard
        ? `linked to ${escapeHtml(linkedCard.name || linkedCard.avatar)}`
        : 'active config';
    const modeOptions = modes.map(m =>
        `<option value="${escapeHtml(m.id)}"${m.id === preselectedModeId ? ' selected' : ''}>${escapeHtml(m.name)}</option>`
    ).join('');

    const dialogHtml = `
        <div id="better-img-gen-generate-dialog" title="Generate Image">
            <div style="padding:12px;">
                <div class="better-img-gen-field" style="margin-bottom:12px;">
                    <label>Config</label>
                    <div id="better-img-gen-generate-config" style="color:#d4c4a8;font-weight:bold;">
                        ${escapeHtml(config?.name || '')}
                        <span style="color:#8a7a60;font-weight:normal;">(${escapeHtml(config?.dialect || '')})</span>
                        <div style="color:${linkedCard ? '#e08a4e' : '#8a7a60'};font-weight:normal;font-size:11px;">
                            ${source}
                        </div>
                    </div>
                </div>
                <div class="better-img-gen-field" style="margin-bottom:12px;">
                    <label>Mode</label>
                    <select class="better-img-gen-select" id="better-img-gen-generate-mode">
                        ${modeOptions}
                    </select>
                </div>
                <div class="better-img-gen-field" style="margin-bottom:12px;display:none;" id="better-img-gen-char-name-field">
                    <label>Character name</label>
                    <input type="text" class="better-img-gen-input" id="better-img-gen-generate-char-name"
                           placeholder="Enter character name">
                </div>
                <div class="better-img-gen-field" style="margin-bottom:12px;display:none;" id="better-img-gen-prompt-field">
                    <label>Prompt</label>
                    <textarea class="better-img-gen-textarea" id="better-img-gen-generate-prompt" rows="3"
                              placeholder="Describe what you want the LLM to generate..."></textarea>
                </div>
                <button class="better-img-gen-btn better-img-gen-btn-primary" id="better-img-gen-generate-btn"
                        style="width:100%;">Generate Image</button>
            </div>
        </div>
    `;

    $('body').append(dialogHtml);
    const dlg = $('#better-img-gen-generate-dialog').dialog({
        dialogClass: 'better-img-gen-dialog',
        width: 450,
        modal: true,
        close: function() { $(this).dialog('destroy').remove(); }
    });

    const modeSelect = document.getElementById('better-img-gen-generate-mode');
    const selectedMode = () => modes.find(m => m.id === modeSelect.value);

    // Show the inputs the selected mode needs
    modeSelect.addEventListener('change', () => {
        const mode = selectedMode();
        document.getElementById('better-img-gen-char-name-field').style.display = mode?.needsCharacter ? 'block' : 'none';
        document.getElementById('better-img-gen-prompt-field').style.display = mode?.needsFreeText ? 'block' : 'none';
    });
    modeSelect.dispatchEvent(new Event('change'));

    document.getElementById('better-img-gen-generate-btn').addEventListener('click', async () => {
        const mode = selectedMode();
        if (!mode) {
            toastr.warning('Please select a mode.');
            return;
        }

        const inputs = {
            characterName: mode.needsCharacter ? document.getElementById('better-img-gen-generate-char-name').value : '',
            freeText: mode.needsFreeText ? document.getElementById('better-img-gen-generate-prompt').value : '',
        };
        const missing = missingModeInput(mode, inputs);
        if (missing) {
            toastr.warning(missing);
            return;
        }

        dlg.dialog('close');
        // The config resolved when this dialog opened, not whatever is active
        // by the time the button is pressed.
        await generateImage(mode.id, inputs, config?.id || null);
    });
}

// ── Settings Modal (Epic 2) ────────────────────────────────
//
// Two save regimes, made visible (Q11, option A):
//   - CONFIG panels (Generation / Modes / Style LoRAs) edit `configDraft`, a
//     working copy of the active config. Save commits it, Revert throws it
//     away, and closing the modal or switching config while it differs asks
//     first. Generation always reads the saved config.
//   - UNIVERSAL panels (Trigger LoRAs / Templates / Characters / Card Links /
//     Server) write straight to the stored settings and carry no save
//     controls.
// The modal is rebuilt on every open, so a draft never outlives it.

const MODAL_ID = 'better-img-gen-modal';
const CONFIG_PANELS = ['generation', 'modes', 'lora'];
const UNIVERSAL_PANELS = ['triggers', 'templates', 'characters', 'links', 'server'];

let settingsModal = null;
let configDraft = null;

function savedActiveConfig() {
    return getActiveConfig(getStoredSettings());
}

function draftIsDirty() {
    return !!configDraft && isDirty(configDraft, savedActiveConfig());
}

/** True when there is no unsaved draft to lose, or the user agrees to lose it. */
function confirmDiscardDraft() {
    if (!draftIsDirty()) return true;
    return confirm(`Discard unsaved changes to "${savedActiveConfig().name}"?`);
}

function openSettingsModal() {
    if (settingsModal) {
        settingsModal.dialog('moveToTop');
        return;
    }
    configDraft = createDraft(savedActiveConfig());

    const sidebarItem = (panel, icon, label, active = false) => `
        <div class="better-img-gen-sidebar-item${active ? ' active' : ''}" data-panel="${panel}">
            <span class="better-img-gen-sidebar-icon">${icon}</span>
            <span>${label}</span>
        </div>`;
    const panels = [...CONFIG_PANELS, ...UNIVERSAL_PANELS].map((panel, i) =>
        `<div class="better-img-gen-panel${i ? ' hidden' : ''}" id="better-img-gen-panel-${panel}"></div>`,
    ).join('');

    const html = `
        <div id="${MODAL_ID}" class="better-img-gen-modal">
            <div class="better-img-gen-configbar" id="better-img-gen-configbar"></div>
            <div class="better-img-gen-modal-layout">
                <div class="better-img-gen-sidebar">
                    <div class="better-img-gen-sidebar-group" id="better-img-gen-sidebar-config-group">Config</div>
                    ${sidebarItem('generation', '⚙', 'Generation', true)}
                    ${sidebarItem('modes', '💬', 'Modes')}
                    ${sidebarItem('lora', '🎨', 'Style LoRAs')}
                    <div class="better-img-gen-sidebar-group second">Universal</div>
                    ${sidebarItem('triggers', '⚡', 'Trigger LoRAs')}
                    ${sidebarItem('templates', '📋', 'Templates')}
                    ${sidebarItem('characters', '👤', 'Characters')}
                    ${sidebarItem('links', '🔗', 'Card Links')}
                    ${sidebarItem('server', '🔌', 'Server')}
                </div>
                <div class="better-img-gen-content">${panels}</div>
            </div>
            <div class="better-img-gen-footer">
                <div class="better-img-gen-pipeline-hint">
                    Chat → LLM → [[replace]] → Style Prefix → ComfyUI
                </div>
                <div class="better-img-gen-footer-actions">
                    <button class="menu-button" id="better-img-gen-close-btn">Close</button>
                </div>
            </div>
        </div>
    `;
    document.body.insertAdjacentHTML('beforeend', html);

    settingsModal = $(`#${MODAL_ID}`).dialog({
        dialogClass: 'better-img-gen-dialog',
        title: 'Better Image Generation Settings',
        width: 900,
        height: 680,
        modal: true,
        draggable: true,
        resizable: true,
        autoOpen: true,
        // Close, ✕ and Escape all come through here.
        beforeClose: () => confirmDiscardDraft(),
        close: function () {
            $(this).dialog('destroy').remove();
            settingsModal = null;
            configDraft = null;
        },
    });

    renderConfigBar();
    renderConfigPanels();
    renderUniversalPanels();
    wireSettingsModal($(`#${MODAL_ID}`));
}

// ── Rendering ─────────────────────────────────────────────

function setPanelHtml(panel, html) {
    const el = document.getElementById(`better-img-gen-panel-${panel}`);
    if (!el) return;
    el.innerHTML = html;
    // Every panel that lists LoRAs goes through here, so this is the one place
    // thumbnails have to be filled in after a redraw.
    hydrateLoraThumbs(el);
}

function renderConfigBar() {
    const bar = document.getElementById('better-img-gen-configbar');
    if (!bar) return;
    const s = getStoredSettings();
    const active = savedActiveConfig();
    const lastOne = s.configs.length <= 1;
    bar.innerHTML = `
        <span class="better-img-gen-configbar-label">Config</span>
        <select class="better-img-gen-select" id="better-img-gen-config-select">
            ${s.configs.map(c => `<option value="${escapeHtml(c.id)}"${c.id === active.id ? ' selected' : ''}>${escapeHtml(c.name)} (${escapeHtml(c.dialect)})</option>`).join('')}
        </select>
        <button class="better-img-gen-btn better-img-gen-btn-small" data-config-action="new">New</button>
        <button class="better-img-gen-btn better-img-gen-btn-small" data-config-action="duplicate">Duplicate</button>
        <button class="better-img-gen-btn better-img-gen-btn-small" data-config-action="rename">Rename</button>
        <button class="better-img-gen-btn better-img-gen-btn-small better-img-gen-btn-danger" data-config-action="delete"
                ${lastOne ? 'disabled title="The last config cannot be deleted."' : ''}>Delete</button>
        <span class="better-img-gen-spacer"></span>
        <span class="better-img-gen-server-warning" id="better-img-gen-server-warning" hidden></span>
        <span class="better-img-gen-dirty" id="better-img-gen-dirty" hidden>Unsaved changes</span>
        <button class="better-img-gen-btn better-img-gen-btn-small" data-config-action="revert">Revert</button>
        <button class="better-img-gen-btn better-img-gen-btn-small better-img-gen-btn-primary" data-config-action="save">Save</button>
    `;
    const group = document.getElementById('better-img-gen-sidebar-config-group');
    if (group) group.textContent = `Config — ${active.name}`;
    updateDraftState();
}

/** Refresh everything that depends on how the draft differs from the saved config. */
function updateDraftState() {
    if (!configDraft) return;
    const s = getStoredSettings();
    const dirty = dirtyPanels(configDraft, savedActiveConfig());

    const marker = document.getElementById('better-img-gen-dirty');
    if (marker) marker.hidden = dirty.size === 0;
    document.querySelectorAll(`#${MODAL_ID} [data-config-action="save"], #${MODAL_ID} [data-config-action="revert"]`)
        .forEach(btn => { btn.disabled = dirty.size === 0; });
    document.querySelectorAll(`#${MODAL_ID} .better-img-gen-sidebar-item`).forEach(item => {
        item.classList.toggle('dirty', dirty.has(item.dataset.panel));
    });

    // Q21: warn, but never block, when the config uses something the server does not list.
    const warning = document.getElementById('better-img-gen-server-warning');
    if (warning) {
        const missing = missingServerValues(configDraft, s);
        warning.hidden = missing.length === 0;
        warning.textContent = `⚠ Not on server: ${missing.map(m => m.label).join(', ')}`;
        warning.title = missing.map(m => `${m.label}: ${m.value}`).join('\n')
            + '\n\nGeneration will still send these. Test Connection again if the list is out of date.';
    }
}

function renderConfigPanels() {
    setPanelHtml('generation', buildGenerationPanel(configDraft));
    setPanelHtml('modes', buildModesPanel(configDraft));
    setPanelHtml('lora', buildLoraPanel(configDraft));
    refreshCharactersPanel(); // its prose note follows the draft's dialect
    updateDraftState();
}

function renderUniversalPanels() {
    setPanelHtml('triggers', buildTriggerPanel());
    setPanelHtml('templates', buildTemplatesPanel());
    refreshCharactersPanel();
    refreshCardLinksPanel();
    setPanelHtml('server', buildServerPanel());
}

/** Start a fresh draft from the saved active config and redraw. */
function resetDraft() {
    configDraft = createDraft(savedActiveConfig());
    renderConfigBar();
    renderConfigPanels();
    // Every link row is a dropdown of the configs, so adding, deleting or
    // renaming one leaves the list stale.
    refreshCardLinksPanel();
}

// ── Wiring ────────────────────────────────────────────────

/** All handlers are delegated from the modal root, so re-rendered panels need no rewiring. */
function wireSettingsModal($modal) {
    // Sidebar navigation
    $modal.on('click', '.better-img-gen-sidebar-item', function () {
        const panel = this.dataset.panel;
        $modal.find('.better-img-gen-sidebar-item').removeClass('active');
        $(this).addClass('active');
        $modal.find('.better-img-gen-panel').addClass('hidden');
        $modal.find(`#better-img-gen-panel-${panel}`).removeClass('hidden');
    });

    $modal.on('click', '#better-img-gen-close-btn', () => settingsModal?.dialog('close'));

    // Expandable cards (modes, templates, characters, LoRAs). Controls that
    // live in a header — a LoRA's on/off switch, its reorder and remove
    // buttons — must not also fold the card.
    $modal.on('click', '.better-img-gen-card-header', function (e) {
        if ($(e.target).closest('input, button, select, textarea, label').length) return;
        $(this).closest('.better-img-gen-card').toggleClass('expanded');
    });

    // The nickname box belongs to the file, not to the panel it was opened
    // from, so one handler serves the style cards and the trigger cards alike.
    $modal.on('input', '[data-lora-nick]', onLoraNickname);

    wireConfigBar($modal);
    wireGenerationPanel($modal);
    wireModesPanel($modal);
    wireLoraPanel($modal);
    wireTriggerPanel($modal);
    wireTemplatesPanel($modal);
    wireServerPanel($modal);
}

function wireConfigBar($modal) {
    $modal.on('change', '#better-img-gen-config-select', function () {
        if (this.value === configDraft.id) return;
        if (!confirmDiscardDraft()) {
            this.value = configDraft.id;
            return;
        }
        getStoredSettings().activeConfigId = this.value;
        persistSettings();
        resetDraft();
    });

    $modal.on('click', '[data-config-action]', async function () {
        const s = getStoredSettings();
        const active = savedActiveConfig();
        const names = s.configs.map(c => c.name);
        try {
            switch (this.dataset.configAction) {
                case 'save':
                    saveConfigDraft();
                    return;
                case 'revert':
                    configDraft = createDraft(active);
                    renderConfigPanels();
                    return;
                case 'new': {
                    if (!confirmDiscardDraft()) return;
                    const details = await askConfigDetails({
                        title: 'New config', okLabel: 'Create',
                        name: uniqueName('New config', names), withDialect: true, dialect: active.dialect,
                    });
                    if (!details) return;
                    addConfig(s, details);
                    toastr.success(`Created "${details.name}".`);
                    break;
                }
                case 'duplicate': {
                    if (!confirmDiscardDraft()) return;
                    const details = await askConfigDetails({
                        title: `Duplicate "${active.name}"`, okLabel: 'Duplicate',
                        name: uniqueName(`${active.name} copy`, names),
                    });
                    if (!details) return;
                    duplicateConfig(s, active.id, details.name);
                    break;
                }
                case 'rename': {
                    const details = await askConfigDetails({
                        title: `Rename "${active.name}"`, okLabel: 'Rename', name: active.name, exceptId: active.id,
                    });
                    if (!details) return;
                    renameConfig(s, active.id, details.name);
                    configDraft.name = details.name;
                    persistSettings();
                    renderConfigBar(); // a rename keeps the draft
                    refreshCardLinksPanel(); // every row names the configs
                    return;
                }
                case 'delete': {
                    const lost = draftIsDirty() ? ' Its unsaved changes are lost too.' : '';
                    if (!confirm(`Delete the config "${active.name}"? This cannot be undone.${lost}`)) return;
                    const { unlinked } = deleteConfig(s, active.id);
                    toastr.success(`Deleted "${active.name}".`);
                    // Say which cards lost a link rather than leaving the user
                    // to discover it the next time they generate.
                    if (unlinked.length) {
                        toastr.info(`${unlinked.join(', ')} ${unlinked.length === 1 ? 'is' : 'are'} `
                            + 'no longer linked to a config.');
                    }
                    break;
                }
                default:
                    return;
            }
            persistSettings();
            resetDraft();
        } catch (err) {
            toastr.error(err.message);
        }
    });
}

function saveConfigDraft() {
    const error = validateDraft(configDraft);
    if (error) {
        toastr.warning(error);
        return;
    }
    const saved = commitDraft(getStoredSettings(), configDraft);
    persistSettings();
    configDraft = createDraft(saved);
    renderConfigBar(); // the dropdown shows the saved dialect
    toastr.success(`Saved "${saved.name}".`);
}

/**
 * Small dialog asking for a config name, and for New the prompt format.
 * @returns {Promise<{name: string, dialect?: string}|null>} null when cancelled.
 */
function askConfigDetails({ title, okLabel, name, withDialect = false, dialect = 'tags', exceptId = null }) {
    return new Promise(resolve => {
        const $dlg = $(`
            <div style="padding:12px;">
                <div class="better-img-gen-field" style="margin-bottom:10px;">
                    <label>Name</label>
                    <input type="text" class="better-img-gen-input" id="better-img-gen-config-name" value="${escapeHtml(name)}">
                </div>
                ${withDialect ? `
                <div class="better-img-gen-field">
                    <label>Prompt format</label>
                    <select class="better-img-gen-select" id="better-img-gen-config-dialect">
                        <option value="tags">Danbooru tags</option>
                        <option value="prose">Natural language</option>
                    </select>
                    <div class="better-img-gen-section-subtitle" style="margin-top:6px;">
                        Sets the starting mode texts, style prefix and negative prompt. You can edit them all afterwards.
                    </div>
                </div>` : ''}
            </div>
        `).appendTo('body');

        let result = null;
        const submit = () => {
            const value = String($dlg.find('#better-img-gen-config-name').val() || '');
            const error = validateConfigName(getStoredSettings(), value, exceptId);
            if (error) {
                toastr.warning(error);
                return;
            }
            result = { name: value.trim() };
            if (withDialect) result.dialect = $dlg.find('#better-img-gen-config-dialect').val();
            $dlg.dialog('close');
        };

        $dlg.dialog({
            dialogClass: 'better-img-gen-dialog',
            title,
            modal: true,
            width: 380,
            buttons: [
                { text: okLabel, click: submit },
                { text: 'Cancel', click: () => $dlg.dialog('close') },
            ],
            close: () => {
                $dlg.dialog('destroy').remove();
                resolve(result);
            },
        });
        $dlg.find('#better-img-gen-config-dialect').val(dialect);
        $dlg.find('#better-img-gen-config-name')
            .on('keydown', e => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    submit();
                }
            })
            .trigger('focus')
            .trigger('select');
    });
}

function wireGenerationPanel($modal) {
    // Every field carrying data-draft-key writes to the draft.
    $modal.on('input change', '[data-draft-key]', function () {
        const key = this.dataset.draftKey;
        let value = this.type === 'checkbox' ? this.checked : this.value;
        if (this.dataset.number !== undefined) value = parseFloat(value) || 0;
        configDraft[key] = value;
        // Both decide what the Characters panel can say: the dialect whether
        // tags are substituted at all, the base model which character LoRAs
        // could load.
        if (key === 'dialect' || key === 'baseModel') refreshCharactersPanel();
        updateDraftState();
    });

    const setWorkflow = (text) => {
        const editor = document.getElementById('better-img-gen-workflow-editor');
        if (editor) editor.value = text;
        configDraft.workflowJson = text;
        updateDraftState();
    };

    $modal.on('click', '#better-img-gen-load-workflow', () => {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.json';
        input.addEventListener('change', (e) => {
            const file = e.target.files[0];
            if (!file) return;
            const reader = new FileReader();
            reader.onload = (ev) => setWorkflow(ev.target.result);
            reader.readAsText(file);
        });
        input.click();
    });

    $modal.on('click', '#better-img-gen-paste-workflow', async () => {
        try {
            setWorkflow(await navigator.clipboard.readText());
            toastr.success('Workflow pasted from clipboard.');
        } catch (err) {
            toastr.error('Could not read clipboard: ' + err.message);
        }
    });

    $modal.on('click', '#better-img-gen-save-workflow', () => {
        const editor = document.getElementById('better-img-gen-workflow-editor');
        const blob = new Blob([editor.value], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'workflow.json';
        a.click();
        URL.revokeObjectURL(url);
    });

    // Placeholder reference: click to insert
    $modal.on('click', '#better-img-gen-placeholder-ref .better-img-gen-ref-item', function () {
        const placeholder = this.dataset.placeholder;
        const editor = document.getElementById('better-img-gen-workflow-editor');
        const start = editor.selectionStart;
        const end = editor.selectionEnd;
        editor.value = editor.value.substring(0, start) + placeholder + editor.value.substring(end);
        editor.selectionStart = editor.selectionEnd = start + placeholder.length;
        editor.focus();
        setWorkflow(editor.value);
    });
}

function wireModesPanel($modal) {
    const modeOf = (el) => {
        const id = $(el).closest('[data-mode-id]').attr('data-mode-id');
        return configDraft.modes.find(m => m.id === id);
    };
    const templateById = (id) => (getStoredSettings().promptTemplates || []).find(t => t.id === id);

    $modal.on('input change', '[data-mode-field]', function () {
        const mode = modeOf(this);
        const field = this.dataset.modeField;
        if (!mode) return;
        // A fixed mode's name and flags are not editable (its inputs are disabled anyway).
        if (mode.fixedKey && field !== 'instruction') return;
        mode[field] = this.type === 'checkbox' ? this.checked : this.value;
        if (field === 'name') $(this).closest('.better-img-gen-card').find('.better-img-gen-mode-title').text(this.value);
        // The LoRA panel names the modes that contain [[loras]]; both panels
        // exist at once, so that line goes stale unless it is redrawn here.
        if (field === 'instruction' || field === 'name') refreshModeGuidancePreview();
        updateDraftState();
    });

    $modal.on('change', '.better-img-gen-mode-load-template', function () {
        const template = templateById(this.value);
        this.value = '';
        const mode = modeOf(this);
        if (!template || !mode) return;
        if (mode.instruction.trim() && !confirm(`Replace the text of "${mode.name}" with the "${template.name}" template?`)) return;
        loadTemplateIntoMode(configDraft, mode.id, template);
        $(this).closest('.better-img-gen-card').find('[data-mode-field="instruction"]').val(mode.instruction);
        refreshModeGuidancePreview();
        updateDraftState();
    });

    $modal.on('click', '#better-img-gen-add-mode', () => {
        const template = templateById($('#better-img-gen-new-mode-template').val());
        const mode = addMode(configDraft, template || null);
        setPanelHtml('modes', buildModesPanel(configDraft));
        const card = $modal.find(`[data-mode-id="${mode.id}"]`).addClass('expanded');
        card[0]?.scrollIntoView({ block: 'nearest' });
        refreshModeGuidancePreview(); // a template may bring [[loras]] with it
        updateDraftState();
    });

    $modal.on('click', '.better-img-gen-mode-delete', function () {
        const mode = modeOf(this);
        if (!mode || !confirm(`Delete the mode "${mode.name}"?`)) return;
        try {
            removeMode(configDraft, mode.id);
            $(this).closest('.better-img-gen-card').remove();
            refreshModeGuidancePreview();
            updateDraftState();
        } catch (err) {
            toastr.error(err.message);
        }
    });
}

function wireLoraPanel($modal) {
    /**
     * Rows are addressed by id, not by array index: the ↑/↓ buttons reorder the
     * array, and an index captured in the DOM would then point at a neighbour.
     */
    const indexOf = (el) => {
        const id = $(el).closest('[data-lora-id]').attr('data-lora-id');
        return (configDraft.loraRules || []).findIndex(r => r.id === id);
    };
    const ruleOf = (el) => configDraft.loraRules[indexOf(el)];

    const redraw = (expandId) => {
        const filter = String($('#better-img-gen-lora-filter').val() || '');
        setPanelHtml('lora', buildLoraPanel(configDraft));
        if (filter) {
            $('#better-img-gen-lora-filter').val(filter);
            applyFilter(filter);
        }
        if (expandId) $modal.find(`[data-lora-id="${expandId}"]`).addClass('expanded');
        updateDraftState();
    };

    /** Hide the rows whose LoRA does not match what is typed in the filter box. */
    const applyFilter = (text) => {
        const q = String(text || '').trim().toLowerCase();
        $modal.find('#better-img-gen-lora-list .better-img-gen-lora-card').each((_, el) => {
            const rule = configDraft.loraRules.find(r => r.id === el.dataset.loraId);
            const haystack = `${loraName(rule?.model)} ${rule?.model || ''} ${rule?.triggers || ''}`.toLowerCase();
            el.hidden = q !== '' && !haystack.includes(q);
        });
    };

    /** Keep the collapsed header honest without rebuilding the card. */
    const refreshHeader = ($card, rule) => {
        $card.toggleClass('off', !rule.on);
        $card.find('.better-img-gen-lora-name').text(loraName(rule.model));
        $card.find('.better-img-gen-lora-readout').text(loraStrengthLabel(rule));
        $('#better-img-gen-lora-summary').text(loraSummaryText(configDraft.loraRules));
    };

    $modal.on('input', '#better-img-gen-lora-filter', function () { applyFilter(this.value); });

    $modal.on('click', '#better-img-gen-lora-collapse', () => {
        $modal.find('#better-img-gen-lora-list .better-img-gen-lora-card').removeClass('expanded');
    });

    $modal.on('click', '#better-img-gen-add-lora-rule', async () => {
        const files = await askLoraFiles();
        if (files.length === 0) return;
        const added = files.map(model => {
            const rule = createStyleRule({ model });
            configDraft.loraRules.push(rule);
            return rule;
        });
        redraw(added.length === 1 ? added[0].id : null);
        $modal.find(`[data-lora-id="${added[added.length - 1].id}"]`)[0]
            ?.scrollIntoView({ block: 'nearest' });
    });

    $modal.on('click', '.better-img-gen-lora-remove', function () {
        const rule = ruleOf(this);
        if (!rule) return;
        if (rule.model && !confirm(`Remove ${loraName(rule.model)} from the stack?`)) return;
        configDraft.loraRules.splice(indexOf(this), 1);
        redraw();
    });

    $modal.on('click', '.better-img-gen-lora-move', function () {
        const from = indexOf(this);
        const to = from + Number(this.dataset.dir);
        const rules = configDraft.loraRules;
        if (from < 0 || to < 0 || to >= rules.length) return;
        [rules[from], rules[to]] = [rules[to], rules[from]];
        redraw(rules[to].id);
    });

    $modal.on('click', '.better-img-gen-lora-pick', async function () {
        const rule = ruleOf(this);
        if (!rule?.model) return;
        const chosen = await askLoraTriggers(rule.model, splitLoraList(rule.triggers));
        if (chosen === null) return; // cancelled
        rule.triggers = chosen.join(', ');
        redraw(rule.id);
    });

    $modal.on('input change', '[data-lora-field]', function (ev) {
        const rule = ruleOf(this);
        if (!rule) return;
        const field = this.dataset.loraField;
        const $card = $(this).closest('.better-img-gen-lora-card');

        if (this.type === 'checkbox') {
            rule[field] = this.checked;
        } else if (field === 'sm' || field === 'sc') {
            const n = Number(this.value);
            // An empty or half-typed number box must not wipe the stored value.
            if (this.value === '' || !Number.isFinite(n)) return;
            rule[field] = Math.min(LORA_STRENGTH_MAX, Math.max(LORA_STRENGTH_MIN, n));
            // The slider and the number box share the field; move the other one.
            $card.find(`[data-lora-field="${field}"]`).each((_, el) => {
                if (el !== this) el.value = rule[field];
            });
        } else {
            rule[field] = this.value;
        }

        // A linked row keeps sc equal to sm in the stored data, not just at
        // injection time. Leaving sc stale would make the row look unlinked to
        // the normaliser on the next load, and it would come back unlinked.
        if (rule.linked && (field === 'sm' || field === 'linked')) {
            rule.sc = loraStrength(rule.sm);
            $card.find('[data-lora-field="sc"]').each((_, el) => { el.value = rule.sc; });
        }

        if (field === 'linked') $card.find('.better-img-gen-lora-clip').prop('hidden', this.checked);
        // A different file means a different thumbnail, a different nickname
        // and different activation tags, so the card is rebuilt rather than
        // patched. The select fires input then change; one redraw is enough.
        if (field === 'model') {
            if (ev.type !== 'change') return;
            redraw(rule.id);
            return;
        }
        refreshHeader($card, rule);
        updateDraftState();
    });
}

/**
 * The universal Trigger LoRAs panel.
 *
 * Mirrors the Style LoRAs panel, with one difference that runs through all of
 * it: there is no draft. Every change is written to the stored settings and
 * persisted as it is made, like the other universal panels, because a row here
 * belongs to no config and so has no config to be saved with.
 */
function wireTriggerPanel($modal) {
    const rows = () => getStoredSettings().triggerLoras;
    const indexOf = (el) => {
        const id = $(el).closest('[data-trigger-id]').attr('data-trigger-id');
        return rows().findIndex(r => r.id === id);
    };
    const rowOf = (el) => rows()[indexOf(el)];

    const redraw = (expandId) => {
        const filter = String($('#better-img-gen-trigger-filter').val() || '');
        setPanelHtml('triggers', buildTriggerPanel());
        if (filter) {
            $('#better-img-gen-trigger-filter').val(filter);
            applyFilter(filter);
        }
        if (expandId) $modal.find(`[data-trigger-id="${expandId}"]`).addClass('expanded');
        refreshModeGuidancePreview();
    };

    const applyFilter = (text) => {
        const q = String(text || '').trim().toLowerCase();
        $modal.find('#better-img-gen-trigger-list .better-img-gen-trigger-card').each((_, el) => {
            const row = rows().find(r => r.id === el.dataset.triggerId);
            const haystack = (`${loraName(row?.model)} ${row?.model || ''} ${row?.keywords || ''} `
                + `${row?.triggers || ''} ${row?.useWhen || ''}`).toLowerCase();
            el.hidden = q !== '' && !haystack.includes(q);
        });
    };

    /** The collapsed header and the live hints, patched without a redraw. */
    const refreshRow = ($card, row) => {
        $card.toggleClass('off', !row.on);
        $card.find('.better-img-gen-lora-name').text(loraName(row.model));
        $card.find('.better-img-gen-lora-readout').text(loraStrengthLabel(row));
        $card.find('.better-img-gen-base-summary').text(`for ${triggerBaseSummary(row)}`);
        $card.find('.better-img-gen-lora-guide-badge').remove();
        const badges = triggerBadges(row);
        if (badges) $card.find('.better-img-gen-base-summary').before(badges);
        $card.find('.better-img-gen-trigger-sent').text(triggerGuidanceSample(row));
        $card.find('.better-img-gen-trigger-nokw').prop('hidden', !triggerNeedsKeyword(row));
        $card.find('.better-img-gen-trigger-nobase').prop('hidden', row.bases.length > 0);
        $('#better-img-gen-trigger-summary').text(triggerSummaryText(rows()));
        persistSettings();
        refreshModeGuidancePreview();
    };

    $modal.on('input', '#better-img-gen-trigger-filter', function () { applyFilter(this.value); });

    $modal.on('click', '#better-img-gen-trigger-collapse', () => {
        $modal.find('#better-img-gen-trigger-list .better-img-gen-trigger-card').removeClass('expanded');
    });

    $modal.on('click', '#better-img-gen-add-trigger', async () => {
        const inList = new Set(rows().map(r => r.model).filter(Boolean));
        const files = await askLoraFiles(inList, 'Add trigger LoRAs');
        if (files.length === 0) return;
        // A new row starts with the active config's base ticked. It is the one
        // base we can be sure the user is working with, and an empty row would
        // arrive unable to fire (Q26).
        const base = savedActiveConfig()?.baseModel;
        const added = files.map(model => {
            const row = createTriggerLora({ model, bases: base ? [base] : [] });
            rows().push(row);
            return row;
        });
        persistSettings();
        redraw(added.length === 1 ? added[0].id : null);
        $modal.find(`[data-trigger-id="${added[added.length - 1].id}"]`)[0]
            ?.scrollIntoView({ block: 'nearest' });
    });

    $modal.on('click', '.better-img-gen-trigger-remove', function () {
        const row = rowOf(this);
        if (!row) return;
        // Universal: it goes from every config at once, so say so.
        if (row.model && !confirm(`Remove ${loraName(row.model)} from the trigger LoRAs of every config?`)) return;
        rows().splice(indexOf(this), 1);
        persistSettings();
        redraw();
    });

    $modal.on('click', '.better-img-gen-trigger-move', function () {
        const from = indexOf(this);
        const to = from + Number(this.dataset.dir);
        const list = rows();
        if (from < 0 || to < 0 || to >= list.length) return;
        [list[from], list[to]] = [list[to], list[from]];
        persistSettings();
        redraw(list[to].id);
    });

    $modal.on('click', '.better-img-gen-base-chip', function () {
        const row = rowOf(this);
        if (!row) return;
        const id = this.dataset.baseId;
        row.bases = row.bases.includes(id) ? row.bases.filter(b => b !== id) : [...row.bases, id];
        // Keep the stored order canonical, so two rows with the same bases
        // read the same way in the header whatever order they were ticked in.
        row.bases = BASE_MODELS.filter(b => row.bases.includes(b));
        $(this).toggleClass('on', row.bases.includes(id));
        refreshRow($(this).closest('.better-img-gen-trigger-card'), row);
    });

    $modal.on('click', '.better-img-gen-trigger-pick', async function () {
        const row = rowOf(this);
        if (!row?.model) return;
        const chosen = await askLoraTriggers(row.model, splitLoraList(row.triggers));
        if (chosen === null) return; // cancelled
        row.triggers = chosen.join(', ');
        persistSettings();
        redraw(row.id);
    });

    $modal.on('input change', '[data-trigger-field]', function (ev) {
        const row = rowOf(this);
        if (!row) return;
        const field = this.dataset.triggerField;
        const $card = $(this).closest('.better-img-gen-trigger-card');

        // The "+ another base" dropdown adds a chip rather than holding a value.
        if (field === 'addBase') {
            if (!this.value) return;
            if (!row.bases.includes(this.value)) {
                row.bases = BASE_MODELS.filter(b => row.bases.includes(b) || b === this.value);
            }
            persistSettings();
            redraw(row.id);
            return;
        }

        if (this.type === 'checkbox') {
            row[field] = this.checked;
        } else if (field === 'sm' || field === 'sc') {
            const n = Number(this.value);
            if (this.value === '' || !Number.isFinite(n)) return;
            row[field] = Math.min(LORA_STRENGTH_MAX, Math.max(LORA_STRENGTH_MIN, n));
            $card.find(`[data-trigger-field="${field}"]`).each((_, el) => {
                if (el !== this) el.value = row[field];
            });
        } else {
            row[field] = this.value;
        }

        if (row.linked && (field === 'sm' || field === 'linked')) {
            row.sc = loraStrength(row.sm);
            $card.find('[data-trigger-field="sc"]').each((_, el) => { el.value = row.sc; });
        }

        if (field === 'linked') $card.find('.better-img-gen-lora-clip').prop('hidden', this.checked);
        // As in the style panel: a different file is a different thumbnail and
        // a different nickname, so the card is rebuilt rather than patched.
        if (field === 'model') {
            if (ev.type !== 'change') return;
            persistSettings();
            redraw(row.id);
            return;
        }
        refreshRow($card, row);
    });
}

function wireTemplatesPanel($modal) {
    const s = () => getStoredSettings();
    const templateOf = (el) => {
        const id = $(el).closest('[data-template-id]').attr('data-template-id');
        return s().promptTemplates.find(t => t.id === id);
    };
    const redraw = () => {
        setPanelHtml('templates', buildTemplatesPanel());
        refreshModeTemplateOptions();
    };

    // Saves instantly: every keystroke is kept.
    $modal.on('input', '[data-template-field]', function () {
        const template = templateOf(this);
        if (!template) return;
        template[this.dataset.templateField] = this.value;
        persistSettings();
        if (this.dataset.templateField === 'name') {
            $(this).closest('.better-img-gen-card').find('.better-img-gen-template-title').text(this.value);
            refreshModeTemplateOptions();
        }
    });

    // A blank name is put back once the user leaves the field.
    $modal.on('change', '[data-template-field="name"]', function () {
        const template = templateOf(this);
        if (!template || this.value.trim()) return;
        this.value = template.name = 'Untitled';
        persistSettings();
        $(this).closest('.better-img-gen-card').find('.better-img-gen-template-title').text(this.value);
        refreshModeTemplateOptions();
    });

    $modal.on('click', '#better-img-gen-new-template', () => {
        const templates = s().promptTemplates;
        templates.push({
            id: makeId('tpl'),
            name: uniqueName('New Template', templates.map(t => t.name)),
            instruction: '',
        });
        persistSettings();
        redraw();
        $modal.find('#better-img-gen-panel-templates .better-img-gen-card').last().addClass('expanded');
    });

    $modal.on('click', '.better-img-gen-template-delete', function () {
        const template = templateOf(this);
        if (!template || template.locked) return;
        if (!confirm(`Delete the template "${template.name}"? Modes that copied its text keep their copy.`)) return;
        s().promptTemplates = s().promptTemplates.filter(t => t.id !== template.id);
        persistSettings();
        redraw();
    });
}

function wireServerPanel($modal) {
    $modal.on('input', '#better-img-gen-comfyui-url', function () {
        getStoredSettings().comfyuiUrl = this.value.trim();
        persistSettings();
    });

    $modal.on('change', '#better-img-gen-edit-before-gen', function () {
        getStoredSettings().editBeforeGenerate = this.checked;
        persistSettings();
    });

    $modal.on('click', '#better-img-gen-test-connection', async function () {
        const btn = this;
        const url = String($('#better-img-gen-comfyui-url').val() || '').trim();
        if (!url) {
            toastr.warning('Please enter a ComfyUI URL.');
            return;
        }
        getStoredSettings().comfyuiUrl = url;

        btn.disabled = true;
        btn.textContent = 'Testing...';
        try {
            const result = await testConnection(url);
            if (result.success) {
                toastr.success('Connection successful! Cached ' + result.data.cachedModels.length + ' models, ' + result.data.cachedLoRAs.length + ' LoRAs.');
                // The server lists changed: redraw the dropdowns that use them, from the draft.
                if (configDraft) {
                    setPanelHtml('generation', buildGenerationPanel(configDraft));
                    setPanelHtml('lora', buildLoraPanel(configDraft));
                    updateDraftState();
                }
            } else {
                toastr.error('Connection failed: ' + result.error);
            }
        } finally {
            btn.disabled = false;
            btn.textContent = 'Test Connection';
        }
    });
}

// ── Characters panel (universal) ──────────────────────────

/**
 * Re-render the characters panel, if it is on screen. Its card list comes from
 * Object.keys(characterTags), so any write to that map leaves it stale until
 * this runs. Its handlers are bound directly, so they are bound again here.
 */
function refreshCharactersPanel() {
    const panel = document.getElementById('better-img-gen-panel-characters');
    if (!panel) return;
    // A rebuilt panel is a collapsed panel, which would throw the user out of
    // the card they are working in, so the open ones are put back.
    const open = [...panel.querySelectorAll('.better-img-gen-card.expanded')]
        .map(el => el.dataset.charName).filter(Boolean);
    panel.innerHTML = buildCharactersPanel();
    hydrateLoraThumbs(panel);
    for (const name of open) {
        panel.querySelector(`.better-img-gen-card[data-char-name="${CSS.escape(name)}"]`)
            ?.classList.add('expanded');
    }
    wireCharacterPanelEvents();
}

/**
 * Rebuild the panel and bring one character's card back on screen, opening
 * whichever of the two lists they are now in.
 *
 * Linking a card can move a character between the lists, and so can switching
 * chats, so where to look is worked out from the record rather than assumed.
 */
function revealCharacter(name) {
    const open = new Set(activeCardRows().map(row => row.avatar));
    if (!open.size || !characterIsHere(getCharacter(name), open)) charactersListOpen = true;
    refreshCharactersPanel();
    const card = document.querySelector(
        `#better-img-gen-panel-characters .better-img-gen-card[data-char-name="${CSS.escape(name)}"]`);
    card?.classList.add('expanded');
    card?.scrollIntoView({ block: 'nearest' });
}

/** Put a character on a card, keeping the order they were linked in. */
function linkCharacterCard(name, avatar) {
    const { cards } = getCharacter(name);
    if (!avatar || cards.includes(avatar)) return;
    saveCharacter(name, { cards: [...cards, avatar] });
    revealCharacter(name);
}

/**
 * The cards a character created right now belongs to: the ones in play, and
 * only when the character is new.
 *
 * Linking an existing one again would undo a deliberate unlink, which the user
 * would then have no way to make stick.
 */
function linkPatchForNew(name) {
    if (getCharacters()[name]) return {};
    const cards = activeCardRows().map(row => row.avatar);
    return cards.length ? { cards } : {};
}

/**
 * Ask for a name and open the new character's card. Linked to the chat's cards
 * if one is open, which is what keeps the two lists from needing a sort-out
 * later on.
 */
function promptForCharacter() {
    const typed = window.prompt('Character name, spelled as the LLM will write it in [[brackets]]:');
    const name = String(typed || '').trim();
    if (!name) return;
    const existing = Object.keys(getCharacters()).find(n => n.toLowerCase() === name.toLowerCase());
    if (existing) {
        toastr.info(`${existing} is already in the list.`);
        revealCharacter(existing);
        return;
    }
    saveCharacter(name, linkPatchForNew(name));
    revealCharacter(name);
}

function wireCharacterPanelEvents() {
    const panel = document.getElementById('better-img-gen-panel-characters');
    if (!panel) return;

    // Tag generation prompt: saves instantly
    const genPrompt = document.getElementById('better-img-gen-char-tag-gen-prompt');
    if (genPrompt) {
        genPrompt.addEventListener('input', () => saveCharacterTagGenPrompt(genPrompt.value));
    }

    const cardName = (el) => el.closest('.better-img-gen-char-card').dataset.charName;

    // A character can be made here, not only by generating tags for one. A
    // LoRA may be the whole of what is stored about them, and that character
    // would otherwise have no way into the list.
    document.getElementById('better-img-gen-add-character')
        ?.addEventListener('click', () => promptForCharacter());

    // The same thing from inside the section, where the card it links to is
    // already named on the button.
    document.getElementById('better-img-gen-add-here')
        ?.addEventListener('click', () => promptForCharacter());

    // The collapsed list of everyone who is not on the open card.
    panel.querySelector('#better-img-gen-char-rest .better-img-gen-disclose-head')
        ?.addEventListener('click', () => {
            charactersListOpen = !charactersListOpen;
            refreshCharactersPanel();
        });

    // Character: link and unlink cards. All three commit immediately, like
    // every other control in this panel.
    panel.querySelectorAll('.better-img-gen-char-unlink').forEach(btn => {
        btn.addEventListener('click', function (event) {
            event.stopPropagation();
            const name = cardName(this);
            const avatar = this.dataset.avatar;
            saveCharacter(name, { cards: getCharacter(name).cards.filter(a => a !== avatar) });
            revealCharacter(name);
        });
    });
    panel.querySelectorAll('.better-img-gen-char-link-here').forEach(btn => {
        btn.addEventListener('click', function (event) {
            event.stopPropagation();
            linkCharacterCard(cardName(this), this.dataset.avatar);
        });
    });
    panel.querySelectorAll('.better-img-gen-char-link-add').forEach(select => {
        select.addEventListener('change', function () {
            if (this.value) linkCharacterCard(cardName(this), this.value);
        });
    });

    // Character: Save Tags. The tag box keeps its button — it is written in
    // long strokes, and a save on every keystroke would fight the typing.
    panel.querySelectorAll('.better-img-gen-char-tags-save').forEach(btn => {
        btn.addEventListener('click', function () {
            const card = this.closest('.better-img-gen-char-card');
            const name = cardName(this);
            saveCharacter(name, { tags: card.querySelector('.better-img-gen-char-tags').value });
            refreshCharacterHeader(card, name);
            toastr.success('Tags saved for ' + name);
        });
    });

    // Character: Generate from LLM
    panel.querySelectorAll('.better-img-gen-char-tags-generate').forEach(btn => {
        btn.addEventListener('click', function () {
            const name = cardName(this);
            const existingDialog = document.getElementById('better-img-gen-tag-dialog');
            if (existingDialog) $(existingDialog).dialog('destroy').remove();
            openTagGenerationDialog(name);
        });
    });

    // Character: Test image. Opens the workbench on her alone, with whatever
    // is in the tag box rather than only with what has been saved.
    panel.querySelectorAll('.better-img-gen-char-test').forEach(btn => {
        btn.addEventListener('click', function () {
            const card = this.closest('.better-img-gen-char-card');
            openCharacterTest(cardName(this), {
                tags: card.querySelector('.better-img-gen-char-tags').value,
            });
        });
    });

    // Character: Delete. It takes the LoRA with it, so say so.
    panel.querySelectorAll('.better-img-gen-char-delete').forEach(btn => {
        btn.addEventListener('click', function () {
            const name = cardName(this);
            const what = getCharacter(name).model
                ? `everything stored for ${name}, their LoRA included`
                : `everything stored for ${name}`;
            if (!confirm(`Delete ${what}?`)) return;
            characterLoraSlots.delete(name);
            deleteCharacter(name);
            refreshCharactersPanel();
            toastr.success('Deleted ' + name);
        });
    });

    panel.querySelectorAll('.better-img-gen-char-lora-add').forEach(btn => {
        btn.addEventListener('click', function () {
            const name = cardName(this);
            characterLoraSlots.add(name);
            // Opened on the active config's base: it is the one base we can be
            // sure the user is working with, and a slot with none ticked
            // arrives unable to load at all.
            const base = savedActiveConfig()?.baseModel;
            if (base && getCharacter(name).bases.length === 0) saveCharacter(name, { bases: [base] });
            revealCharacter(name);
        });
    });

    panel.querySelectorAll('.better-img-gen-char-lora-remove').forEach(btn => {
        btn.addEventListener('click', function () {
            const name = cardName(this);
            if (getCharacter(name).model
                && !confirm(`Remove ${name}’s LoRA? Their tags stay as they are.`)) return;
            characterLoraSlots.delete(name);
            saveCharacter(name, { model: '', keyword: '', bases: [] });
            refreshCharactersPanel();
        });
    });

    panel.querySelectorAll('.better-img-gen-char-card .better-img-gen-base-chip').forEach(chip => {
        chip.addEventListener('click', function () {
            const name = cardName(this);
            const { bases } = getCharacter(name);
            const id = this.dataset.baseId;
            // Kept in BASE_MODELS order, so two characters ticked the same way
            // read the same way whatever order they were ticked in.
            saveCharacter(name, {
                bases: bases.includes(id)
                    ? bases.filter(b => b !== id)
                    : BASE_MODELS.filter(b => bases.includes(b) || b === id),
            });
            refreshCharactersPanel();
        });
    });

    panel.querySelectorAll('.better-img-gen-char-card [data-char-field]').forEach(el => {
        const event = (el.type === 'checkbox' || el.tagName === 'SELECT') ? 'change' : 'input';
        el.addEventListener(event, onCharacterField);
    });

    // The nickname is not a character field: it belongs to the LoRA file, and
    // is saved to the universal nickname map rather than to this character.
    panel.querySelectorAll('[data-lora-nick]').forEach(el => {
        el.addEventListener('input', onLoraNickname);
    });
}

/**
 * One of a character's LoRA fields changed. Unlike the tags, these commit as
 * they are touched: the panel is universal and saves immediately, as its
 * header says.
 *
 * A field that only carries a value is patched into the card in place. One
 * that changes what the card *is* — its file, its bases, whether CLIP has a
 * strength of its own — rebuilds the panel, because the controls themselves
 * are different afterwards.
 */
function onCharacterField() {
    const card = this.closest('.better-img-gen-char-card');
    const name = card.dataset.charName;
    const field = this.dataset.charField;
    const c = getCharacter(name);

    // The "+ another base" dropdown adds a chip rather than holding a value.
    if (field === 'addBase') {
        if (!this.value) return;
        saveCharacter(name, { bases: BASE_MODELS.filter(b => c.bases.includes(b) || b === this.value) });
        refreshCharactersPanel();
        return;
    }

    if (this.type === 'checkbox' || field === 'model') {
        saveCharacter(name, { [field]: this.type === 'checkbox' ? this.checked : this.value });
        refreshCharactersPanel();
        return;
    }

    if (field === 'sm' || field === 'sc') {
        const n = Number(this.value);
        if (this.value === '' || !Number.isFinite(n)) return;
        const value = Math.min(LORA_STRENGTH_MAX, Math.max(LORA_STRENGTH_MIN, n));
        const patch = { [field]: value };
        if (c.linked && field === 'sm') patch.sc = value;
        saveCharacter(name, patch);
        // The slider and the number box drive one field between them, so the
        // one not being touched follows without a re-render pulling the focus
        // out of the one that is.
        card.querySelectorAll(`[data-char-field="${field}"]`).forEach(el => {
            if (el !== this) el.value = value;
        });
        if (patch.sc !== undefined) {
            card.querySelectorAll('[data-char-field="sc"]').forEach(el => { el.value = patch.sc; });
        }
        return;
    }

    saveCharacter(name, { [field]: this.value });
}

/** Redraw a card's badges without rebuilding the card being typed in. */
function refreshCharacterHeader(card, name) {
    const baseModel = (configDraft || savedActiveConfig())?.baseModel;
    card.querySelectorAll('.better-img-gen-card-header .better-img-gen-badge').forEach(el => el.remove());
    card.querySelector('.better-img-gen-card-title')
        .insertAdjacentHTML('afterend', characterBadges(getCharacter(name), baseModel));
}

/** Keep the template dropdowns in the Modes panel in step with the library. */
function refreshModeTemplateOptions() {
    const options = templateOptionsHtml();
    document.querySelectorAll(`#${MODAL_ID} .better-img-gen-mode-load-template`).forEach(select => {
        select.innerHTML = '<option value="">Load text from template…</option>' + options;
    });
    const newMode = document.getElementById('better-img-gen-new-mode-template');
    if (newMode) {
        const current = newMode.value;
        newMode.innerHTML = '<option value="">Blank</option>' + options;
        newMode.value = current;
        if (newMode.value !== current) newMode.value = '';
    }
}

// ── Panel Builders ─────────────────────────────────────────

const PLACEHOLDERS = [
    '%seed%', '%steps%', '%cfg%', '%sampler%', '%scheduler%',
    '%model%', '%vae%', '%positive_prompt%', '%negative_prompt%',
    '%width%', '%height%', '%denoising_strength%', '%clip_skip%',
];

/** Panel title with its save-regime badge and a one-line explanation. */
function panelHeader(icon, title, regime) {
    const draft = regime === 'draft';
    return `
        <div class="better-img-gen-panel-header">
            <span class="better-img-gen-panel-title">${icon} ${title}</span>
            <span class="better-img-gen-regime ${draft ? 'draft' : 'live'}">${draft ? 'Draft' : 'Saves instantly'}</span>
        </div>
        <div class="better-img-gen-section-subtitle better-img-gen-regime-hint">${draft
            ? 'Belongs to this config. Generation uses the saved values until you press Save.'
            : 'Shared by every config. Kept the moment you change it; Revert does not touch it.'}</div>
    `;
}

/**
 * A LoRA's thumbnail and name, for a card header or a stack row.
 *
 * The filename only repeats itself under the nickname when the two differ, so
 * a LoRA nobody has named reads exactly as it did before nicknames existed.
 */
function loraTitleHtml(model) {
    const name = loraName(model);
    const file = loraDisplayName(model);
    return `${loraThumbHtml(model)}
        <span class="better-img-gen-lora-titles" data-lora-title="${escapeHtml(model || '')}">
            <span class="better-img-gen-lora-name">${escapeHtml(name)}</span>
            ${name === file ? '' : `<span class="better-img-gen-lora-file">${escapeHtml(file)}</span>`}
        </span>`;
}

/**
 * The nickname box for a card body. One `data-lora-nick` handler serves every
 * panel, because what it edits is the file, not the row it was opened from.
 */
function loraNicknameField(model) {
    if (!model) {
        return `
        <div class="better-img-gen-field" style="margin-bottom:8px;">
            <label>Nickname</label>
            <input type="text" class="better-img-gen-input" disabled placeholder="Choose a LoRA first">
        </div>`;
    }
    const nick = String(getStoredSettings().loraLabels?.[model] || '');
    return `
        <div class="better-img-gen-field" style="margin-bottom:8px;">
            <label>Nickname</label>
            <input type="text" class="better-img-gen-input" data-lora-nick="${escapeHtml(model)}"
                   value="${escapeHtml(nick)}" placeholder="${escapeHtml(loraDisplayName(model))}">
            <div class="better-img-gen-field-hint">
                Yours, not the file’s. Saved against the filename, so this LoRA reads the same in every
                config, as a character’s LoRA and in the workbench. Clear it to go back to the filename.
            </div>
        </div>`;
}

/**
 * Put a changed nickname everywhere it shows, without redrawing a panel out
 * from under the box being typed in.
 */
function refreshLoraNames(model) {
    const name = loraName(model);
    const file = loraDisplayName(model);
    for (const el of document.querySelectorAll('[data-lora-title]')) {
        if (el.dataset.loraTitle !== model) continue;
        const nameEl = el.querySelector('.better-img-gen-lora-name');
        if (nameEl) nameEl.textContent = name;
        const fileEl = el.querySelector('.better-img-gen-lora-file');
        if (name === file) fileEl?.remove();
        else if (fileEl) fileEl.textContent = file;
        else el.insertAdjacentHTML('beforeend',
            `<span class="better-img-gen-lora-file">${escapeHtml(file)}</span>`);
    }
    for (const el of document.querySelectorAll('.better-img-gen-wb-row-name')) {
        if (el.dataset.model === model) el.textContent = name;
    }
    for (const option of document.querySelectorAll('.better-img-gen-lora-select option')) {
        if (option.value === model) option.textContent = loraOptionLabel(model);
    }
}

/**
 * The nickname box changed. Saved as it is typed, like the other universal
 * panels, and echoed into every header showing that file rather than redrawing
 * the panel, which would take the focus out of the box mid-word.
 */
function onLoraNickname() {
    const model = this.dataset.loraNick;
    if (!model) return;
    saveLoraLabel(model, this.value);
    refreshLoraNames(model);
}

/** How one LoRA reads in a dropdown: nickname first, filename after it. */
function loraOptionLabel(model) {
    const name = loraName(model);
    const file = loraDisplayName(model);
    return name === file ? model : `${name} — ${model}`;
}

/**
 * The LoRA dropdown. Same contract as serverSelectHtml, but every option is
 * labelled by its nickname, since that is what the rest of the card now says.
 */
function loraSelectHtml(items, value, attrs) {
    const options = serverOptions(items, value).map(o =>
        `<option value="${escapeHtml(o.value)}"${o.selected ? ' selected' : ''}${o.missing ? ' class="better-img-gen-option-missing"' : ''}>${escapeHtml(loraOptionLabel(o.value))}</option>`,
    ).join('');
    return `
        <select class="better-img-gen-select better-img-gen-lora-select" ${attrs}>
            <option value=""${value ? '' : ' selected'}>— Select LoRA —</option>
            ${options}
        </select>`;
}

/** A dropdown of server-listed items that always keeps the stored value (Q21). */
function serverSelectHtml(items, value, emptyLabel, attrs) {
    const options = serverOptions(items, value).map(o =>
        `<option value="${escapeHtml(o.value)}"${o.selected ? ' selected' : ''}${o.missing ? ' class="better-img-gen-option-missing"' : ''}>${escapeHtml(o.label)}</option>`,
    ).join('');
    return `
        <select class="better-img-gen-select" ${attrs}>
            <option value=""${value ? '' : ' selected'}>${emptyLabel}</option>
            ${options}
        </select>`;
}

function templateOptionsHtml() {
    return (getStoredSettings().promptTemplates || [])
        .map(t => `<option value="${escapeHtml(t.id)}">${escapeHtml(t.name)}</option>`)
        .join('');
}

/**
 * Display names for the stored base model ids. UI-layer only: the config keeps
 * the id, so renaming one here changes nothing that was saved.
 */
const BASE_MODEL_LABELS = {
    sd15: 'Stable Diffusion 1.5',
    sdxl: 'SDXL',
    pony: 'Pony Diffusion V6 XL',
    illustrious: 'Illustrious',
    noobai: 'NoobAI-XL',
    anima: 'Anima',
    flux1: 'FLUX.1',
    flux2: 'FLUX.2',
    chroma: 'Chroma',
    qwen_image: 'Qwen-Image',
    hidream: 'HiDream I1',
    z_image: 'Z-Image',
    moss_image: 'MOSS Image',
    nano_banana: 'Nano Banana',
    gpt_image: 'GPT Image',
    seedream: 'Seedream',
    krea2: 'Krea 2',
    krea3: 'Krea 3',
    other: '— Not set —',
};

const baseModelLabel = (id) => BASE_MODEL_LABELS[id] || id;

function buildGenerationPanel(c) {
    const s = getStoredSettings();
    const number = (label, key, attrs) => `
        <div class="better-img-gen-field">
            <label>${label}</label>
            <input type="number" class="better-img-gen-input" data-draft-key="${key}" data-number
                   value="${escapeHtml(String(c[key]))}" ${attrs}>
        </div>`;
    const select = (label, key, items, emptyLabel) => `
        <div class="better-img-gen-field">
            <label>${label}</label>
            ${serverSelectHtml(items, c[key], emptyLabel, `data-draft-key="${key}"`)}
        </div>`;
    // Not a server list: a fixed enum the user picks from, so it builds its own
    // options rather than going through serverSelectHtml.
    const baseModelSelect = () => `
        <div class="better-img-gen-field">
            <label>Base Model</label>
            <select class="better-img-gen-select" data-draft-key="baseModel">
                ${BASE_MODELS.map(id => `<option value="${id}"${c.baseModel === id ? ' selected' : ''}>`
                    + `${escapeHtml(BASE_MODEL_LABELS[id] || id)}</option>`).join('')}
            </select>
        </div>`;

    return `
        ${panelHeader('⚙', 'Generation', 'draft')}

        <div class="better-img-gen-section">
            <div class="better-img-gen-section-title">🗣 Prompt Format</div>
            <div class="better-img-gen-field" style="max-width:260px;">
                <select class="better-img-gen-select" data-draft-key="dialect">
                    <option value="tags"${c.dialect === 'tags' ? ' selected' : ''}>Danbooru tags</option>
                    <option value="prose"${c.dialect === 'prose' ? ' selected' : ''}>Natural language</option>
                </select>
            </div>
            <div class="better-img-gen-section-subtitle" style="margin-top:6px;">
                Danbooru tags: each [[Name]] the LLM writes is replaced with that character's stored tags.
                Natural language: no stored tags are added. Changing this does not rewrite the mode texts,
                style prefix or negative prompt.
            </div>
        </div>

        <div class="better-img-gen-section">
            <div class="better-img-gen-section-title">📄 Workflow JSON</div>
            <div class="better-img-gen-section-subtitle">Load a workflow JSON file from ComfyUI, or paste directly. Use %placeholders% for dynamic values.</div>
            <div class="better-img-gen-workflow-actions">
                <button class="better-img-gen-btn" id="better-img-gen-load-workflow">📂 Load</button>
                <button class="better-img-gen-btn" id="better-img-gen-paste-workflow">📋 Paste</button>
                <button class="better-img-gen-btn" id="better-img-gen-save-workflow">💾 Save to File</button>
            </div>
            <textarea class="better-img-gen-textarea" id="better-img-gen-workflow-editor" data-draft-key="workflowJson"
                      rows="8" placeholder='Paste or load workflow JSON here...'>${escapeHtml(c.workflowJson)}</textarea>
            <div class="better-img-gen-section-subtitle" style="margin-top:4px;">Available placeholders (click to insert):</div>
            <div class="better-img-gen-ref-panel" id="better-img-gen-placeholder-ref">
                ${PLACEHOLDERS.map(p => `<div class="better-img-gen-ref-item" data-placeholder="${p}"><code>${p}</code></div>`).join('')}
            </div>
        </div>

        <div class="better-img-gen-section">
            <div class="better-img-gen-section-title">⚙ Generation Settings</div>
            <div class="better-img-gen-settings-grid">
                ${select('Model', 'model', s.cachedModels, '— Select —')}
                ${baseModelSelect()}
                ${select('VAE', 'vae', s.cachedVAEs, '— None —')}
                ${select('Sampler', 'sampler', s.cachedSamplers, '— Default —')}
                ${select('Scheduler', 'scheduler', s.cachedSchedulers, '— Default —')}
                ${number('Steps', 'steps', 'min="1" max="150"')}
                ${number('CFG Scale', 'cfgScale', 'min="1" max="30" step="0.5"')}
                ${number('Width', 'width', 'min="64" max="2048" step="64"')}
                ${number('Height', 'height', 'min="64" max="2048" step="64"')}
                ${number('Denoising Strength', 'denoisingStrength', 'min="0" max="1" step="0.05"')}
                ${number('Seed (-1 = random)', 'seed', 'min="-1" max="2147483647"')}
                ${number('CLIP Skip', 'clipSkip', 'min="1" max="12"')}
            </div>
        </div>

        <div class="better-img-gen-section">
            <div class="better-img-gen-section-title">✏ Prompt Modifiers</div>
            <div class="better-img-gen-field" style="margin-bottom:8px;">
                <label>Style Prefix (prepended to every positive prompt)</label>
                <textarea class="better-img-gen-textarea" data-draft-key="stylePrefix" rows="2">${escapeHtml(c.stylePrefix)}</textarea>
            </div>
            <div class="better-img-gen-field">
                <label>Negative Prompt</label>
                <textarea class="better-img-gen-textarea" data-draft-key="negativePrompt" rows="2">${escapeHtml(c.negativePrompt)}</textarea>
            </div>
        </div>
    `;
}

function buildModesPanel(c) {
    const templateOptions = templateOptionsHtml();
    const flag = (mode, field, label) => `
        <label class="better-img-gen-checkbox">
            <input type="checkbox" data-mode-field="${field}"${mode[field] ? ' checked' : ''}${mode.fixedKey ? ' disabled' : ''}>
            ${label}
        </label>`;

    const cards = c.modes.map(m => `
        <div class="better-img-gen-card" data-mode-id="${escapeHtml(m.id)}">
            <div class="better-img-gen-card-header">
                <span class="better-img-gen-card-title">
                    <span class="better-img-gen-mode-title">${escapeHtml(m.name)}</span>
                    ${m.fixedKey ? '<span class="better-img-gen-badge">fixed</span>' : ''}
                </span>
                <span class="better-img-gen-card-toggle">▶</span>
            </div>
            <div class="better-img-gen-card-body">
                ${m.fixedKey ? '' : `
                <div class="better-img-gen-field" style="margin-bottom:8px;">
                    <label>Mode Name</label>
                    <input type="text" class="better-img-gen-input" data-mode-field="name" value="${escapeHtml(m.name)}">
                </div>`}
                <div class="better-img-gen-field" style="margin-bottom:8px;">
                    <label>LLM Instruction</label>
                    <textarea class="better-img-gen-textarea" data-mode-field="instruction" rows="6"
                              placeholder="Enter the LLM instruction for this mode...">${escapeHtml(m.instruction)}</textarea>
                </div>
                <div class="better-img-gen-mode-flags">
                    ${flag(m, 'needsCharacter', 'Asks for a character name')}
                    ${flag(m, 'needsFreeText', 'Asks for a prompt')}
                    ${flag(m, 'usesChatContext', 'Sends the chat')}
                </div>
                <div class="better-img-gen-mode-actions">
                    <select class="better-img-gen-select better-img-gen-mode-load-template">
                        <option value="">Load text from template…</option>
                        ${templateOptions}
                    </select>
                    ${m.fixedKey ? '' : '<button class="better-img-gen-btn better-img-gen-btn-danger better-img-gen-mode-delete">Delete</button>'}
                </div>
            </div>
        </div>
    `).join('');

    return `
        ${panelHeader('💬', 'Modes', 'draft')}
        <div class="better-img-gen-section">
            <div class="better-img-gen-section-subtitle">
                The generate dialog lists these modes. The four fixed modes are in every config; add your own below.
                [[prompt]] is replaced by the text typed in the dialog and [[CharacterName]] by the character name.
                ${c.dialect === 'tags' ? 'Ask the LLM to write each character as [[Name]] so their stored tags are added.' : ''}
                [[loras]] is replaced by the themes of the universal trigger LoRAs this config's base model can
                use, so the LLM can aim for their keywords — fill in "Use when" on a row under ⚡ Trigger LoRAs
                to describe it.
            </div>
            <div id="better-img-gen-mode-list">${cards}</div>
            <div class="better-img-gen-mode-actions">
                <select class="better-img-gen-select" id="better-img-gen-new-mode-template">
                    <option value="">Blank</option>
                    ${templateOptions}
                </select>
                <button class="better-img-gen-btn better-img-gen-btn-primary" id="better-img-gen-add-mode">+ New Mode</button>
            </div>
        </div>
        ${buildModeGuidancePreview(c)}
    `;
}

/**
 * The preview of what `[[loras]]` currently expands to, and which modes would
 * receive it.
 *
 * It lives here rather than on either LoRA panel because both halves of the
 * answer are this config's: which trigger LoRAs its base model can use, and
 * which of its modes contain the placeholder at all (Q30). Without it the
 * feature is invisible until a generation runs, and a row left out for want of
 * a keyword looks like a bug.
 */
function buildModeGuidancePreview(c) {
    const rows = getStoredSettings().triggerLoras || [];
    const lines = loraGuidanceLines(rows, c.baseModel);
    const unnameable = unnameableTriggerLoras(rows, c.baseModel);
    const offBase = rows.filter(r => r.on && r.model && String(r.useWhen || '').trim()
        && !r.bases.includes(c.baseModel)).length;
    const usedBy = (c.modes || []).filter(m => String(m.instruction || '').includes('[[loras]]'));

    const body = lines.length
        ? lines.map(l => `<div class="better-img-gen-guide-line">${escapeHtml(l)}</div>`).join('')
        : '<div class="better-img-gen-guide-empty">Nothing — no trigger LoRA for '
            + `${escapeHtml(baseModelLabel(c.baseModel))} has both keywords and <em>Use when</em>.</div>`;

    const reach = usedBy.length
        ? `Reaches the LLM in ${usedBy.length} mode${usedBy.length === 1 ? '' : 's'}: `
            + usedBy.map(m => escapeHtml(m.name)).join(', ') + '.'
        : 'No mode contains [[loras]], so this list reaches nothing. Add it to a mode above.';
    const warn = unnameable.length
        ? ` <span class="better-img-gen-option-missing">⚠ ${unnameable.length} row`
            + `${unnameable.length === 1 ? '' : 's'} left out for want of a keyword.</span>`
        : '';
    const other = offBase
        ? ` ${offBase} described row${offBase === 1 ? '' : 's'} hidden: for other base models.`
        : '';

    return `
        <div class="better-img-gen-section" id="better-img-gen-lora-guide">
            <div class="better-img-gen-section-title">What [[loras]] expands to for this config</div>
            <div class="better-img-gen-guide-preview">${body}</div>
            <div class="better-img-gen-field-hint">${reach}${warn}${other}</div>
        </div>
    `;
}

/** Redraw that preview in place, from wherever the draft was changed. */
function refreshModeGuidancePreview() {
    const el = document.getElementById('better-img-gen-lora-guide');
    if (el && configDraft) el.outerHTML = buildModeGuidancePreview(configDraft);
}

/** "3 on · 1 off or unset" for the Style LoRAs panel. */
function loraSummaryText(rules) {
    if (!rules || rules.length === 0) return '';
    const on = rules.filter(r => r.on && r.model).length;
    return `${on} on · ${rules.length - on} off or unset`;
}

/** `0.40` or `0.40 / 0.20` when the strengths are unlinked. */
function loraStrengthLabel(rule) {
    const sm = loraStrength(rule.sm).toFixed(2);
    if (rule.linked) return sm;
    return `${sm} / ${loraClipStrength(rule).toFixed(2)}`;
}

/** One strength control: a slider and a number box driving the same field. */
function loraStrengthField(label, field, value, attr = 'data-lora-field') {
    const v = loraStrength(value);
    return `
        <div class="better-img-gen-lora-strength">
            <label>${label}</label>
            <input type="range" class="better-img-gen-range" ${attr}="${field}"
                   min="-1" max="2" step="0.05" value="${v}">
            <input type="number" class="better-img-gen-input better-img-gen-lora-number"
                   ${attr}="${field}" min="${LORA_STRENGTH_MIN}" max="${LORA_STRENGTH_MAX}"
                   step="0.05" value="${v}">
        </div>
    `;
}

/**
 * The chosen activation tags as chips, with the button that opens the picker.
 *
 * "Activation tags", not "trigger words": on a screen where a trigger LoRA
 * fires on a trigger keyword, a third sense of the word is one too many (Q31).
 * The stored field is still `triggers` — this is the label, not the data.
 */
function loraActivationStrip(rule, pickClass) {
    const triggers = splitLoraList(rule.triggers);
    const chips = triggers.length
        ? triggers.map(t => `<span class="better-img-gen-chip-sm">${escapeHtml(t)}</span>`).join('')
        : '<span class="better-img-gen-chip-none">none chosen</span>';
    return `
        <div class="better-img-gen-trigger-strip">
            ${chips}
            <button class="better-img-gen-btn better-img-gen-btn-small ${pickClass}"
                    ${rule.model ? '' : 'disabled title="Choose a LoRA first."'}>Pick from file…</button>
        </div>
    `;
}

// ── Style LoRAs panel (per config) ────────────────────────

function buildLoraCard(rule, s, index, total) {
    return `
        <div class="better-img-gen-card better-img-gen-lora-card${rule.on ? '' : ' off'}" data-lora-id="${escapeHtml(rule.id)}">
            <div class="better-img-gen-card-header">
                <span class="better-img-gen-card-title">
                    <label class="better-img-gen-checkbox" title="Switch this LoRA on or off">
                        <input type="checkbox" data-lora-field="on"${rule.on ? ' checked' : ''}>
                    </label>
                    ${loraTitleHtml(rule.model)}
                    <span class="better-img-gen-badge better-img-gen-lora-mode-badge always">always</span>
                    <span class="better-img-gen-lora-readout">${escapeHtml(loraStrengthLabel(rule))}</span>
                </span>
                <span class="better-img-gen-lora-controls">
                    <button class="better-img-gen-btn better-img-gen-btn-small better-img-gen-lora-move"
                            data-dir="-1" title="Move up"${index === 0 ? ' disabled' : ''}>↑</button>
                    <button class="better-img-gen-btn better-img-gen-btn-small better-img-gen-lora-move"
                            data-dir="1" title="Move down"${index === total - 1 ? ' disabled' : ''}>↓</button>
                    <button class="better-img-gen-btn better-img-gen-btn-small better-img-gen-btn-danger better-img-gen-lora-remove"
                            title="Remove this LoRA">✕</button>
                    <span class="better-img-gen-card-toggle">▶</span>
                </span>
            </div>
            <div class="better-img-gen-card-body">
                <div class="better-img-gen-field" style="margin-bottom:8px;">
                    <label>LoRA</label>
                    ${loraSelectHtml(s.cachedLoRAs, rule.model, 'data-lora-field="model"')}
                </div>
                ${loraNicknameField(rule.model)}
                ${loraStrengthField('Strength', 'sm', rule.sm)}
                <label class="better-img-gen-checkbox" style="margin:4px 0 8px;">
                    <input type="checkbox" data-lora-field="linked"${rule.linked ? ' checked' : ''}>
                    Use one strength for both model and CLIP
                </label>
                <div class="better-img-gen-lora-clip"${rule.linked ? ' hidden' : ''}>
                    ${loraStrengthField('CLIP strength', 'sc', rule.sc)}
                </div>
                <div class="better-img-gen-field" style="margin-bottom:0;">
                    <label>Activation tags</label>
                    ${loraActivationStrip(rule, 'better-img-gen-lora-pick')}
                    <div class="better-img-gen-field-hint">Prepended to the positive prompt whenever this LoRA applies. Skipped if the prompt already contains them.</div>
                </div>
            </div>
        </div>
    `;
}

function buildLoraPanel(c) {
    const s = getStoredSettings();
    const rules = c.loraRules || [];
    const cards = rules.map((rule, i) => buildLoraCard(rule, s, i, rules.length)).join('');

    return `
        ${panelHeader('🎨', 'Style LoRAs', 'draft')}
        <div class="better-img-gen-section">
            <div class="better-img-gen-section-subtitle">
                The LoRAs that give this config its look. Every one of them applies to <b>every image</b> this
                config makes — a LoRA that should wait for a keyword belongs under ⚡ Trigger LoRAs instead,
                where every config can use it. Chained in the order listed, before any trigger LoRA.
            </div>
            <div class="better-img-gen-lora-summary" id="better-img-gen-lora-summary">${loraSummaryText(rules)}</div>
            <div class="better-img-gen-filterbar">
                <input type="text" class="better-img-gen-input" id="better-img-gen-lora-filter"
                       placeholder="Filter this stack…">
                <button class="better-img-gen-btn better-img-gen-btn-small" id="better-img-gen-lora-collapse">Collapse all</button>
                <button class="better-img-gen-btn better-img-gen-btn-primary" id="better-img-gen-add-lora-rule">+ Add LoRA</button>
            </div>
            <div id="better-img-gen-lora-list">
                ${cards || '<p style="color:#8a7a60;">No LoRAs yet. Press "+ Add LoRA" to build a stack.</p>'}
            </div>
        </div>
    `;
}

// ── Trigger LoRAs panel (universal) ───────────────────────
//
// Universal data, so this panel writes straight to the stored settings like
// the other universal panels: there is no draft to save or revert, because a
// row here belongs to no one config.

/**
 * The base models worth showing as chips: the ones this row is for, the ones
 * any other row uses, and the ones the user's configs are set to. The rest of
 * the nineteen go in the dropdown beside them — a row of nineteen chips is a
 * wall, and almost all of it is bases this user does not own a model for.
 */
function visibleBaseModels(row) {
    const s = getStoredSettings();
    const seen = new Set(row?.bases || []);
    for (const other of s.triggerLoras || []) for (const id of other.bases || []) seen.add(id);
    for (const record of Object.values(s.characterTags || {})) {
        for (const id of (record?.bases || [])) seen.add(id);
    }
    for (const config of s.configs || []) if (config.baseModel) seen.add(config.baseModel);
    return BASE_MODELS.filter(id => seen.has(id));
}

/**
 * The base multi-select: toggle chips, plus a dropdown for the rest.
 *
 * `attr` is the field namespace of whatever owns the chips — a trigger row or
 * a character — so one control serves both without the two panels' handlers
 * ever seeing each other's events.
 */
function baseChipsHtml(bases, attr) {
    const here = savedActiveConfig()?.baseModel;
    const shown = visibleBaseModels({ bases });
    const chips = shown.map(id => `
        <span class="better-img-gen-base-chip${bases.includes(id) ? ' on' : ''}${id === here ? ' here' : ''}"
              data-base-id="${escapeHtml(id)}"
              title="${id === here ? 'The active config’s base model' : 'Click to toggle'}">${escapeHtml(baseModelLabel(id))}</span>`).join('');
    const rest = BASE_MODELS.filter(id => !shown.includes(id))
        .map(id => `<option value="${escapeHtml(id)}">${escapeHtml(baseModelLabel(id))}</option>`).join('');
    return `
        <div class="better-img-gen-base-chips">
            ${chips}
            <select class="better-img-gen-select better-img-gen-base-add" ${attr}="addBase">
                <option value="">+ another base…</option>
                ${rest}
            </select>
        </div>
    `;
}

function triggerBaseChips(row) {
    return baseChipsHtml(row.bases, 'data-trigger-field');
}

/** Is this a row with a condition written but no keyword to name it by? */
function triggerNeedsKeyword(row) {
    return String(row.useWhen || '').trim() !== '' && splitLoraList(row.keywords).length === 0;
}

/**
 * The line this row would contribute to `[[loras]]`, with both halves stubbed
 * when empty so the shape is visible before either is filled in.
 */
function triggerGuidanceSample(row) {
    const keywords = splitLoraList(row.keywords).join(', ') || 'keywords';
    return `${keywords} - ${String(row.useWhen || '').trim() || 'your text here'}`;
}

/** What the collapsed header says about where this row can fire. */
function triggerBaseSummary(row) {
    if (!row.bases.length) return 'no base model';
    return row.bases.map(baseModelLabel).join(', ');
}

/**
 * The header badges. A dead row is marked first and in red: it is switched on,
 * it looks finished, and it can never do anything (Q26).
 */
function triggerBadges(row) {
    const out = [];
    if (row.on && row.model && row.bases.length === 0) {
        out.push('<span class="better-img-gen-badge better-img-gen-lora-guide-badge needs-keyword"'
            + ' title="No base model ticked, so this row can never fire">no base · never fires</span>');
    }
    if (guidedTriggerLoras([row], savedActiveConfig()?.baseModel).length > 0) {
        out.push('<span class="better-img-gen-badge better-img-gen-lora-guide-badge guided"'
            + ' title="Described to the LLM by [[loras]] for the active config">guided</span>');
    } else if (triggerNeedsKeyword(row)) {
        out.push('<span class="better-img-gen-badge better-img-gen-lora-guide-badge needs-keyword"'
            + ' title="Has a condition but no keyword to name it by">needs a keyword</span>');
    }
    return out.join('');
}

function buildTriggerCard(row, s, index, total) {
    return `
        <div class="better-img-gen-card better-img-gen-lora-card better-img-gen-trigger-card${row.on ? '' : ' off'}" data-trigger-id="${escapeHtml(row.id)}">
            <div class="better-img-gen-card-header">
                <span class="better-img-gen-card-title">
                    <label class="better-img-gen-checkbox" title="Switch this LoRA on or off">
                        <input type="checkbox" data-trigger-field="on"${row.on ? ' checked' : ''}>
                    </label>
                    ${loraTitleHtml(row.model)}
                    ${triggerBadges(row)}
                    <span class="better-img-gen-base-summary">for ${escapeHtml(triggerBaseSummary(row))}</span>
                    <span class="better-img-gen-lora-readout">${escapeHtml(loraStrengthLabel(row))}</span>
                </span>
                <span class="better-img-gen-lora-controls">
                    <button class="better-img-gen-btn better-img-gen-btn-small better-img-gen-trigger-move"
                            data-dir="-1" title="Move up"${index === 0 ? ' disabled' : ''}>↑</button>
                    <button class="better-img-gen-btn better-img-gen-btn-small better-img-gen-trigger-move"
                            data-dir="1" title="Move down"${index === total - 1 ? ' disabled' : ''}>↓</button>
                    <button class="better-img-gen-btn better-img-gen-btn-small better-img-gen-btn-danger better-img-gen-trigger-remove"
                            title="Remove this LoRA">✕</button>
                    <span class="better-img-gen-card-toggle">▶</span>
                </span>
            </div>
            <div class="better-img-gen-card-body">
                <div class="better-img-gen-field" style="margin-bottom:8px;">
                    <label>LoRA</label>
                    ${loraSelectHtml(s.cachedLoRAs, row.model, 'data-trigger-field="model"')}
                </div>
                ${loraNicknameField(row.model)}
                <div class="better-img-gen-field" style="margin-bottom:8px;">
                    <label>Base models this LoRA is for</label>
                    ${triggerBaseChips(row)}
                    <div class="better-img-gen-field-hint">
                        Only fires for a config whose base model is ticked here. The chip outlined in green is the
                        active config’s.
                    </div>
                    <div class="better-img-gen-field-warn better-img-gen-trigger-nobase"${row.bases.length ? ' hidden' : ''}>
                        ⚠ Nothing ticked, so this row can never fire. Tick the bases its file was trained for.
                    </div>
                </div>
                <div class="better-img-gen-field" style="margin-bottom:8px;">
                    <label>Trigger keywords</label>
                    <input type="text" class="better-img-gen-input" data-trigger-field="keywords"
                           value="${escapeHtml(row.keywords || '')}" placeholder="dungeon, dungeon crawl, crypt">
                    <div class="better-img-gen-field-hint">Any one of these in the prompt switches this LoRA on. Matched as whole words.</div>
                </div>
                <div class="better-img-gen-field" style="margin-bottom:8px;">
                    <label>Use when</label>
                    <textarea class="better-img-gen-textarea better-img-gen-lora-usewhen" data-trigger-field="useWhen" rows="2"
                              placeholder="the location is a dungeon, cellar or crypt">${escapeHtml(row.useWhen || '')}</textarea>
                    <div class="better-img-gen-field-hint">
                        The condition, in your own words. Sent to the LLM as
                        <code class="better-img-gen-lora-sent better-img-gen-trigger-sent">${escapeHtml(triggerGuidanceSample(row))}</code>,
                        so the keyword it is told to write is the one above. Only reaches the LLM in a mode whose
                        instruction contains [[loras]]. Leave it empty to keep this row off the list.
                    </div>
                    <div class="better-img-gen-field-warn better-img-gen-trigger-nokw"${triggerNeedsKeyword(row) ? '' : ' hidden'}>
                        ⚠ No trigger keywords on this row, so there is nothing to name it by — it cannot be listed to the LLM.
                    </div>
                </div>
                ${loraStrengthField('Strength', 'sm', row.sm)}
                <label class="better-img-gen-checkbox" style="margin:4px 0 8px;">
                    <input type="checkbox" data-trigger-field="linked"${row.linked ? ' checked' : ''}>
                    Use one strength for both model and CLIP
                </label>
                <div class="better-img-gen-lora-clip"${row.linked ? ' hidden' : ''}>
                    ${loraStrengthField('CLIP strength', 'sc', row.sc)}
                </div>
                <div class="better-img-gen-field" style="margin-bottom:0;">
                    <label>Activation tags</label>
                    ${loraActivationStrip(row, 'better-img-gen-trigger-pick')}
                    <div class="better-img-gen-field-hint">Prepended to the positive prompt whenever this LoRA applies. Skipped if the prompt already contains them.</div>
                </div>
            </div>
        </div>
    `;
}

/** "2 usable with Illustrious · 1 can never fire" — what this config sees. */
function triggerSummaryText(rows) {
    if (!rows.length) return '';
    const config = savedActiveConfig();
    const usable = eligibleTriggerLoras(rows, config?.baseModel).length;
    const dead = deadTriggerLoras(rows).length;
    return `${rows.length} trigger LoRA${rows.length === 1 ? '' : 's'}`
        + ` · ${usable} usable with ${baseModelLabel(config?.baseModel)} ("${config?.name || ''}")`
        + (dead ? ` · ${dead} can never fire` : '');
}

function buildTriggerPanel() {
    const s = getStoredSettings();
    const rows = s.triggerLoras || [];
    const cards = rows.map((row, i) => buildTriggerCard(row, s, i, rows.length)).join('');

    return `
        ${panelHeader('⚡', 'Trigger LoRAs', 'live')}
        <div class="better-img-gen-section">
            <div class="better-img-gen-section-subtitle">
                Content LoRAs shared by every config: each one waits for one of its keywords to appear in the
                prompt, and only fires for a config whose <b>base model</b> it is ticked for. Nothing here is
                stored per config — the only thing a config decides is which base model it is, under ⚙ Generation.
                Firing rows are chained after that config’s style LoRAs.
            </div>
            <div class="better-img-gen-lora-summary" id="better-img-gen-trigger-summary">${escapeHtml(triggerSummaryText(rows))}</div>
            <div class="better-img-gen-filterbar">
                <input type="text" class="better-img-gen-input" id="better-img-gen-trigger-filter"
                       placeholder="Filter trigger LoRAs…">
                <button class="better-img-gen-btn better-img-gen-btn-small" id="better-img-gen-trigger-collapse">Collapse all</button>
                <button class="better-img-gen-btn better-img-gen-btn-primary" id="better-img-gen-add-trigger">+ Add LoRA</button>
            </div>
            <div id="better-img-gen-trigger-list">
                ${cards || '<p style="color:#8a7a60;">No trigger LoRAs yet. Press "+ Add LoRA" to add one.</p>'}
            </div>
        </div>
    `;
}

/**
 * The rows of the Add-LoRA picker, filtered by the search box. LoRAs already in
 * the stack are listed but ticked out, so the list stays a complete picture of
 * what is installed.
 */
function loraPickerRows(filter, inStackModels) {
    const inStack = inStackModels instanceof Set
        ? inStackModels
        : new Set((configDraft?.loraRules || []).map(r => r.model).filter(Boolean));
    const labels = getStoredSettings().loraLabels;
    const all = serverOptions(getStoredSettings().cachedLoRAs, '').map(o => o.value);
    // Searching matches the nickname as well as the path: a LoRA you have
    // named is one you will go looking for by that name.
    const shown = all.filter(f => loraMatchesText(f, labels, filter));

    const rows = shown.map(f => {
        const parts = f.replace(/\\/g, '/').split('/');
        const folder = parts.length > 1 ? `${parts.slice(0, -1).join('/')}/` : '';
        const added = inStack.has(f);
        return `
            <label class="better-img-gen-pick${added ? ' added' : ''}">
                <input type="checkbox" value="${escapeHtml(f)}"${added ? ' disabled' : ''}>
                ${loraThumbHtml(f, 'better-img-gen-pick-thumb')}
                <span class="better-img-gen-pick-names">
                    <span class="better-img-gen-pick-name">${escapeHtml(loraLabel(f, labels))}</span>
                    <span class="better-img-gen-pick-file">${escapeHtml(folder)}${escapeHtml(loraDisplayName(f))}</span>
                </span>
                ${added ? '<span class="better-img-gen-pick-note">in stack</span>' : ''}
            </label>`;
    }).join('');

    return {
        html: rows || `<div class="better-img-gen-pick-empty">${all.length
            ? 'No LoRA matches that search.'
            : 'No LoRAs cached yet. Press Test Connection on the Server panel first.'}</div>`,
        note: all.length
            ? `${shown.length} of ${all.length} installed LoRAs shown`
            : '',
    };
}

/**
 * The Add-LoRA picker: a searchable, multi-select list of everything the server
 * reported.
 *
 * @param {Set<string>} [inStackModels] what is already in the stack being added
 *   to, so it can be listed but ticked out. Defaults to the settings draft's.
 * @param {string} [title] the dialog title, since the workbench adds to an
 *   image's stack rather than to the config.
 * @returns {Promise<string[]>} the chosen filenames, empty when cancelled.
 */
function askLoraFiles(inStackModels, title = 'Add LoRAs to this config') {
    return new Promise(resolve => {
        const first = loraPickerRows('', inStackModels);
        const $dlg = $(`
            <div class="better-img-gen-dialog">
                <div class="better-img-gen-field-hint" style="margin:0 0 9px;">
                    Tick as many as you like, then add them in one go.
                </div>
                <input type="text" class="better-img-gen-input" id="better-img-gen-pick-search"
                       placeholder="Search your installed LoRAs…" style="margin-bottom:9px;">
                <div class="better-img-gen-picklist" id="better-img-gen-pick-list">${first.html}</div>
                <div class="better-img-gen-pick-count" id="better-img-gen-pick-count">${escapeHtml(first.note)}</div>
            </div>
        `).appendTo('body');
        hydrateLoraThumbs($dlg[0]);

        let chosen = [];
        const add = () => {
            chosen = $dlg.find('#better-img-gen-pick-list input:checked').map((_, el) => el.value).get();
            $dlg.dialog('close');
        };

        // Ticks live in the DOM, so re-rendering the list on every keystroke
        // would throw them away. Remember them and put them back.
        $dlg.on('input', '#better-img-gen-pick-search', function () {
            const ticked = new Set($dlg.find('#better-img-gen-pick-list input:checked').map((_, el) => el.value).get());
            const next = loraPickerRows(this.value, inStackModels);
            $dlg.find('#better-img-gen-pick-list').html(next.html);
            $dlg.find('#better-img-gen-pick-count').text(next.note);
            $dlg.find('#better-img-gen-pick-list input').each((_, el) => {
                if (ticked.has(el.value)) el.checked = true;
            });
            hydrateLoraThumbs($dlg.find('#better-img-gen-pick-list')[0]);
        });

        $dlg.dialog({
            dialogClass: 'better-img-gen-dialog',
            title,
            modal: true,
            width: 560,
            height: 520,
            buttons: [
                { text: 'Add selected', click: add },
                { text: 'Cancel', click: () => $dlg.dialog('close') },
            ],
            close: () => {
                $dlg.dialog('destroy').remove();
                resolve(chosen);
            },
        });
        $dlg.find('#better-img-gen-pick-search').trigger('focus');
    });
}

/** The chips of the activation-tag dialog, once the file's metadata is in. */
function triggerChipsHtml(meta, selected) {
    const rows = markLikelyTriggers(meta?.tags);
    if (rows.length === 0) {
        return `<div class="better-img-gen-field-hint">
            This LoRA has no tag data in its file, so there is nothing to suggest. Type the
            activation tags yourself below.
        </div>`;
    }
    const picked = new Set(selected);
    return rows.map(r => {
        const sel = picked.has(r.tag);
        const classes = ['better-img-gen-chip', sel ? 'sel' : '', r.likely && !sel ? 'likely' : '']
            .filter(Boolean).join(' ');
        return `<span class="${classes}" data-trigger="${escapeHtml(r.tag)}">${escapeHtml(r.tag)}<span class="better-img-gen-chip-n">${r.count}</span></span>`;
    }).join('');
}

/** The dialog's subtitle: what the file itself says about the LoRA. */
function triggerMetaHtml(filename, meta) {
    const file = `<div class="better-img-gen-dlg-file">${escapeHtml(filename)}</div>`;
    if (!meta) return file;
    const bits = [meta.arch, meta.dim ? `rank ${meta.dim} / α${meta.alpha}` : '', meta.images ? `${meta.images} training images` : '', meta.date]
        .filter(Boolean).map(b => escapeHtml(String(b)));
    return (bits.length ? `<div>${bits.join(' · ')}</div>` : '') + file;
}

/**
 * The activation-tag dialog: the LoRA's own tag frequencies, read from the
 * file, with the counts shown so a real activation tag can be told from
 * subject matter.
 *
 * @returns {Promise<string[]|null>} the chosen tags, or null when cancelled.
 */
function askLoraTriggers(filename, selected) {
    return new Promise(resolve => {
        const $dlg = $(`
            <div class="better-img-gen-dialog">
                <div class="better-img-gen-dlg-meta" id="better-img-gen-trig-meta">${triggerMetaHtml(filename, null)}</div>
                <div class="better-img-gen-dlg-label">
                    Activation tags
                    <button class="better-img-gen-btn-link" id="better-img-gen-trig-all">all</button>
                    <button class="better-img-gen-btn-link" id="better-img-gen-trig-none">none</button>
                </div>
                <div class="better-img-gen-field-hint" style="margin:0 0 9px;">
                    Tap the ones you want. They are added to the prompt whenever this LoRA applies.
                    The number is how many training images carried that tag — a real activation tag
                    is usually a made-up word on nearly every image.
                </div>
                <div class="better-img-gen-chips" id="better-img-gen-trig-chips">
                    <span class="better-img-gen-field-hint">Reading the file…</span>
                </div>
                <div class="better-img-gen-field" style="margin-top:12px;">
                    <label>Or type your own</label>
                    <input type="text" class="better-img-gen-input" id="better-img-gen-trig-manual"
                           placeholder="comma separated">
                </div>
            </div>
        `).appendTo('body');

        let result = null;
        const save = () => {
            const chips = $dlg.find('#better-img-gen-trig-chips .better-img-gen-chip.sel')
                .map((_, el) => el.dataset.trigger).get();
            const typed = splitLoraList($dlg.find('#better-img-gen-trig-manual').val());
            result = [...new Set([...chips, ...typed])];
            $dlg.dialog('close');
        };

        $dlg.on('click', '.better-img-gen-chip', function () { $(this).toggleClass('sel'); });
        $dlg.on('click', '#better-img-gen-trig-all', () => $dlg.find('.better-img-gen-chip').addClass('sel'));
        $dlg.on('click', '#better-img-gen-trig-none', () => $dlg.find('.better-img-gen-chip').removeClass('sel'));

        $dlg.dialog({
            dialogClass: 'better-img-gen-dialog',
            title: `Activation tags — ${loraName(filename)}`,
            modal: true,
            width: 560,
            height: 520,
            buttons: [
                { text: 'Use these', click: save },
                { text: 'Cancel', click: () => $dlg.dialog('close') },
            ],
            close: () => {
                $dlg.dialog('destroy').remove();
                resolve(result);
            },
        });

        // The metadata read is a round trip to ComfyUI, so the dialog opens
        // first and fills in when the answer lands.
        fetchLoraMetadata(getStoredSettings().comfyuiUrl, filename).then(meta => {
            if (!$dlg.closest('body').length) return; // closed while we waited
            $dlg.find('#better-img-gen-trig-meta').html(triggerMetaHtml(filename, meta));
            $dlg.find('#better-img-gen-trig-chips').html(triggerChipsHtml(meta, selected));
        }).catch(err => {
            console.warn('[BetterImgGen] LoRA metadata read failed:', err);
            $dlg.find('#better-img-gen-trig-chips').html(
                '<span class="better-img-gen-field-hint">Could not read the file from ComfyUI. '
                + 'Type the activation tags yourself below.</span>');
        });
    });
}

function buildTemplatesPanel() {
    const templates = getStoredSettings().promptTemplates || [];
    const cards = templates.map(t => `
        <div class="better-img-gen-card" data-template-id="${escapeHtml(t.id)}">
            <div class="better-img-gen-card-header">
                <span class="better-img-gen-card-title">
                    <span class="better-img-gen-template-title">${escapeHtml(t.name)}</span>
                    ${t.locked ? '<span class="better-img-gen-badge">standard</span>' : ''}
                </span>
                <span class="better-img-gen-card-toggle">▶</span>
            </div>
            <div class="better-img-gen-card-body">
                <div class="better-img-gen-field" style="margin-bottom:8px;">
                    <label>Template Name</label>
                    <input type="text" class="better-img-gen-input" data-template-field="name"
                           value="${escapeHtml(t.name)}" placeholder="Template name">
                </div>
                <div class="better-img-gen-field" style="margin-bottom:8px;">
                    <label>LLM Instruction</label>
                    <textarea class="better-img-gen-textarea" data-template-field="instruction" rows="4"
                              placeholder="Enter LLM instruction for prompt generation...">${escapeHtml(t.instruction)}</textarea>
                </div>
                ${t.locked ? '' : '<button class="better-img-gen-btn better-img-gen-btn-danger better-img-gen-template-delete">Delete</button>'}
            </div>
        </div>
    `).join('');

    return `
        ${panelHeader('📋', 'Templates', 'live')}
        <div class="better-img-gen-section">
            <div class="better-img-gen-section-subtitle">
                A library of instructions to start modes from. Loading a template into a mode copies its text;
                editing the template later does not change that mode.
            </div>
            <button class="better-img-gen-btn better-img-gen-btn-primary" id="better-img-gen-new-template" style="margin-bottom:8px;">+ New Template</button>
            <div id="better-img-gen-template-list">
                ${cards || '<p style="color:#8a7a60;">No templates yet. Click "New Template" to create one.</p>'}
            </div>
        </div>
    `;
}

// ── Characters panel (universal) ──────────────────────────
//
// A character is their tags and, optionally, one LoRA of their own. The LoRA
// lives here rather than in either LoRA panel because it is keyed to the
// character: it loads when they turn up in a prompt, and its keyword goes in
// where their tags are substituted.

/** Characters whose empty LoRA slot the user has opened. UI state only. */
const characterLoraSlots = new Set();

/**
 * Whether the "All other characters" list is open. Panel state rather than
 * stored settings: it is about where the user is looking right now, and a
 * rebuild would otherwise throw them out of it on every edit.
 */
let charactersListOpen = false;

/** Header badges: what is stored, and whether the LoRA can load here. */
function characterBadges(c, baseModel) {
    const hasTags = !!c.tags.trim();
    const out = [`<span class="better-img-gen-badge ${hasTags ? 'has-tags' : 'no-tags'}">`
        + `${hasTags ? 'Tags Set' : 'No Tags'}</span>`];
    if (!c.model) return out.join('');

    if (!c.on) {
        out.push('<span class="better-img-gen-badge better-img-gen-char-badge">LoRA off</span>');
    } else if (c.bases.length === 0) {
        out.push('<span class="better-img-gen-badge better-img-gen-char-badge never"'
            + ' title="No base model ticked, so this LoRA can never load">no base · never loads</span>');
    } else if (characterLoraApplies(c, baseModel)) {
        out.push('<span class="better-img-gen-badge better-img-gen-char-badge on"'
            + ' title="Loads for the active config when this character is in a prompt">LoRA</span>');
    } else {
        out.push('<span class="better-img-gen-badge better-img-gen-char-badge other"'
            + ` title="Trained for ${escapeHtml(c.bases.map(baseModelLabel).join(', '))}">other base</span>`);
    }
    return out.join('');
}

/** The LoRA half of a character card, or the button that opens it. */
function characterLoraBlock(name, c, s, baseModel) {
    if (!c.model && !characterLoraSlots.has(name)) {
        return '<button class="better-img-gen-btn better-img-gen-char-lora-add">'
            + '+ Add a character LoRA</button>';
    }
    const applies = characterLoraApplies(c, baseModel);
    return `
        <div class="better-img-gen-char-lora">
            <div class="better-img-gen-char-lora-head">
                <span class="better-img-gen-char-lora-label">Character LoRA</span>
                ${c.model ? loraTitleHtml(c.model) : ''}
            </div>
            <div class="better-img-gen-field" style="margin-bottom:8px;">
                <label>LoRA</label>
                ${loraSelectHtml(s.cachedLoRAs, c.model, 'data-char-field="model"')}
            </div>
            ${loraNicknameField(c.model)}
            <div class="better-img-gen-field" style="margin-bottom:8px;">
                <label>Keyword</label>
                <input type="text" class="better-img-gen-input" data-char-field="keyword"
                       value="${escapeHtml(c.keyword)}" placeholder="the token this LoRA answers to">
                <div class="better-img-gen-field-hint">
                    Put into the prompt where ${escapeHtml(name)}’s tags go, in front of them — not at the front
                    of the whole prompt, so in an image of several people it stays with them. Leave it empty for
                    a LoRA that needs no keyword.
                </div>
            </div>
            <div class="better-img-gen-field" style="margin-bottom:8px;">
                <label>Base models this LoRA is for</label>
                ${baseChipsHtml(c.bases, 'data-char-field')}
                <div class="better-img-gen-field-hint">
                    A config on any other base still gets the tags, and skips the LoRA. The chip outlined in
                    green is the active config’s.
                </div>
                <div class="better-img-gen-field-warn"${c.bases.length ? ' hidden' : ''}>
                    ⚠ Nothing ticked, so this LoRA can never load. Tick the bases its file was trained for.
                </div>
            </div>
            ${loraStrengthField('Strength', 'sm', c.sm, 'data-char-field')}
            <label class="better-img-gen-checkbox" style="margin:4px 0 8px;">
                <input type="checkbox" data-char-field="linked"${c.linked ? ' checked' : ''}>
                Use one strength for both model and CLIP
            </label>
            <div class="better-img-gen-char-clip"${c.linked ? ' hidden' : ''}>
                ${loraStrengthField('CLIP strength', 'sc', c.sc, 'data-char-field')}
            </div>
            <label class="better-img-gen-checkbox" style="margin:4px 0 8px;">
                <input type="checkbox" data-char-field="on"${c.on ? ' checked' : ''}>
                Load this LoRA when ${escapeHtml(name)} is in a prompt
            </label>
            <div class="better-img-gen-field-hint" style="margin-bottom:8px;">
                ${c.model
                    ? (applies
                        ? 'Loads for the active config, chained after its style and trigger LoRAs.'
                        : 'Does not load for the active config.')
                    : 'Pick a file above. Until then nothing loads.'}
            </div>
            <button class="better-img-gen-btn better-img-gen-btn-small better-img-gen-btn-danger better-img-gen-char-lora-remove">
                Remove LoRA
            </button>
        </div>
    `;
}

// ── Characters: the cards they appear on ──────────────────
//
// `cards` on a character record is a list of avatar filenames, the same key
// Card Links uses. It decides where the character is listed in this panel and
// nothing else — [[Name]] still matches by name in any chat.

/** The cards in play for the open chat, as `{ avatar, name }` rows. */
function activeCardRows() {
    return getActiveCards(getContext())
        .filter(card => card && typeof card.avatar === 'string' && card.avatar)
        .map(card => ({ avatar: card.avatar, name: card.name || card.avatar }));
}

/** Is this character on any of the cards in play? */
function characterIsHere(c, open) {
    return c.cards.some(avatar => open.has(avatar));
}

/**
 * Everything the panel needs to know about cards, worked out once per build.
 * `getCardLibrary` walks the user's whole library, which can run to hundreds
 * of cards, so it is not called per chip.
 */
function cardContext() {
    const active = activeCardRows();
    return {
        library: new Map(getCardLibrary().map(row => [row.avatar, row])),
        active,
        open: new Set(active.map(row => row.avatar)),
    };
}

/**
 * A card's picture at pip size. Falls back to the initial if /thumbnail ever
 * moves, and to a dashed box when the link points at a card that is not in the
 * library any more.
 */
function cardPipHtml(avatar, library) {
    const row = library.get(avatar);
    if (!row) {
        return `<span class="better-img-gen-char-pip missing"`
            + ` title="${escapeHtml(avatar)} is not in your library">?</span>`;
    }
    const initial = escapeHtml(String(row.name || '?').trim().charAt(0).toUpperCase() || '?');
    const src = `/thumbnail?type=avatar&file=${encodeURIComponent(row.avatar)}`;
    return `<span class="better-img-gen-char-pip" title="${escapeHtml(row.name)}">${initial}`
        + `<img src="${escapeHtml(src)}" alt="" onerror="this.remove()"></span>`;
}

/**
 * The cards a character is on, in their card header. Shown collapsed so the
 * link can be read without opening anything — which is the point of grouping
 * the list by card at all.
 */
function characterPipsHtml(c, library) {
    const inner = c.cards.length
        ? c.cards.map(avatar => cardPipHtml(avatar, library)).join('')
        : '<span class="better-img-gen-char-pip none" title="On no card">–</span>';
    return `<span class="better-img-gen-char-pips">${inner}</span>`;
}

/** One removable chip per linked card, inside the character's own card. */
function characterCardChipsHtml(c, ctx) {
    if (!c.cards.length) {
        return '<span class="better-img-gen-field-hint" style="margin:0;">'
            + 'On no card yet, so they are listed under <b>All other characters</b>.</span>';
    }
    return c.cards.map(avatar => {
        const row = ctx.library.get(avatar);
        const label = row ? row.name : avatar;
        return `<span class="better-img-gen-card-chip${ctx.open.has(avatar) ? ' here' : ''}">`
            + cardPipHtml(avatar, ctx.library)
            + `<span class="n">${escapeHtml(label)}</span>`
            + `<button class="better-img-gen-chip-x better-img-gen-char-unlink"`
            + ` data-avatar="${escapeHtml(avatar)}" title="Unlink ${escapeHtml(label)}">×</button></span>`;
    }).join('');
}

/** The rest of the library, to link one more card from. */
function characterLinkAddHtml(c, ctx) {
    const free = [...ctx.library.values()].filter(row => !c.cards.includes(row.avatar));
    if (!free.length) return '';
    return '<select class="better-img-gen-select better-img-gen-char-link-add" style="width:190px;">'
        + '<option value="">+ link a card…</option>'
        + free.map(row => `<option value="${escapeHtml(row.avatar)}">${escapeHtml(row.name)}</option>`).join('')
        + '</select>';
}

/**
 * The Cards row: which cards this character appears on, and the one-click way
 * to put them on the card being played right now, which is the common move.
 */
function characterCardsFieldHtml(name, c, ctx) {
    const missing = ctx.active.filter(row => !c.cards.includes(row.avatar));
    return `
        <div class="better-img-gen-field" style="margin-bottom:8px;">
            <label>Cards</label>
            <div class="better-img-gen-char-linkrow">
                <div class="better-img-gen-chips">${characterCardChipsHtml(c, ctx)}</div>
                <span style="flex:1;"></span>
                ${characterLinkAddHtml(c, ctx)}
            </div>
            ${missing.length ? `
            <div class="better-img-gen-chips" style="margin-top:7px;">
                ${missing.map(row => `
                <button class="better-img-gen-btn better-img-gen-btn-small better-img-gen-char-link-here"
                        data-avatar="${escapeHtml(row.avatar)}">🔗 Link to ${escapeHtml(row.name)}</button>`).join('')}
            </div>` : ''}
            <div class="better-img-gen-field-hint">
                Which cards this character appears on. It decides where they show up in this list and nothing
                else — <code>[[${escapeHtml(name)}]]</code> still matches by name in any chat, and their LoRA
                still fires there.
            </div>
        </div>`;
}

function buildCharacterCard(name, c, s, baseModel, ctx) {
    const hasTags = !!c.tags.trim();
    return `
        <div class="better-img-gen-card better-img-gen-char-card" data-char-name="${escapeHtml(name)}">
            <div class="better-img-gen-card-header">
                ${characterPipsHtml(c, ctx.library)}
                <span class="better-img-gen-card-title">${escapeHtml(name)}</span>
                ${characterBadges(c, baseModel)}
                <span class="better-img-gen-card-toggle">▶</span>
            </div>
            <div class="better-img-gen-card-body">
                ${characterCardsFieldHtml(name, c, ctx)}
                <div class="better-img-gen-field" style="margin-bottom:8px;">
                    <label>SD Tags</label>
                    <textarea class="better-img-gen-textarea better-img-gen-char-tags" rows="4"
                              placeholder="Enter SD tags (comma-separated)...">${escapeHtml(c.tags)}</textarea>
                    ${!hasTags && c.model ? `
                    <div class="better-img-gen-field-hint">
                        No tags, so the LoRA and its keyword carry the likeness on their own. That is a complete
                        setup — nothing is reported missing when an image is generated.
                    </div>` : ''}
                </div>
                ${characterLoraBlock(name, c, s, baseModel)}
                <div style="display:flex;gap:8px;margin-top:10px;flex-wrap:wrap;">
                    <button class="better-img-gen-btn better-img-gen-btn-primary better-img-gen-char-tags-save">Save Tags</button>
                    <button class="better-img-gen-btn better-img-gen-char-tags-generate">🤖 Generate from LLM</button>
                    <button class="better-img-gen-btn better-img-gen-char-test"
                            ${hasTags || c.model ? '' : 'disabled'}
                            title="${hasTags || c.model
                                ? `Render ${escapeHtml(name)} now, to see what these tags and this LoRA actually do`
                                : 'Nothing is stored for this character yet, so there is nothing to render'}">
                        🖼 Test image</button>
                    <button class="better-img-gen-btn better-img-gen-btn-danger better-img-gen-char-delete">Delete</button>
                </div>
            </div>
        </div>
    `;
}

/**
 * The section for the chat that is open, built from every card in play — so a
 * group chat lists all its members' characters at once, not just one card's.
 *
 * An empty section is still drawn. A section that vanished when nothing was
 * linked would make the whole feature invisible to anyone who has not linked
 * anything yet, which on a fresh v4 store is everyone.
 */
function charactersHereHtml(cardsHtml, ctx) {
    const names = ctx.active.map(row => row.name).join(', ');
    const title = ctx.active.length === 1
        ? `In this chat · ${escapeHtml(ctx.active[0].name)}`
        : `In this chat · ${ctx.active.length} cards`;
    return `
        <div class="better-img-gen-char-here">
            <div class="better-img-gen-char-here-head">
                <span class="lbl">${title}</span>
                ${ctx.active.map(row => `<span class="better-img-gen-card-chip here">`
                    + cardPipHtml(row.avatar, ctx.library)
                    + `<span class="n">${escapeHtml(row.name)}</span></span>`).join('')}
                <span style="flex:1;"></span>
                <button class="better-img-gen-btn better-img-gen-btn-small better-img-gen-btn-primary"
                        id="better-img-gen-add-here">+ Add to this card</button>
            </div>
            ${cardsHtml || `
            <div class="better-img-gen-notice">
                Nothing is linked to ${escapeHtml(names)} yet. Open a character below and add the card, or use
                <b>+ Add to this card</b> — a character added from here, or one the tag generator makes while
                this chat is open, links itself.
            </div>`}
        </div>`;
}

/**
 * Everything not on the open card, grouped by the card it belongs to, with the
 * unlinked ones last.
 *
 * A character on two cards appears under both. The list is about the cards:
 * picking one of the two would make the other card look empty when it is not.
 */
function charactersGroupedHtml(rest, ctx, card) {
    const out = [];
    const used = new Set();
    for (const row of ctx.library.values()) {
        if (ctx.open.has(row.avatar)) continue;
        const mine = rest.filter(entry => entry.c.cards.includes(row.avatar));
        if (!mine.length) continue;
        mine.forEach(entry => used.add(entry.name));
        out.push(`
            <div class="better-img-gen-char-group">
                <div class="better-img-gen-char-group-head">
                    ${cardAvatarHtml(row)}
                    <span class="n">${escapeHtml(row.name)}</span>
                    <span class="f">${escapeHtml(row.avatar)}</span>
                </div>
                ${mine.map(card).join('')}
            </div>`);
    }
    // Anything left: never linked, or linked to a card that has since gone.
    const loose = rest.filter(entry => !used.has(entry.name));
    if (loose.length) {
        out.push(`
            <div class="better-img-gen-char-group">
                <div class="better-img-gen-char-group-head none">
                    <span class="n">Not linked to any card</span>
                    <span class="f">${loose.length}</span>
                </div>
                ${loose.map(card).join('')}
            </div>`);
    }
    return out.join('') || '<p style="color:#8a7a60;">Nothing else stored.</p>';
}

/** The collapsed list below the section. Its open state survives a rebuild. */
function charactersRestHtml(inner, count) {
    return `
        <div class="better-img-gen-disclose${charactersListOpen ? ' open' : ''}" id="better-img-gen-char-rest">
            <div class="better-img-gen-disclose-head">
                <span class="better-img-gen-card-toggle">▶</span>
                <span class="lbl">All other characters</span>
                <span class="n">(${count})</span>
            </div>
            <div class="better-img-gen-disclose-body">${inner}</div>
        </div>`;
}

function buildCharactersPanel() {
    const s = getStoredSettings();
    const stored = s.characterTags || {};
    const config = configDraft || savedActiveConfig();
    const dialect = config?.dialect;
    const baseModel = config?.baseModel;
    const proseNote = dialect === 'prose' ? `
        <div class="better-img-gen-notice">
            This config uses natural-language prompts, so stored tags are not added to its images — and a
            character LoRA is injected at that substitution, so none of them load for it either.
            Configs set to Danbooru tags use both.
        </div>` : '';

    const ctx = cardContext();
    const names = Object.keys(stored);
    const records = names.map(name => normalizeCharacter(stored[name]));
    const withLora = records.filter(c => c.model).length;
    const usable = records.filter(c => characterLoraApplies(c, baseModel)).length;

    const entries = names.map((name, i) => ({ name, c: records[i] }));
    const card = entry => buildCharacterCard(entry.name, entry.c, s, baseModel, ctx);
    const here = ctx.open.size ? entries.filter(entry => characterIsHere(entry.c, ctx.open)) : [];
    const rest = entries.filter(entry => !here.includes(entry));

    // With no chat open there is no card to group by, so the whole list is
    // shown flat and expanded, exactly as it was before any of this: nobody
    // outside a chat should have to open a dropdown to find a character.
    const cards = ctx.active.length
        ? charactersHereHtml(here.map(card).join(''), ctx)
            + charactersRestHtml(charactersGroupedHtml(rest, ctx, card), rest.length)
        : entries.map(card).join('');

    return `
        ${panelHeader('👤', 'Characters', 'live')}
        ${proseNote}
        <div class="better-img-gen-section">
            <div class="better-img-gen-section-title">🤖 Character Tag Gen Prompt</div>
            <div class="better-img-gen-section-subtitle">LLM instruction used when auto-generating SD tags for a character.</div>
            <textarea class="better-img-gen-textarea" id="better-img-gen-char-tag-gen-prompt" rows="3">${escapeHtml(s.characterTagGenPrompt)}</textarea>
        </div>
        <div class="better-img-gen-section">
            <div class="better-img-gen-section-title">👤 Characters</div>
            <div class="better-img-gen-section-subtitle">
                Per-character Stable Diffusion tags, swapped in for [[Name]] by Danbooru-tag configs. A character
                may also hold one LoRA, which loads whenever they turn up in a prompt. Each one belongs to the
                cards they appear on, which is how this list is sorted — it changes nothing about when they fire.
            </div>
            <div class="better-img-gen-lora-summary">
                ${names.length} character${names.length === 1 ? '' : 's'} ·
                ${withLora} with a LoRA ·
                ${usable} able to load for ${escapeHtml(baseModelLabel(baseModel))}
                ${ctx.active.length
                    ? `· ${here.length} on the card${ctx.active.length === 1 ? '' : 's'} in this chat`
                    : '· no chat open'}
            </div>
            <button class="better-img-gen-btn better-img-gen-btn-primary" id="better-img-gen-add-character"
                    style="margin-bottom:8px;">+ Add Character</button>
            <div id="better-img-gen-char-list">
                ${cards || '<p style="color:#8a7a60;">Nothing stored yet. Add a character here, or generate tags for one from the 🖼 menu.</p>'}
            </div>
        </div>
    `;
}

// ── Card Links panel (universal) ──────────────────────────
//
// Which config generates for a given card's chats. Universal data, so it
// commits on change — there is no draft here.
//
// Its own panel rather than a section of Characters: the two are different
// things keyed differently, and a list as long as the card library buried
// under the tag editor is a list nobody finds.
//
// Keyed by avatar filename while the tag store above is keyed by name, which
// is why they are two lists rather than one: a card is a card, and a character
// may have tags without having a card at all.

/** The user's whole card library, as `{ avatar, name }`. */
function getCardLibrary() {
    const characters = getContext()?.characters;
    return (Array.isArray(characters) ? characters : [])
        .filter(c => c && typeof c.avatar === 'string' && c.avatar)
        .map(c => ({ avatar: c.avatar, name: c.name || c.avatar }));
}

/**
 * A card's picture, with its initial behind it. The host serves avatars from
 * /thumbnail; if that path ever moves, the image removes itself and the
 * initial is what shows, so a row is never blank.
 */
function cardAvatarHtml(row) {
    const initial = escapeHtml(String(row.name || '?').trim().charAt(0).toUpperCase() || '?');
    if (row.dangling) {
        return `<span class="better-img-gen-link-avatar missing">?</span>`;
    }
    const src = `/thumbnail?type=avatar&file=${encodeURIComponent(row.avatar)}`;
    return `<span class="better-img-gen-link-avatar">${initial}`
        + `<img src="${escapeHtml(src)}" alt="" onerror="this.remove()"></span>`;
}

function cardLinkRowHtml(row, configs) {
    const options = ['<option value="">— no link —</option>']
        .concat(configs.map(c =>
            `<option value="${escapeHtml(c.id)}"${c.id === row.configId ? ' selected' : ''}>`
            + `${escapeHtml(c.name)}</option>`))
        .join('');
    const linkedName = configs.find(c => c.id === row.configId)?.name || row.configId;

    return `
        <div class="better-img-gen-link-row${row.configId ? ' linked' : ''}${row.dangling ? ' dangling' : ''}"
             data-avatar="${escapeHtml(row.avatar)}">
            ${cardAvatarHtml(row)}
            <span class="better-img-gen-link-name">
                <span class="n">${escapeHtml(row.name)}</span>
                <span class="f">${escapeHtml(row.dangling ? 'linked card not in your library' : row.avatar)}</span>
            </span>
            ${row.here ? '<span class="better-img-gen-link-badge">in this chat</span>' : ''}
            ${row.dangling
                ? `<span class="better-img-gen-link-gone">${escapeHtml(linkedName)}</span>
                   <button class="better-img-gen-btn better-img-gen-btn-small better-img-gen-btn-danger"
                           data-link-action="drop">✕ Remove link</button>`
                : `<select class="better-img-gen-select" data-link-action="set">${options}</select>`}
        </div>`;
}

/**
 * Re-render the Card Links panel, if it is on screen. Its rows come from the
 * card library and the link map, so any write to either leaves it stale until
 * this runs. Its handlers are bound directly, so they are bound again here.
 */
function refreshCardLinksPanel() {
    const panel = document.getElementById('better-img-gen-panel-links');
    if (!panel) return;
    panel.innerHTML = buildCardLinksPanel();
    wireCardLinks();
}

function buildCardLinksPanel() {
    const stored = getStoredSettings();
    const configs = stored.configs || [];
    const links = getConfigLinks();
    const library = getCardLibrary();
    const here = getLinkedCard();
    const rows = buildLinkRows(library, links, here ? [here.avatar] : [], true);
    const live = countLiveLinks(links, library);
    const dangling = rows.filter(r => r.dangling).length;

    return `
        ${panelHeader('🔗', 'Card Links', 'live')}
        <div class="better-img-gen-section">
            <div class="better-img-gen-section-subtitle">
                A linked card decides which config the generate dialog opens with in its chats. Nothing is
                switched behind your back — the active config stays where you left it, and a card with no
                link uses it, as do group chats. Links follow the card, not the characters written on it.
            </div>
            <div class="better-img-gen-filterbar">
                <span class="better-img-gen-link-count">
                    <b>${live}</b> linked, plus the card in this chat${dangling ? ` · <b>${dangling}</b> dangling` : ''}
                </span>
                <button class="better-img-gen-btn better-img-gen-btn-small"
                        id="better-img-gen-link-card">+ Link a card…</button>
            </div>
            <div id="better-img-gen-link-list">
                ${rows.length
                    ? rows.map(r => cardLinkRowHtml(r, configs)).join('')
                    : '<p style="color:#8a7a60;">No cards linked yet. Press "+ Link a card" to pick one.</p>'}
            </div>
        </div>`;
}

/**
 * Card links commit on change, like everything else on this panel. The whole
 * section is redrawn after a write so the counts, the ordering and the
 * dangling block stay true to what was just saved.
 */
function wireCardLinks() {
    const list = document.getElementById('better-img-gen-link-list');
    if (!list) return;

    list.addEventListener('change', (event) => {
        if (event.target.dataset.linkAction !== 'set') return;
        const row = event.target.closest('.better-img-gen-link-row');
        const avatar = row?.dataset.avatar;
        if (!avatar) return;
        const name = getCardLibrary().find(c => c.avatar === avatar)?.name || avatar;
        const configId = event.target.value;

        writeConfigLinks(configId
            ? setConfigLink(getConfigLinks(), avatar, configId, name)
            : clearConfigLink(getConfigLinks(), avatar));
        toastr.success(configId
            ? `${name} will generate with "${configById(configId)?.name}".`
            : `${name} is no longer linked.`);
        refreshCardLinksPanel();
    });

    list.addEventListener('click', (event) => {
        if (event.target.dataset.linkAction !== 'drop') return;
        const avatar = event.target.closest('.better-img-gen-link-row')?.dataset.avatar;
        if (!avatar) return;
        writeConfigLinks(clearConfigLink(getConfigLinks(), avatar));
        toastr.info('Dangling link removed. Link the re-imported card instead.');
        refreshCardLinksPanel();
    });

    document.getElementById('better-img-gen-link-card')?.addEventListener('click', async () => {
        const library = getCardLibrary();
        if (!library.length) {
            toastr.warning('No character cards found to link.');
            return;
        }
        const avatar = await askCardToLink();
        if (!avatar) return;
        const name = library.find(c => c.avatar === avatar)?.name || avatar;
        const active = savedActiveConfig();
        writeConfigLinks(setConfigLink(getConfigLinks(), avatar, active.id, name));
        toastr.success(`${name} linked to "${active.name}". Change it on the row if that is not the one.`);
        refreshCardLinksPanel();
    });
}

/** The card picker: everything in the library that is not already linked. */
function askCardToLink() {
    return new Promise(resolve => {
        const linked = new Set(Object.keys(getConfigLinks()));
        const library = getCardLibrary().filter(c => !linked.has(c.avatar));

        const rowsFor = (filter) => {
            const q = String(filter || '').trim().toLowerCase();
            const shown = library.filter(c => !q || c.name.toLowerCase().includes(q));
            if (!shown.length) {
                return `<div class="better-img-gen-pick-empty">${library.length
                    ? 'No card matches that search.'
                    : 'Every card in your library is already linked.'}</div>`;
            }
            return shown.map(c => `
                <label class="better-img-gen-pick">
                    <input type="radio" name="bimg-card-pick" value="${escapeHtml(c.avatar)}">
                    <span>${escapeHtml(c.name)}</span>
                    <span class="better-img-gen-pick-note">${escapeHtml(c.avatar)}</span>
                </label>`).join('');
        };

        const $dlg = $(`
            <div class="better-img-gen-dialog">
                <div class="better-img-gen-field-hint" style="margin:0 0 9px;">
                    Pick a card. It starts linked to the active config — change it on the row afterwards.
                </div>
                <input type="text" class="better-img-gen-input" id="better-img-gen-card-search"
                       placeholder="Search your cards…" style="margin-bottom:9px;">
                <div class="better-img-gen-picklist" id="better-img-gen-card-list">${rowsFor('')}</div>
            </div>
        `).appendTo('body');

        let chosen = null;
        $dlg.on('input', '#better-img-gen-card-search', function () {
            $dlg.find('#better-img-gen-card-list').html(rowsFor(this.value));
        });

        $dlg.dialog({
            dialogClass: 'better-img-gen-dialog',
            title: 'Link a card to a config',
            modal: true,
            width: 520,
            height: 480,
            buttons: [
                {
                    text: 'Link',
                    click: () => {
                        chosen = $dlg.find('input[name="bimg-card-pick"]:checked').val() || null;
                        $dlg.dialog('close');
                    },
                },
                { text: 'Cancel', click: () => $dlg.dialog('close') },
            ],
            close: () => {
                $dlg.dialog('destroy').remove();
                resolve(chosen);
            },
        });
        $dlg.find('#better-img-gen-card-search').trigger('focus');
    });
}

function buildServerPanel() {
    const s = getStoredSettings();
    return `
        ${panelHeader('🔌', 'Server', 'live')}
        <div class="better-img-gen-section">
            <div class="better-img-gen-section-title">🔗 ComfyUI Connection</div>
            <div class="better-img-gen-connection-row">
                <input type="text" class="better-img-gen-input" id="better-img-gen-comfyui-url"
                       value="${escapeHtml(s.comfyuiUrl)}" placeholder="http://127.0.0.1:8188">
                <button class="better-img-gen-btn" id="better-img-gen-test-connection">Test Connection</button>
            </div>
            <div class="better-img-gen-section-subtitle" style="margin-top:6px;">
                Test Connection refreshes the lists of models, VAEs, samplers, schedulers and LoRAs.
            </div>
        </div>
        <div class="better-img-gen-section">
            <div class="better-img-gen-section-title">⚙ Behaviour</div>
            <label class="better-img-gen-checkbox">
                <input type="checkbox" id="better-img-gen-edit-before-gen" ${s.editBeforeGenerate ? 'checked' : ''}>
                Edit prompts before generation (shows confirmation dialog)
            </label>
        </div>
    `;
}

function escapeHtml(str) {
    if (typeof str !== 'string') return String(str || '');
    return str
        .replace(new RegExp('&', 'g'), '&' + 'amp;')
        .replace(new RegExp('<', 'g'), '&' + 'lt;')
        .replace(new RegExp('>', 'g'), '&' + 'gt;')
        .replace(new RegExp('"', 'g'), '&' + 'quot;')
        .replace(new RegExp("'", 'g'), '&' + '#39;');
}

// ── Utility Functions ─────────────────────────────────────

function getExtensionId() {
    return EXTENSION_ID;
}

function getExtensionName() {
    return EXTENSION_NAME;
}
