import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const exists = (rel) => fs.existsSync(path.join(ROOT, rel));

test('local WOFF2 assets and OFL licenses exist for Noto Sans Ethiopic and Barlow Semi Condensed (400/500/600)', () => {
  const requiredAssets = [
    'app/fonts/noto-sans-ethiopic-ethiopic-wght-normal.woff2',
    'app/fonts/noto-sans-ethiopic-latin-wght-normal.woff2',
    'app/fonts/barlow-semi-condensed-latin-400-normal.woff2',
    'app/fonts/barlow-semi-condensed-latin-500-normal.woff2',
    'app/fonts/barlow-semi-condensed-latin-600-normal.woff2',
    'app/fonts/OFL-NotoSansEthiopic.txt',
    'app/fonts/OFL-BarlowSemiCondensed.txt',
  ];
  for (const rel of requiredAssets) {
    assert.ok(exists(rel), `Missing font/license asset: ${rel}`);
    assert.ok(fs.statSync(path.join(ROOT, rel)).size > 0, `Empty asset: ${rel}`);
  }
});

test('app/layout.js registers local Noto Sans Ethiopic and Barlow Semi Condensed 400/500/600 with LANG_INIT_SCRIPT', () => {
  const layout = read('app/layout.js');

  assert.ok(layout.includes('noto-sans-ethiopic-ethiopic-wght-normal.woff2'));
  assert.ok(layout.includes('noto-sans-ethiopic-latin-wght-normal.woff2'));
  assert.ok(layout.includes('variable: "--font-ethiopic"'));

  assert.ok(layout.includes('barlow-semi-condensed-latin-400-normal.woff2'));
  assert.ok(layout.includes('barlow-semi-condensed-latin-500-normal.woff2'));
  assert.ok(layout.includes('barlow-semi-condensed-latin-600-normal.woff2'));
  assert.ok(layout.includes('variable: "--font-barlow-semi-condensed"'));
  assert.equal(layout.includes('barlow-condensed-latin-'), false);

  assert.ok(layout.includes('${notoSansEthiopic.variable} ${barlowSemiCondensed.variable}'));
  assert.ok(layout.includes('LANG_INIT_SCRIPT'));
  assert.ok(layout.includes("localStorage.getItem('hms_lang')"));
  assert.ok(layout.includes("if(l!=='am'&&l!=='en'&&l!=='om'){l='am';}"));
  assert.ok(layout.includes('suppressHydrationWarning'));
});

test('app/globals.css sets language-aware --font-app, @theme inline --font-sans, and preserves print rules', () => {
  const css = read('app/globals.css');

  assert.match(css, /@theme inline\s*\{\s*--font-sans:\s*var\(--font-app\);\s*\}/);
  assert.match(css, /html\[lang="am"\]\s*\{[\s\S]*?--font-app:\s*[\s\S]*?var\(--font-ethiopic\)/);
  assert.match(css, /html\[lang="en"\],\s*html\[lang="om"\]\s*\{[\s\S]*?--font-app:\s*[\s\S]*?var\(--font-barlow-semi-condensed\),\s*var\(--font-ethiopic\)/);
  assert.match(css, /body\s*\{[\s\S]*?font-family:\s*var\(--font-app\);/);

  // Thermal ticket and A4 report print rules remain unchanged
  assert.ok(css.includes('body.bono-print-ticket #bono-thermal-ticket'));
  assert.ok(css.includes('font-family: ui-monospace, "Courier New", Courier, monospace;'));
  assert.ok(css.includes('body.bono-print-report #bono-report-doc'));
  assert.ok(css.includes('font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;'));
});

test('LanguageProvider syncs document.documentElement.lang without reload and /menu drops Geist override', () => {
  const provider = read('app/components/LanguageProvider.jsx');
  assert.ok(provider.includes('document.documentElement.lang = lang'));
  assert.ok(provider.includes('SUPPORTED_LANGS.includes(saved) ? saved : defaultLang'));

  const menu = read('app/menu/page.js');
  assert.equal(menu.includes('--font-geist-sans'), false);
});
