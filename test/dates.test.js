import assert from 'node:assert/strict';
import test from 'node:test';

import { addDays, addMonths, daysBetween, isISODate, parseMoney, safeFilename } from '../src/util.js';

test('addDays crosses month and year boundaries', () => {
  assert.equal(addDays('2026-01-31', 1), '2026-02-01');
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(addDays('2026-03-01', -1), '2026-02-28');
  assert.equal(addDays('2024-03-01', -1), '2024-02-29', 'leap year');
});

test('addMonths clamps to the end of short months', () => {
  assert.equal(addMonths('2026-01-31', 1), '2026-02-28');
  assert.equal(addMonths('2024-01-31', 1), '2024-02-29', 'leap year');
  assert.equal(addMonths('2026-01-15', 1), '2026-02-15');
  assert.equal(addMonths('2026-12-15', 1), '2027-01-15');
});

test('addMonths keeps the original anchor day rather than drifting', () => {
  // Jan 31 -> Feb 28 -> Mar 31: without the anchor, the 28th would stick.
  const feb = addMonths('2026-01-31', 1, 31);
  assert.equal(feb, '2026-02-28');
  assert.equal(addMonths(feb, 1, 31), '2026-03-31');
  assert.equal(addMonths('2026-04-30', 1, 31), '2026-05-31');
});

test('addMonths handles quarterly and yearly steps', () => {
  assert.equal(addMonths('2026-01-31', 3, 31), '2026-04-30');
  assert.equal(addMonths('2026-02-28', 12, 28), '2027-02-28');
});

test('isISODate rejects impossible dates', () => {
  assert.ok(isISODate('2026-07-27'));
  assert.ok(!isISODate('2026-02-30'));
  assert.ok(!isISODate('2026-13-01'));
  assert.ok(!isISODate('27/07/2026'));
  assert.ok(!isISODate(''));
  assert.ok(!isISODate(null));
});

test('daysBetween is inclusive of direction', () => {
  assert.equal(daysBetween('2026-07-27', '2026-07-30'), 3);
  assert.equal(daysBetween('2026-07-30', '2026-07-27'), -3);
  assert.equal(daysBetween('2026-07-27', '2026-07-27'), 0);
});

test('parseMoney copes with what users actually type', () => {
  assert.equal(parseMoney('125000'), 125000);
  assert.equal(parseMoney('£125,000'), 125000);
  assert.equal(parseMoney('125 000.50'), 125000.5);
  assert.equal(parseMoney(125000), 125000);
  assert.equal(parseMoney(''), null);
  assert.equal(parseMoney(null), null);
  assert.equal(parseMoney('not a number'), null);
});

test('safeFilename strips path separators and control characters', () => {
  const traversal = safeFilename('../../etc/passwd');
  assert.ok(!traversal.includes('/'), 'no forward slashes survive');
  assert.ok(!traversal.includes('\\'), 'no backslashes survive');
  assert.ok(!traversal.startsWith('.'), 'cannot start with a dot');

  assert.equal(safeFilename('drawing rev A.pdf'), 'drawing rev A.pdf', 'ordinary names untouched');
  assert.equal(safeFilename(`bad${String.fromCharCode(7)}name.pdf`), 'badname.pdf');
  assert.equal(safeFilename('quote"and<brackets>.pdf'), 'quote_and_brackets_.pdf');
  assert.equal(safeFilename(''), 'file');
});
