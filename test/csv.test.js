import assert from 'node:assert/strict';
import test from 'node:test';

import { exportProjectsCsv, createProject } from '../src/api.js';
import { coerceDate, importRecords, mapCsvRows, parseCsv, toCsv } from '../src/csv.js';
import { openDb } from '../src/db.js';

const freshDb = () => openDb(':memory:', { dirs: false });

test('parseCsv handles quotes, embedded commas and newlines', () => {
  const rows = parseCsv('a,b\r\n"one, two","line1\nline2"\r\n"say ""hi""",plain\r\n');
  assert.deepEqual(rows, [
    ['a', 'b'],
    ['one, two', 'line1\nline2'],
    ['say "hi"', 'plain'],
  ]);
});

test('parseCsv strips a UTF-8 BOM and ignores blank lines', () => {
  const rows = parseCsv('﻿a,b\n1,2\n\n\n3,4\n');
  assert.deepEqual(rows, [['a', 'b'], ['1', '2'], ['3', '4']]);
});

test('parseCsv accepts CRLF, LF and lone-CR line endings', () => {
  const expected = [['a', 'b'], ['1', '2']];
  assert.deepEqual(parseCsv('a,b\r\n1,2\r\n'), expected, 'Windows');
  assert.deepEqual(parseCsv('a,b\n1,2\n'), expected, 'Unix');
  assert.deepEqual(parseCsv('a,b\r1,2\r'), expected, 'classic Mac exports');
  assert.deepEqual(parseCsv('a,b\r\n1,2'), expected, 'no trailing newline');
});

test('a CRLF inside a quoted field is kept, not treated as a row break', () => {
  assert.deepEqual(parseCsv('a,b\r\n"line1\r\nline2",2\r\n'), [
    ['a', 'b'],
    ['line1\r\nline2', '2'],
  ]);
});

test('toCsv quotes what needs quoting and neutralises formulas', () => {
  const csv = toCsv([{ a: 'plain', b: 'has,comma' }], [['a', 'A'], ['b', 'B']]);
  assert.ok(csv.startsWith('﻿A,B\r\n'));
  assert.ok(csv.includes('"has,comma"'));

  const risky = toCsv([{ a: '=1+1' }], [['a', 'A']]);
  assert.ok(risky.includes("'=1+1"), 'a leading = is escaped so Excel does not evaluate it');
});

test('coerceDate accepts the formats a UK spreadsheet produces', () => {
  assert.equal(coerceDate('2026-11-02'), '2026-11-02');
  assert.equal(coerceDate('02/11/2026'), '2026-11-02');
  assert.equal(coerceDate('2-11-2026'), '2026-11-02');
  assert.equal(coerceDate('02/11/26'), '2026-11-02');
  assert.equal(coerceDate(''), null);
  assert.equal(coerceDate('next spring'), null);
});

test('mapCsvRows matches headers regardless of case and spacing', () => {
  const rows = parseCsv(
    [
      'Project Number,Project  Name,PM,Estimated Value,Main Contractor,Main Contractor Email,Project Status',
      'P-100,Grand Hotel,J Campbell,"£1,250,000",Barr Construction,alice@barr.co.uk,Tender',
    ].join('\n'),
  );

  const { records, errors } = mapCsvRows(rows);
  assert.deepEqual(errors, []);
  assert.equal(records.length, 1);

  const [record] = records;
  assert.equal(record.project.project_number, 'P-100');
  assert.equal(record.project.project_name, 'Grand Hotel');
  assert.equal(record.project.project_manager, 'J Campbell');
  assert.equal(record.project.estimated_value, 1250000);
  assert.equal(record.project.status, 'Tender');

  const main = record.contacts.find((c) => c.role === 'main_contractor');
  assert.equal(main.company, 'Barr Construction');
  assert.equal(main.email, 'alice@barr.co.uk');
});

