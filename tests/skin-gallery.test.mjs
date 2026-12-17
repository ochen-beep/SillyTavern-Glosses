import { test } from 'node:test';
import assert from 'node:assert/strict';

// core.js (imported by skin-gallery.js) touches document/SillyTavern at eval.
// Load the DOM stub FIRST, mirroring theme-sync.test.mjs.
import './helpers/stub-runtime.mjs';

import { buildSkinGallery, SKINS, _test } from '../src/ui/skin-gallery.js';

assert.ok(_test, 'skin-gallery test hooks require NODE_TEST=1 (run via scripts/run-tests.mjs)');
const { schedulePaletteMeasurement } = _test;

// ── Minimal DOM stub for the measurement path ──
// Contract under test: palettes are measured by mounting one skin class at a
// time on documentElement (the only cascade-correct isolation — an in-document
// probe inherits the root's live skin through it), one idle slice per skin
// instead of a blocking ~1.5s init loop, with the user's skin restored and the
// probe detached afterwards. A slice postpones while a visible popup is up.
function makeEl() {
    const el = {
        children: [],
        parentNode: null,
        _attrs: {},
        style: {},
        addEventListener() {},
        setAttribute(k, v) { this._attrs[k] = v; },
        getAttribute(k) { return this._attrs[k] ?? null; },
        getClientRects: () => [],
        appendChild(child) { child.parentNode = this; this.children.push(child); },
        remove() {
            const p = this.parentNode;
            if (p) p.children = p.children.filter(c => c !== this);
            this.parentNode = null;
        },
        closest(selector) {
            const cls = selector.startsWith('.') ? selector.slice(1) : selector;
            for (let n = this; n; n = n.parentNode) {
                if (n._classes?.has(cls)) return n;
            }
            return null;
        },
    };
    const classes = new Set();
    Object.defineProperty(el, 'className', {
        get: () => [...classes].join(' '),
        set: (v) => {
            classes.clear();
            String(v).split(/\s+/).filter(Boolean).forEach(c => classes.add(c));
        },
    });
    el.classList = {
        add: (...t) => t.forEach(c => classes.add(c)),
        remove: (...t) => t.forEach(c => classes.delete(c)),
        contains: (c) => classes.has(c),
        toggle: (c, force) => {
            const on = force === undefined ? !classes.has(c) : !!force;
            if (on) classes.add(c); else classes.delete(c);
        },
    };
    el._classes = classes;
    return el;
}

/** Skin the probe resolves against: nearest gls-popup-skin-* class on the
 *  ancestor chain (root mount), 'adaptive' when none — the CSS cascade's answer. */
function skinOf(el) {
    for (let n = el; n; n = n.parentNode) {
        for (const c of n._classes || []) {
            if (c.startsWith('gls-popup-skin-')) return c.slice('gls-popup-skin-'.length);
        }
    }
    return 'adaptive';
}

function installMeasureEnv() {
    const root = makeEl();
    const body = makeEl();
    // Real-DOM invariant the cascade walk relies on: <body> is a child of <html>.
    body.parentNode = root;
    const mounts = [];
    globalThis.document.documentElement = root;
    globalThis.document.body = body;
    globalThis.document.createElement = () => makeEl();
    globalThis.document.querySelectorAll = (sel) => {
        if (sel !== '.gls-popup') return [];
        const found = [];
        const walk = (el) => {
            if (el._classes?.has('gls-popup')) found.push(el);
            (el.children || []).forEach(walk);
        };
        walk(body);
        return found;
    };
    globalThis.getComputedStyle = (el) => {
        const skin = skinOf(el);
        mounts.push(skin);
        return {
            backgroundColor: `rgb(1, 2, 3) ${skin}`,
            backgroundImage: 'none',
            color: 'rgb(4, 5, 6)',
            borderColor: 'rgb(7, 8, 9)',
        };
    };
    return {
        root, body, mounts,
        cleanup() {
            delete globalThis.getComputedStyle;
            delete globalThis.document.documentElement;
            globalThis.document.querySelectorAll = () => [];
        },
    };
}

/** Capture defaultSchedule's setTimeout calls so tests drive slices manually. */
function captureTimers() {
    const queue = [];
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn) => { queue.push(fn); return queue.length; };
    return {
        queue,
        flush() { while (queue.length) queue.shift()(); },
        restore() { globalThis.setTimeout = realSetTimeout; },
    };
}

function findChip(strip, value) {
    return strip.children.find(c => c.getAttribute('data-value') === value);
}

function swatchOf(chip) {
    return chip.children.find(c => c.className === 'gls-skin-chip-swatch');
}

