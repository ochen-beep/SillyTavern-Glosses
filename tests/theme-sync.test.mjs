import { test } from 'node:test';
import assert from 'node:assert/strict';

// core.js (imported transitively by theme-sync.js via `import { log, warn }`)
// calls `document.createElement('div')` at module-eval time. Load the DOM stub
// FIRST so the import chain evaluates under Node, mirroring parser.test.mjs.
import './helpers/stub-runtime.mjs';

import { forceOpaqueBg, deriveSurfaceColor, applyOpaqueBackground } from '../src/ui/theme-sync.js';

// ── documentElement stub for applyOpaqueBackground ──
// Minimal CSSOM: an inline style map plus a getComputedStyle spy counter.
// The real cost contract under test: applyOpaqueBackground must resolve the
// tint from the INLINE declaration (pure CSSOM, no recalc) whenever ST wrote
// it there, and must not rewrite --gls-* values that did not change — both
// because a computed-style read on a dirty 40k+ node document forces a
// synchronous recalc (measured 150–300ms) and because a changed root custom
// property invalidates the whole document.
let _gcsCalls = 0;
let _computedTint = '';
let _styleWrites = 0;

function installApplyEnv({ inlineTint = '', computedTint = '' } = {}) {
    const map = new Map();
    const style = {
        setProperty(prop, value) { _styleWrites++; map.set(String(prop), String(value)); },
        removeProperty(prop) { map.delete(String(prop)); },
        getPropertyValue(prop) { return map.has(String(prop)) ? map.get(String(prop)) : ''; },
    };
    const root = { style };
    if (inlineTint) style.setProperty('--SmartThemeBlurTintColor', inlineTint);
    _gcsCalls = 0;
    _styleWrites = 0;
    _computedTint = computedTint;
    globalThis.document.documentElement = root;
    globalThis.getComputedStyle = (el) => {
        _gcsCalls++;
        if (el !== root) throw new Error('getComputedStyle called on a non-root element');
        return { getPropertyValue: (p) => (p === '--SmartThemeBlurTintColor' ? _computedTint : '') };
    };
    return root;
}

test('forceOpaqueBg: rgba() drops the alpha channel', () => {
    assert.equal(forceOpaqueBg('rgba(23, 30, 33, 0.61)'), 'rgb(23, 30, 33)');
    // Fractional alpha of 1 still collapses to opaque rgb().
    assert.equal(forceOpaqueBg('rgba(23, 23, 23, 1)'), 'rgb(23, 23, 23)');
});

test('forceOpaqueBg: rgb() (no alpha) passes through unchanged', () => {
    assert.equal(forceOpaqueBg('rgb(10, 20, 30)'), 'rgb(10, 20, 30)');
});

test('forceOpaqueBg: rgb()/rgba() tolerate extra whitespace', () => {
    assert.equal(forceOpaqueBg('rgba( 1 , 2 , 3 , 0.5 )'), 'rgb(1, 2, 3)');
});

test('forceOpaqueBg: 6- and 3-digit hex pass through (already opaque)', () => {
    assert.equal(forceOpaqueBg('#1e1e1e'), '#1e1e1e');
    assert.equal(forceOpaqueBg('#abc'), '#abc');
});

test('forceOpaqueBg: 8-digit hex strips the alpha pair', () => {
    assert.equal(forceOpaqueBg('#1e1e1eff'), '#1e1e1e');
    assert.equal(forceOpaqueBg('#1e1e1e00'), '#1e1e1e');
});

test('forceOpaqueBg: empty / null / whitespace yields the default fallback', () => {
    assert.equal(forceOpaqueBg(''), '#1e1e1e');
    assert.equal(forceOpaqueBg('   '), '#1e1e1e');
    assert.equal(forceOpaqueBg(null), '#1e1e1e');
});

test('forceOpaqueBg: unparseable input (named color, hsl) yields the fallback', () => {
    assert.equal(forceOpaqueBg('red'), '#1e1e1e');
    assert.equal(forceOpaqueBg('hsl(120, 100%, 50%)'), '#1e1e1e');
    assert.equal(forceOpaqueBg('not a color'), '#1e1e1e');
});

test('forceOpaqueBg: honors a custom fallback', () => {
    assert.equal(forceOpaqueBg('', '#2a2a2a'), '#2a2a2a');
    assert.equal(forceOpaqueBg(null, '#ffffff'), '#ffffff');
    assert.equal(forceOpaqueBg('garbage', '#2a2a2a'), '#2a2a2a');
    // A valid color is returned regardless of the fallback argument.
    assert.equal(forceOpaqueBg('rgba(5,6,7,0.2)', '#2a2a2a'), 'rgb(5, 6, 7)');
});