test('mapCsvRows reports a bad email per row without abandoning the import', () => {
  const rows = parseCsv(
    [
      'Project Number,Project Name,Main Contractor Email',
      'P-1,Good project,alice@barr.co.uk',
      'P-2,Bad email,not-an-email',
      'P-3,Also good,bob@barr.co.uk',
    ].join('\n'),
  );

  const { records, errors } = mapCsvRows(rows);
  assert.equal(records.length, 2, 'the two valid rows still import');
  assert.equal(errors.length, 1);
  assert.match(errors[0], /Line 3/);
});

test('mapCsvRows refuses a file with no recognisable key column', () => {
  const { records, errors } = mapCsvRows(parseCsv('Colour,Size\nred,large\n'));
  assert.equal(records.length, 0);
  assert.match(errors[0], /Project Number/);
});

test('importing twice updates rather than duplicating, and blanks do not wipe data', () => {
  const db = freshDb();

  const first = mapCsvRows(
    parseCsv(
      [
        'Project Number,Project Name,Project Manager,Estimated Value,Main Contractor,Main Contractor Email',
        'P-100,Grand Hotel,J Campbell,1250000,Barr Construction,alice@barr.co.uk',
      ].join('\n'),
    ),
  );
  const summaryOne = importRecords(db, first.records);
  assert.deepEqual({ created: summaryOne.created, updated: summaryOne.updated }, { created: 1, updated: 0 });

  // Re-import with the value and email columns blank.
  const second = mapCsvRows(
    parseCsv(
      [
        'Project Number,Project Name,Project Manager,Estimated Value,Main Contractor,Main Contractor Email',
        'P-100,Grand Hotel Phase 2,,,Barr Construction,',
      ].join('\n'),
    ),
  );
  const summaryTwo = importRecords(db, second.records);
  assert.deepEqual({ created: summaryTwo.created, updated: summaryTwo.updated }, { created: 0, updated: 1 });

  const project = db.prepare('SELECT * FROM projects WHERE project_number = ?').get('P-100');
  assert.equal(project.project_name, 'Grand Hotel Phase 2', 'provided values overwrite');
  assert.equal(project.estimated_value, 1250000, 'a blank cell keeps the existing value');
  assert.equal(project.project_manager, 'J Campbell', 'a blank cell keeps the existing manager');

  const contact = db
    .prepare('SELECT * FROM contacts WHERE project_id = ? AND role = ?')
    .get(project.id, 'main_contractor');
  assert.equal(contact.email, 'alice@barr.co.uk', 'a blank email keeps the existing address');
  db.close();
});

test('export produces a file that can be imported straight back', () => {
  const db = freshDb();
  createProject(db, {
    project_number: 'P-200',
    project_name: 'Museum, East Wing',
    project_manager: 'J Campbell',
    estimated_value: '95000.5',
    estimated_order_date: '2026-09-14',
    status: 'Awarded',
    contacts: {
      specifier: { company: 'Fowler Architects', email: 'spec@fowler.co.uk' },
      main_contractor: { company: 'Barr Construction', email: 'alice@barr.co.uk' },
    },
  });

  const csv = exportProjectsCsv(db);
  const { records, errors } = mapCsvRows(parseCsv(csv));
  assert.deepEqual(errors, []);
  assert.equal(records.length, 1);

  const [record] = records;
  assert.equal(record.project.project_number, 'P-200');
  assert.equal(record.project.project_name, 'Museum, East Wing', 'the comma survives the round trip');
  assert.equal(record.project.estimated_value, 95000.5);
  assert.equal(record.project.estimated_order_date, '2026-09-14');
  assert.equal(record.project.status, 'Awarded');
  assert.equal(
    record.contacts.find((c) => c.role === 'specifier').email,
    'spec@fowler.co.uk',
  );

  // Re-importing the export must be a no-op update, not a duplicate.
  const summary = importRecords(db, records);
  assert.deepEqual({ created: summary.created, updated: summary.updated }, { created: 0, updated: 1 });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM projects').get().n, 1);
  db.close();
});
