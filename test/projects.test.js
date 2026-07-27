import assert from 'node:assert/strict';
import test from 'node:test';

import {
  addComment,
  createProject,
  createReminder,
  deleteComment,
  getProjectDetail,
  listProjects,
  summarise,
  updateProject,
  upsertContact,
} from '../src/api.js';
import { openDb } from '../src/db.js';
import { addDays, today } from '../src/util.js';

const freshDb = () => openDb(':memory:', { dirs: false });

function seed(db) {
  createProject(db, {
    project_number: 'P-001',
    project_name: 'Riverside Hotel',
    project_manager: 'John Campbell',
    estimated_value: '250000',
    estimated_order_date: '2026-11-02',
    status: 'Specifying',
    contacts: {
      specifier: { company: 'Fowler Architects', email: 'priya@fowler.co.uk' },
      main_contractor: { company: 'Barr Construction', email: 'alice@barr.co.uk' },
    },
  });
  createProject(db, {
    project_number: 'P-002',
    project_name: 'City Library',
    project_manager: 'Dana Reid',
    estimated_value: '80000',
    status: 'Lost',
  });
  createProject(db, {
    project_number: 'P-003',
    project_name: 'Leisure Centre',
    project_manager: 'John Campbell',
    estimated_value: '410000',
    status: 'Awarded',
    contacts: { tiling_contractor: { company: 'Kane Tiling', email: 'ops@kanetiling.co.uk' } },
  });
}

/* ------------------------------------------------------------- validation --- */

test('a project needs a number and a name', () => {
  const db = freshDb();
  assert.throws(() => createProject(db, { project_name: 'No number' }), /Project Number is required/);
  assert.throws(() => createProject(db, { project_number: 'P-9' }), /Project Name is required/);
  db.close();
});

test('duplicate project numbers are refused with a readable message', () => {
  const db = freshDb();
  createProject(db, { project_number: 'P-001', project_name: 'First' });
  assert.throws(
    () => createProject(db, { project_number: 'P-001', project_name: 'Second' }),
    /already in use/,
  );
  db.close();
});

test('a malformed email is rejected before it reaches the database', () => {
  const db = freshDb();
  assert.throws(
    () =>
      createProject(db, {
        project_number: 'P-1',
        project_name: 'Test',
        contacts: { main_contractor: { company: 'Barr', email: 'alice at barr' } },
      }),
    /does not look like an email/,
  );
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM projects').get().n, 0, 'the whole create rolled back');
  db.close();
});

test('a malformed date is rejected', () => {
  const db = freshDb();
  assert.throws(
    () => createProject(db, { project_number: 'P-1', project_name: 'T', estimated_order_date: '02/11/2026' }),
    /YYYY-MM-DD/,
  );
  db.close();
});

test('money is accepted in the formats people paste in', () => {
  const db = freshDb();
  const project = createProject(db, {
    project_number: 'P-1',
    project_name: 'T',
    estimated_value: '£1,250,000',
  });
  assert.equal(project.estimated_value, 1250000);
  db.close();
});

/* ----------------------------------------------------------------- reading --- */

test('listProjects returns contacts keyed by role, plus activity counts', () => {
  const db = freshDb();
  seed(db);

  const rows = listProjects(db);
  assert.equal(rows.length, 3);

  const riverside = rows.find((r) => r.project_number === 'P-001');
  assert.equal(riverside.contacts.specifier.company, 'Fowler Architects');
  assert.equal(riverside.contacts.main_contractor.email, 'alice@barr.co.uk');
  assert.equal(riverside.contacts.tiling_contractor, undefined, 'absent roles are simply missing');
  assert.equal(riverside.comment_count, 0);
  assert.equal(riverside.document_count, 0);
  assert.equal(riverside.reminder_count, 0);
  db.close();
});

