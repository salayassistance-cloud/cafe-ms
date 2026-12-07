import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = process.cwd();
const staffSrc = fs.readFileSync(path.join(ROOT, 'app/components/StaffManagement.jsx'), 'utf8');

test('WP-STAFF-WAITER-DETAIL: removes redundant status/level text, subtitles, By Role section, and PIN helper notes', () => {
  const forbidden = [
    "t('staffNotConfigured')",
    "t('staffLevel')",
    "t('staffByRole')",
    "t('staffIndividualPinNoteA')",
    "t('staffIndividualPinNoteB')",
    "t('staffRolePinNoteA')",
    "t('staffRolePinNoteB')",
    "t('staffPinFooterNote')",
    "t('staffPinsNeverShown')",
    "t('staffCanLogin')",
    "t('staffCannotLogin')",
    'PAYMENT_PENDING',
  ];
  for (const token of forbidden) {
    assert.equal(staffSrc.includes(token), false, `Forbidden UI token still present: ${token}`);
  }
  const pinModalStart = staffSrc.indexOf('{/* PIN reset */}');
  assert.ok(pinModalStart > 0);
  const pinModalSlice = staffSrc.slice(pinModalStart);
  assert.equal(pinModalSlice.includes('Choose a 4-digit numeric PIN.'), false);
  const overviewStart = staffSrc.indexOf('aria-label="Staff overview"');
  const overviewEnd = staffSrc.indexOf('</section>', overviewStart);
  const overviewSlice = staffSrc.slice(overviewStart, overviewEnd);
  assert.equal(overviewSlice.includes("t('staffAllRoles')"), false);
});

test('WP-STAFF-WAITER-DETAIL: preserves staff identity, role/active status, PIN controls, and payment data', () => {
  const required = [
    'selectedWaiter.name',
    '@{selectedWaiter.username}',
    'roleLabel(selectedWaiter.role)',
    "selectedWaiter.isActive ? t('staffActive') : t('staffDisabled')",
    "t('staffCurrentMgrPin')",
    "t('staffNewPin')",
    "t('staffConfirmPin')",
    "t('staffResetPin')",
    'detailData.kpis.paidOrdersByPayment',
    'detailData.kpis.paidRevenueByPayment',
    'detailData.kpis.avgPaidValue',
    'detailData.paymentBreakdown.cash',
    'detailData.paymentBreakdown.transfer',
    'detailData.paymentBreakdown.pending',
    'detailData.paymentBreakdown.rejected',
  ];
  for (const token of required) {
    assert.ok(staffSrc.includes(token), `Required element missing: ${token}`);
  }
});

test('WP-STAFF-WAITER-DETAIL: formats ETB payment values cleanly including zero values and preserves light/dark responsive classes', () => {
  const match = staffSrc.match(/function fmtEtb\(value\)\s*\{[\s\S]*?\n\}/);
  assert.ok(match, 'fmtEtb helper must be defined in StaffManagement.jsx');
  const ctx = {};
  vm.runInNewContext(`${match[0]}; this.fmtEtb = fmtEtb;`, ctx);

  assert.equal(ctx.fmtEtb(0), '0 ETB');
  assert.equal(ctx.fmtEtb(null), '0 ETB');
  assert.equal(ctx.fmtEtb(undefined), '0 ETB');
  assert.equal(ctx.fmtEtb(1250), '1,250 ETB');
  assert.equal(ctx.fmtEtb(12345.5), '12,345.5 ETB');

  assert.ok(staffSrc.includes('grid-cols-1 sm:grid-cols-3'));
  assert.ok(staffSrc.includes('dark:bg-[#1C1D24]'));
  assert.ok(staffSrc.includes('dark:bg-[#12131A]'));
  assert.ok(staffSrc.includes('tabular-nums'));
});