// The real caller always passes the #gls_popup_theme select; tests use a
// minimal stub (no options → labels fall back to skin ids).
const stubSelect = { options: null, addEventListener() {}, value: '' };

test('buildSkinGallery: chips render uncolored, measurement deferred to idle slices', () => {
    const env = installMeasureEnv();
    const timers = captureTimers();
    const strip = buildSkinGallery(stubSelect);
    assert.equal(env.mounts.length, 0, 'nothing measured synchronously');
    assert.equal(timers.queue.length, 1, 'exactly one scheduled slice chain');
    assert.equal(swatchOf(findChip(strip, 'paper')).style.background, undefined,
        'no palette before its slice runs');
    assert.equal([...env.root._classes].filter(c => c.startsWith('gls-popup-skin-')).length, 0,
        'documentElement untouched at build time');
    timers.restore();
    env.cleanup();
});

test('buildSkinGallery: slices mount one skin per :root visit, paint, restore, detach', () => {
    const env = installMeasureEnv();
    const timers = captureTimers();
    const strip = buildSkinGallery(stubSelect);
    timers.flush();
    assert.equal(env.mounts.length, SKINS.length, 'one computed read per skin');
    assert.deepEqual(env.mounts, SKINS, 'skins measured in vocabulary order (adaptive mounts no class)');
    assert.equal([...env.root._classes].filter(c => c.startsWith('gls-popup-skin-')).length, 0,
        'user skin restored after the last slice');
    for (const value of SKINS) {
        const swatch = swatchOf(findChip(strip, value));
        assert.equal(swatch.style.background, `rgb(1, 2, 3) ${value}`);
        assert.equal(swatch.style.color, 'rgb(4, 5, 6)');
    }
    assert.equal(env.body.children.length, 0, 'unadopted scaffold detached from body');
    assert.equal(strip.children.some(c => c.className === 'gls-popup gls-popup-preview'), false,
        'probe removed');
    timers.restore();
    env.cleanup();
});

test('buildSkinGallery: adopted strip survives teardown, probe still detached', () => {
    const env = installMeasureEnv();
    const timers = captureTimers();
    const strip = buildSkinGallery(stubSelect);
    // Simulate settings-sync adopting the strip into the settings panel.
    env.body.children = env.body.children.filter(c => c !== strip);
    const panel = makeEl();
    panel.appendChild(strip);
    timers.flush();
    assert.equal(strip.parentNode, panel, 'live gallery stays mounted');
    assert.equal(strip.children.some(c => c.className === 'gls-popup gls-popup-preview'), false,
        'probe still removed');
    assert.equal(env.mounts.length, SKINS.length);
    timers.restore();
    env.cleanup();
});

test('schedulePaletteMeasurement: postpones slices while a popup is on screen', () => {
    const env = installMeasureEnv();
    const probe = makeEl();
    probe.className = 'gls-popup gls-popup-preview';
    env.body.appendChild(probe);
    const painted = [];
    const timers = captureTimers();
    schedulePaletteMeasurement({
        entries: SKINS.map(v => ({ value: v, label: v })),
        probe,
        onPalette: (value) => painted.push(value),
        done: () => {},
        schedule: (fn) => timers.queue.push(fn),
    });
    // Visible popup (non-null client rects, outside the gallery) blocks the slice.
    const popup = makeEl();
    popup.className = 'gls-popup';
    popup.getClientRects = () => [{}];
    env.body.appendChild(popup);
    // One step: it must postpone (re-queue itself) without measuring.
    timers.queue.shift()();
    assert.equal(env.mounts.length, 0, 'no measurement under a visible popup');
    assert.equal(timers.queue.length, 1, 'postponed slice re-queued');
    // Hidden popup (no client rects) does not block; remaining slices complete.
    popup.getClientRects = () => [];
    timers.flush();
    assert.equal(env.mounts.length, SKINS.length, 'slices resume once the popup is gone');
    assert.deepEqual(painted, SKINS);
    assert.equal([...env.root._classes].filter(c => c.startsWith('gls-popup-skin-')).length, 0);
    timers.restore();
    env.cleanup();
});

test('buildSkinGallery: no measurable environment → no scheduling, no throw', () => {
    const root = makeEl();
    globalThis.document.documentElement = root;
    globalThis.document.body = null;
    globalThis.document.createElement = () => makeEl();
    const timers = captureTimers();
    const strip = buildSkinGallery(stubSelect);
    assert.equal(timers.queue.length, 0, 'measurement skipped without a measurable DOM');
    assert.equal(swatchOf(findChip(strip, 'paper')).style.background, undefined);
    timers.restore();
    delete globalThis.document.body;
    delete globalThis.document.documentElement;
});