test('search matches project fields and contact details alike', () => {
  const db = freshDb();
  seed(db);

  assert.equal(listProjects(db, { search: 'Riverside' }).length, 1);
  assert.equal(listProjects(db, { search: 'P-00' }).length, 3);
  assert.equal(listProjects(db, { search: 'Fowler' }).length, 1, 'matches a specifier company');
  assert.equal(listProjects(db, { search: 'kanetiling.co.uk' }).length, 1, 'matches an email address');
  assert.equal(listProjects(db, { search: 'Campbell' }).length, 2, 'matches a project manager');
  assert.equal(listProjects(db, { search: 'nothing here' }).length, 0);
  db.close();
});

test('filters narrow by status and manager', () => {
  const db = freshDb();
  seed(db);

  assert.equal(listProjects(db, { status: 'Awarded' }).length, 1);
  assert.equal(listProjects(db, { manager: 'John Campbell' }).length, 2);
  assert.equal(listProjects(db, { status: 'Awarded', manager: 'Dana Reid' }).length, 0);
  assert.equal(listProjects(db, { status: 'all', manager: 'all' }).length, 3);
  db.close();
});

test('sorting is applied, with empty values last', () => {
  const db = freshDb();
  seed(db);

  const byValue = listProjects(db, { sort: 'estimated_value', dir: 'desc' });
  assert.deepEqual(byValue.map((p) => p.project_number), ['P-003', 'P-001', 'P-002']);

  const byDate = listProjects(db, { sort: 'estimated_order_date', dir: 'asc' });
  assert.equal(byDate[0].project_number, 'P-001', 'the only project with a date leads');
  assert.equal(byDate[0].estimated_order_date, '2026-11-02');
  assert.ok(!byDate[1].estimated_order_date, 'projects without a date sort to the end');
  db.close();
});

test('an unknown sort column falls back instead of failing', () => {
  const db = freshDb();
  seed(db);
  const rows = listProjects(db, { sort: 'estimated_value; DROP TABLE projects', dir: 'desc' });
  assert.equal(rows.length, 3);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM projects').get().n, 3, 'tables intact');
  db.close();
});

/* ----------------------------------------------------------------- writing --- */

test('a partial update leaves untouched fields alone', () => {
  const db = freshDb();
  const created = createProject(db, {
    project_number: 'P-001',
    project_name: 'Riverside Hotel',
    project_manager: 'John Campbell',
    estimated_value: '250000',
    status: 'Specifying',
  });

  const updated = updateProject(db, created.id, { status: 'Awarded' });
  assert.equal(updated.status, 'Awarded');
  assert.equal(updated.project_name, 'Riverside Hotel');
  assert.equal(updated.estimated_value, 250000);
  assert.equal(updated.project_manager, 'John Campbell');
  db.close();
});

test('getProjectDetail always returns all three contact slots', () => {
  const db = freshDb();
  const created = createProject(db, { project_number: 'P-1', project_name: 'T' });
  const detail = getProjectDetail(db, created.id);

  assert.deepEqual(Object.keys(detail.contacts).sort(), [
    'main_contractor',
    'specifier',
    'tiling_contractor',
  ]);
  assert.equal(detail.contacts.specifier.email, '', 'empty slots are blank, not missing');
  db.close();
});

test('upsertContact replaces rather than duplicating the row for a role', () => {
  const db = freshDb();
  const project = createProject(db, { project_number: 'P-1', project_name: 'T' });

  upsertContact(db, project.id, 'main_contractor', { company: 'Barr', email: 'a@barr.co.uk' });
  upsertContact(db, project.id, 'main_contractor', { company: 'Barr Construction', email: 'alice@barr.co.uk' });

  const rows = db.prepare('SELECT * FROM contacts WHERE project_id = ?').all(project.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].company, 'Barr Construction');
  assert.equal(rows[0].email, 'alice@barr.co.uk');
  db.close();
});

test('an email address is normalised to lower case', () => {
  const db = freshDb();
  const project = createProject(db, { project_number: 'P-1', project_name: 'T' });
  const contact = upsertContact(db, project.id, 'specifier', { email: 'Priya@Fowler.CO.UK' });
  assert.equal(contact.email, 'priya@fowler.co.uk');
  db.close();
});

