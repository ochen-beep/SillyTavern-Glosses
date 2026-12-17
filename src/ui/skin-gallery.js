// @ts-check
/**
 * Glosses — skin gallery (Display section)
 *
 * A strip of chips, one per popup skin, each painted with THAT skin's real
 * computed palette. True isolated thumbnails are impossible with the skin
 * architecture: skin rules are descendant selectors (`.gls-popup-skin-x
 * .gls-popup`), so two skins can never style two live elements independently
 * in one document — and every in-document probe inherits the root's CURRENT
 * skin through it (mounting the class on the strip's subtree instead of
 * :root measured 4 of 26 palettes wrong: exactly the skins whose blocks come
 * before the live skin's block in the stylesheet lose the cascade tie).
 *
 * So each chip extracts the skin's palette by momentarily mounting that one
 * skin class on :root and reading computed styles off a hidden probe — the
 * only cascade-correct isolation. A :root class flip recalculates the whole
 * document (~55ms per skin on a 48k-node DOM; ~1.5s as one inline loop), so
 * the measurement runs one skin per idle slice after first paint instead of
 * blocking init, repainting each swatch as soon as its slice lands. A slice
 * postpones while a footnote popup is on screen (the transient :root class
 * would visibly restyle it mid-read); at init, when the gallery is built,
 * the settings drawer is still collapsed, so the slices run invisibly.
 * Clicking a chip routes through the existing #gls_popup_theme select's
 * change event — one code path applies and persists the choice.
 *
 * DOM API note: this module also runs inside the unit tests' minimal fake
 * DOM, so it sticks to the classic surface (appendChild, getAttribute,
 * classList.add/remove/toggle/contains) — no variadic append(), no spread
 * over classList, no dataset, no querySelectorAll on the strip.
 */

import { S, warn } from '../core.js';

const SKIN_CLASS_PREFIX = 'gls-popup-skin-';
// Single source of the skin id vocabulary — applyHighlightStyles (renderer.js)
// imports this same list for its :root class reset; settings.html's
// #gls_popup_theme options must stay in sync with it.
export const SKINS = [
    'adaptive', 'paper', 'terminal', 'telegram', 'bubble', 'glass', 'codex',
    'neon', 'vellum', 'inkwell', 'washi', 'tideglass', 'herbarium', 'marquee',
    'rime', 'adobe', 'velvet', 'phosphor', 'rosewindow', 'mahou', 'moonjar',
    'cinnabar', 'koyo', 'gloam', 'afterglow', 'starseed',
];

const currentSkin = () => {
    const v = S().popupTheme;
    return SKINS.includes(v) ? v : 'adaptive';
};

/** Chip entries: skin ids from the fixed vocabulary, labels from the select's
 *  option texts (they carry ST's translated text). In the browser the select
 *  is always readable; a fake-DOM test passes its own stub select. */
const readEntries = (select) => SKINS.map((value) => {
    let label = value;
    const options = select?.options;
    if (options) {
        for (let i = 0; i < options.length; i++) {
            if (options[i]?.value === value) { label = options[i].text || value; break; }
        }
    }
    return { value, label };
});

/** Idle-slice scheduler: requestIdleCallback where it exists (its deadline
 *  keeps slices off the interaction path), setTimeout otherwise (tests). */
function defaultSchedule(fn) {
    if (typeof requestIdleCallback === 'function') requestIdleCallback(fn, { timeout: 2000 });
    else setTimeout(fn, 0);
}

/**
 * Measure every skin's palette one skin per slice, mounting each skin class
 * on :root in turn (see the module header for why :root is the only correct
 * isolation). Paints through `onPalette` as soon as each slice lands, tears
 * the probe down and restores the user's skin when finished — or aborts the
 * same way if a slice throws.
 */
function schedulePaletteMeasurement({ entries, probe, onPalette, done, schedule = defaultSchedule }) {
    const root = document.documentElement;
    /** Mount exactly one skin on :root (removing every known skin class). */
    const setRootSkin = (value) => {
        for (const s of SKINS) root.classList.remove(SKIN_CLASS_PREFIX + s);
        if (value !== 'adaptive') root.classList.add(SKIN_CLASS_PREFIX + value);
    };
    /** A visible footnote popup would visibly restyle under the transient
     *  :root skin class for the duration of a slice — postpone until it is
     *  closed. position:fixed elements report a null offsetParent, so
     *  visibility is read off client rects; the probe itself is exempt. */
    const popupOnScreen = () => {
        const cards = document.querySelectorAll('.gls-popup');
        for (const el of cards) {
            if (el.closest?.('.gls-skin-gallery')) continue;
            if (el.getClientRects().length > 0) return true;
        }
        return false;
    };
    const detach = () => {
        setRootSkin(currentSkin());
        probe.remove();
    };
    let i = 0;
    const step = () => {
        if (i >= entries.length) { detach(); done(); return; }
        if (popupOnScreen()) { schedule(step); return; }
        const { value } = entries[i++];
        try {
            setRootSkin(value);
            const cs = getComputedStyle(probe);
            onPalette(value, {
                bg: cs.backgroundColor,
                // Skins like codex/vellum paint texture gradients via
                // background-image; a flat backgroundColor alone reads much
                // darker than the skin looks in practice.
                image: cs.backgroundImage !== 'none' ? cs.backgroundImage : '',
                color: cs.color,
                border: cs.borderColor,
            });
        } catch (e) {
            warn('skin-gallery: palette measurement aborted, chips stay uncolored:', e);
            detach();
            done();
            return;
        }
        schedule(step);
    };
    schedule(step);
}

