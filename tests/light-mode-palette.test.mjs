import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('globals.css defines Soft Enterprise White Light Mode tokens without altering Dark Mode', () => {
  const css = read('app/globals.css');

  // Light Mode tokens
  assert.match(css, /:root\s*\{[\s\S]*?--c-bg:\s*#F3F5F7;/);
  assert.match(css, /:root\s*\{[\s\S]*?--c-surface:\s*#FAFBFC;/);
  assert.match(css, /:root\s*\{[\s\S]*?--c-elevated:\s*#FFFFFF;/);
  assert.match(css, /:root\s*\{[\s\S]*?--c-card:\s*#FAFBFC;/);
  assert.match(css, /:root\s*\{[\s\S]*?--c-border:\s*#E5E9EF;/);
  assert.match(css, /:root\s*\{[\s\S]*?--c-text:\s*#17212B;/);
  assert.match(css, /:root\s*\{[\s\S]*?--c-muted:\s*#667085;/);
  assert.match(css, /:root\s*\{[\s\S]*?--c-accent:\s*#FF5E00;/);
  assert.match(css, /:root\s*\{[\s\S]*?--c-accent-strong:\s*#FF5E00;/);
  assert.equal(css.includes('#F4C900'), false);

  // Dark Mode tokens preserved untouched
  assert.match(css, /html\.dark\s*\{[\s\S]*?--c-bg:\s*#12131A;/);
  assert.match(css, /html\.dark\s*\{[\s\S]*?--c-surface:\s*#1C1D24;/);
  assert.match(css, /html\.dark\s*\{[\s\S]*?--c-card:\s*#1C1D24;/);
  assert.match(css, /html\.dark\s*\{[\s\S]*?--c-accent:\s*#FF5E00;/);
  assert.match(css, /html\.dark\s*\{[\s\S]*?--c-accent-strong:\s*#F97316;/);
  assert.match(css, /html\.dark\s*\{[\s\S]*?--c-text:\s*#FFFFFF;/);
  assert.match(css, /html\.dark\s*\{[\s\S]*?--c-muted:\s*#94A3B8;/);
  assert.match(css, /html\.dark\s*\{[\s\S]*?--c-border:\s*#2A2B36;/);
});

test('shared UI primitives and portals apply Soft Enterprise White in Light Mode while preserving Dark Mode and typography', () => {
  const hotelUi = read('app/components/hotel/ui.jsx');
  assert.ok(hotelUi.includes('bg-[#FAFBFC]'));
  assert.ok(hotelUi.includes('border-[#E5E9EF]/85'));
  assert.ok(hotelUi.includes('bg-[#FF5E00]'));
  assert.equal(hotelUi.includes('#F4C900'), false);
  assert.ok(hotelUi.includes('text-[#17212B]'));
  assert.ok(hotelUi.includes('dark:bg-[#1C1D24]'));
  assert.ok(hotelUi.includes('dark:bg-[#FF5E00]'));

  const themeToggle = read('app/components/ThemeToggleHome.jsx');
  assert.equal(themeToggle.includes('transition-all'), false);
  assert.ok(themeToggle.includes('focus-visible:ring-2'));

  const layout = read('app/layout.js');
  assert.ok(layout.includes('color: "#F3F5F7"'));
  assert.ok(layout.includes('color: "#12131A"'));
  assert.ok(layout.includes('--font-ethiopic'));
  assert.ok(layout.includes('--font-barlow-semi-condensed'));
});