test('comments are stored newest-first and can be deleted', () => {
  const db = freshDb();
  const project = createProject(db, { project_number: 'P-1', project_name: 'T' });

  addComment(db, project.id, { body: 'Spoke to the architect.', author: 'John' });
  const second = addComment(db, project.id, { body: 'Samples sent.', author: 'John' });

  const detail = getProjectDetail(db, project.id);
  assert.equal(detail.comments.length, 2);
  assert.equal(detail.comments[0].body, 'Samples sent.', 'newest first');

  deleteComment(db, second.id);
  assert.equal(getProjectDetail(db, project.id).comments.length, 1);
  db.close();
});

test('an empty comment is refused', () => {
  const db = freshDb();
  const project = createProject(db, { project_number: 'P-1', project_name: 'T' });
  assert.throws(() => addComment(db, project.id, { body: '   ' }), /Comment is required/);
  db.close();
});

test('deleting a project cascades to its contacts and comments', () => {
  const db = freshDb();
  seed(db);
  const project = listProjects(db, { search: 'Riverside' })[0];
  addComment(db, project.id, { body: 'A note' });

  db.prepare('DELETE FROM projects WHERE id = ?').run(project.id);

  assert.equal(
    db.prepare('SELECT COUNT(*) AS n FROM contacts WHERE project_id = ?').get(project.id).n,
    0,
  );
  assert.equal(
    db.prepare('SELECT COUNT(*) AS n FROM comments WHERE project_id = ?').get(project.id).n,
    0,
  );
  db.close();
});

test('missing records raise a 404 rather than returning undefined', () => {
  const db = freshDb();
  assert.throws(() => getProjectDetail(db, 999), (err) => err.status === 404);
  db.close();
});

/* -------------------------------------------------------------- statistics --- */

test('the summary separates the open pipeline from won and lost work', () => {
  const db = freshDb();
  seed(db);

  const summary = summarise(db);
  assert.equal(summary.total_projects, 3);
  assert.equal(summary.total_value, 740000);
  // P-002 is Lost, so it drops out of the open pipeline.
  assert.equal(summary.pipeline_projects, 2);
  assert.equal(summary.pipeline_value, 660000);
  assert.deepEqual(summary.managers, ['Dana Reid', 'John Campbell']);
  assert.equal(summary.open_drafts, 0);
  db.close();
});

test('the summary counts reminders coming up in the next week', () => {
  const db = freshDb();
  const project = createProject(db, {
    project_number: 'P-1',
    project_name: 'T',
    contacts: { main_contractor: { company: 'Barr', email: 'a@barr.co.uk' } },
  });

  const base = { role: 'main_contractor', frequency: 'monthly', subject: 'S', body: 'B' };
  createReminder(db, project.id, { ...base, title: 'Soon', next_due: addDays(today(), 3) });
  createReminder(db, project.id, { ...base, title: 'Later', next_due: addDays(today(), 40) });

  assert.equal(summarise(db).reminders_due_soon, 1, 'only the one inside 7 days counts');
  db.close();
});

test('the summary flags reminders whose role has no email address', () => {
  const db = freshDb();
  const project = createProject(db, {
    project_number: 'P-1',
    project_name: 'T',
    contacts: { main_contractor: { company: 'Barr', email: 'a@barr.co.uk' } },
  });

  const base = { frequency: 'monthly', subject: 'S', body: 'B', next_due: addDays(today(), 3) };
  createReminder(db, project.id, { ...base, role: 'main_contractor', title: 'Can send' });
  createReminder(db, project.id, { ...base, role: 'specifier', title: 'Cannot send' });

  assert.equal(summarise(db).reminders_without_email, 1, 'the specifier has no address');

  // Filling the address in clears the warning.
  upsertContact(db, project.id, 'specifier', { company: 'Fowler', email: 'p@fowler.co.uk' });
  assert.equal(summarise(db).reminders_without_email, 0);

  // A paused reminder is not a problem to fix.
  const paused = createReminder(db, project.id, {
    ...base,
    role: 'tiling_contractor',
    title: 'Paused',
    active: false,
  });
  assert.ok(paused.id);
  assert.equal(summarise(db).reminders_without_email, 0, 'paused reminders are not counted');
  db.close();
});