// Test-only hooks (gated on NODE_TEST, mirroring generator.js): the palette
// scheduler needs a live DOM, so tests drive it manually through an injected
// schedule queue.
export const _test = (globalThis.process?.env?.NODE_TEST === '1')
    ? { schedulePaletteMeasurement }
    : null;

/**
 * Build the gallery strip for the given theme <select>.
 * @param {HTMLSelectElement} select - the #gls_popup_theme control whose
 *   options enumerate the skins (value → skin id) and whose change handler
 *   applies the choice.
 * @param {{ on?: ((el: Element, ev: string, fn: () => void) => void) | null }} [hooks]
 *   on - the host module's signal-scoped addEventListener wrapper. The
 *   gallery's own sync listener MUST ride the same abort signal as the rest
 *   of the settings bindings (unbind must detach it), so settings-sync
 *   passes its `on()` here. Falls back to raw addEventListener for tests.
 * @returns {HTMLDivElement} the gallery strip, ready to insert after the
 *   select's field group (swatches color in as the idle measurement lands).
 */
export function buildSkinGallery(select, { on: onListen = null } = {}) {
    const listen = (el, ev, fn) => {
        if (typeof onListen === 'function') onListen(el, ev, fn);
        else el.addEventListener(ev, fn);
    };
    const strip = document.createElement('div');
    strip.className = 'gls-skin-gallery';
    strip.id = 'gls_skin_gallery';

    // Hidden probe carrying BOTH classes the skin rules key on. Computed
    // styles only resolve for in-document elements, and the caller inserts
    // the strip AFTER this builder returns — so measurement keeps the strip
    // on document.body until its slices finish, then detaches the probe.
    // Without a measurable environment (unit-test fake DOM) measurement is
    // skipped and chips render with default styling — layout still holds.
    const canMeasure = typeof getComputedStyle === 'function' && !!document.body;
    const probe = document.createElement('div');
    probe.className = 'gls-popup gls-popup-preview';
    probe.style.cssText = 'position:absolute;width:10px;height:10px;visibility:hidden;pointer-events:none;';
    if (canMeasure) document.body.appendChild(strip);
    strip.appendChild(probe);

    const entries = readEntries(select);
    const swatches = new Map();

    const chips = [];
    for (const { value, label } of entries) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'gls-skin-chip';
        chip.setAttribute('data-value', value);
        chip.title = label;
        chip.setAttribute('aria-label', label);

        const swatch = document.createElement('span');
        swatch.className = 'gls-skin-chip-swatch';
        swatch.textContent = 'A¹';
        swatch.setAttribute('aria-hidden', 'true');
        swatches.set(value, swatch);

        const name = document.createElement('span');
        name.className = 'gls-skin-chip-name';
        name.textContent = label;

        chip.appendChild(swatch);
        chip.appendChild(name);
        chip.addEventListener('click', () => {
            if (select.value === value) return;
            select.value = value;
            select.dispatchEvent(new Event('change', { bubbles: true }));
        });
        strip.appendChild(chip);
        chips.push({ value, chip });
    }

    if (canMeasure) {
        schedulePaletteMeasurement({
            entries,
            probe,
            onPalette: (value, palette) => {
                const swatch = swatches.get(value);
                if (!swatch) return;
                swatch.style.background = palette.bg;
                if (palette.image) swatch.style.backgroundImage = palette.image;
                swatch.style.color = palette.color;
                swatch.style.borderColor = palette.border;
            },
            done: () => {
                // Detach the measurement scaffold only if the settings panel
                // never adopted the strip — after adoption the strip IS the
                // live gallery.
                if (strip.parentNode === document.body) strip.remove();
            },
        });
    }

    const sync = () => {
        const current = currentSkin();
        for (const { value, chip } of chips) {
            const active = value === current;
            chip.classList.toggle('gls-skin-chip--active', active);
            chip.setAttribute('aria-pressed', String(active));
        }
    };
    // Registered through the hook so the sync listener unbinds with the
    // settings signal, exactly like every other settings binding.
    listen(select, 'change', sync);
    sync();

    return strip;
}