// ── applyOpaqueBackground: cost contract ──
// Inline-first read (no forced recalc) and change-gated writes; the measured
// background lives in the JSDoc of src/ui/theme-sync.js.

test('applyOpaqueBackground: derives --gls-bg/--gls-surface from the inline tint', () => {
    const root = installApplyEnv({ inlineTint: 'rgba(23, 30, 33, 0.61)' });
    applyOpaqueBackground();
    assert.equal(root.style.getPropertyValue('--gls-bg'), 'rgb(23, 30, 33)');
    // Surface: same hue, one lightness step toward black (dark theme).
    assert.equal(root.style.getPropertyValue('--gls-surface'), deriveSurfaceColor('rgb(23, 30, 33)'));
});

test('applyOpaqueBackground: reads the INLINE declaration — zero getComputedStyle calls', () => {
    // ST writes the theme tint inline on documentElement before extensions
    // init, so the common path must never touch computed style.
    const root = installApplyEnv({ inlineTint: 'rgba(10, 20, 30, 0.9)', computedTint: 'rgba(99, 99, 99, 1)' });
    applyOpaqueBackground();
    assert.equal(_gcsCalls, 0);
    assert.equal(root.style.getPropertyValue('--gls-bg'), 'rgb(10, 20, 30)');
});

test('applyOpaqueBackground: falls back to computed style when no inline declaration', () => {
    // Stylesheet-defined default (no inline write yet, e.g. first init before
    // ST applied the theme): the computed read is the only correct source.
    const root = installApplyEnv({ inlineTint: '', computedTint: ' rgba(50, 60, 70, 0.5)' });
    applyOpaqueBackground();
    assert.ok(_gcsCalls >= 1, 'computed fallback expected when inline declaration is missing');
    assert.equal(root.style.getPropertyValue('--gls-bg'), 'rgb(50, 60, 70)');
});

test('applyOpaqueBackground: resolves var()-indirect inline tint via computed style', () => {
    // A var() reference cannot be parsed as a color; only the computed value
    // (var-substituted) is usable here.
    const root = installApplyEnv({ inlineTint: 'var(--theme-tint)', computedTint: 'rgba(90, 100, 110, 0.8)' });
    applyOpaqueBackground();
    assert.equal(root.style.getPropertyValue('--gls-bg'), 'rgb(90, 100, 110)');
});

test('applyOpaqueBackground: skips writes when values are unchanged', () => {
    // Second wake on an unchanged inline state (startup re-apply of the same
    // theme, unrelated --sheldWidth churn): no --gls-* setProperty at all —
    // the write guard compares against the current inline values.
    const root = installApplyEnv({ inlineTint: 'rgba(23, 30, 33, 0.61)' });
    applyOpaqueBackground();
    assert.equal(_styleWrites, 2, 'initial pass writes bg + surface');
    applyOpaqueBackground();
    assert.equal(_styleWrites, 2, 'unchanged values must not rewrite --gls-*');
    assert.equal(root.style.getPropertyValue('--gls-bg'), 'rgb(23, 30, 33)');
});

test('applyOpaqueBackground: self-heals a manually edited --gls-bg on the next wake', () => {
    const root = installApplyEnv({ inlineTint: 'rgba(23, 23, 23, 1)' });
    applyOpaqueBackground();
    // Console tweak must not stick: the guard compares live inline values.
    root.style.setProperty('--gls-bg', 'rgb(255, 0, 0)');
    applyOpaqueBackground();
    assert.equal(root.style.getPropertyValue('--gls-bg'), 'rgb(23, 23, 23)');
});

test('applyOpaqueBackground: tracks a live theme switch end-to-end', () => {
    const root = installApplyEnv({ inlineTint: 'rgba(23, 23, 23, 1)' });
    applyOpaqueBackground();
    root.style.setProperty('--SmartThemeBlurTintColor', 'rgba(240, 240, 235, 0.9)');
    applyOpaqueBackground();
    assert.equal(root.style.getPropertyValue('--gls-bg'), 'rgb(240, 240, 235)');
    // Light theme: surface steps toward white.
    assert.equal(root.style.getPropertyValue('--gls-surface'), deriveSurfaceColor('rgb(240, 240, 235)'));
});
