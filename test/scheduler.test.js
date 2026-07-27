import assert from 'node:assert/strict';
import test from 'node:test';

import { createProject, createReminder, listDrafts, runReminderNow } from '../src/api.js';
import { openDb } from '../src/db.js';
import { advancePast, nextDueDate, runScheduler } from '../src/scheduler.js';

function freshDb() {
  return openDb(':memory:', { dirs: false });
}

function seedProject(db, overrides = {}) {
  return createProject(db, {
    project_number: 'P-001',
    project_name: 'Riverside Hotel',
    project_manager: 'John Campbell',
    estimated_value: '250000',
    estimated_order_date: '2026-11-02',
    status: 'Specifying',
    contacts: {
      main_contractor: {
        company: 'Barr Construction',
        contact_name: 'Alice Nolan',
        email: 'alice@barr-construction.co.uk',
      },
    },
    ...overrides,
  });
}

/* ------------------------------------------------------------- recurrence --- */

test('nextDueDate steps each frequency correctly', () => {
  assert.equal(nextDueDate('2026-07-27', 'weekly'), '2026-08-03');
  assert.equal(nextDueDate('2026-07-27', 'fortnightly'), '2026-08-10');
  assert.equal(nextDueDate('2026-07-27', 'monthly'), '2026-08-27');
  assert.equal(nextDueDate('2026-07-27', 'quarterly'), '2026-10-27');
  assert.equal(nextDueDate('2026-07-27', 'biannually'), '2027-01-27');
  assert.equal(nextDueDate('2026-07-27', 'annually'), '2027-07-27');
  assert.equal(nextDueDate('2026-07-27', 'custom_days', { intervalDays: 10 }), '2026-08-06');
});

test('a one-off reminder does not recur', () => {
  assert.equal(nextDueDate('2026-07-27', 'once'), null);
  assert.equal(advancePast('2026-01-01', '2026-07-27', 'once'), null);
});

test('custom_days rejects a missing or nonsense interval', () => {
  assert.throws(() => nextDueDate('2026-07-27', 'custom_days'), /at least 1 day/);
  assert.throws(() => nextDueDate('2026-07-27', 'custom_days', { intervalDays: 0 }), /at least 1 day/);
});

test('advancePast skips a backlog instead of drafting one email per missed cycle', () => {
  // Reminder was due in January; the server has not run since. The next due date
  // should be the first one after today, not January again.
  const next = advancePast('2026-01-15', '2026-07-27', 'monthly', { anchorDay: 15 });
  assert.equal(next, '2026-08-15');
});

test('advancePast returns the very next slot when only one cycle has passed', () => {
  assert.equal(advancePast('2026-07-20', '2026-07-27', 'weekly'), '2026-08-03');
});

/* --------------------------------------------------------- draft creation --- */

test('a due reminder produces one draft and rolls the schedule forward', () => {
  const db = freshDb();
  const project = seedProject(db);

  const reminder = createReminder(db, project.id, {
    role: 'main_contractor',
    title: 'Tiling contractor chase',
    frequency: 'monthly',
    next_due: '2026-07-27',
    subject: '{{project_number}} - {{project_name}} | Tiling contractor',
    body: 'Hi {{contact_first_name}}, has a tiling contractor been appointed on {{project_name}}?',
  });

  const result = runScheduler(db, { now: new Date('2026-07-27T09:00:00Z') });
  assert.equal(result.created, 1);

  const drafts = listDrafts(db, { status: 'draft' });
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].to_email, 'alice@barr-construction.co.uk');
  assert.equal(drafts[0].subject, 'P-001 - Riverside Hotel | Tiling contractor');
  assert.match(drafts[0].body, /^Hi Alice, has a tiling contractor been appointed on Riverside Hotel\?$/);

  const after = db.prepare('SELECT next_due FROM reminders WHERE id = ?').get(reminder.id);
  assert.equal(after.next_due, '2026-08-27');
  db.close();
});

test('running the scheduler twice on the same day does not duplicate a draft', () => {
  const db = freshDb();
  const project = seedProject(db);
  createReminder(db, project.id, {
    role: 'main_contractor',
    title: 'Chase',
    frequency: 'monthly',
    next_due: '2026-07-27',
    subject: 'Subject',
    body: 'Body',
  });

  const now = new Date('2026-07-27T09:00:00Z');
  assert.equal(runScheduler(db, { now }).created, 1);
  // The second run finds nothing due, because the first run moved next_due on.
  assert.equal(runScheduler(db, { now }).created, 0);
  assert.equal(listDrafts(db, { status: 'draft' }).length, 1);
  db.close();
});

test('a reminder with no email address is skipped but keeps its schedule moving', () => {
  const db = freshDb();
  const project = seedProject(db);

  const reminder = createReminder(db, project.id, {
    role: 'tiling_contractor', // no contact saved for this role
    title: 'Programme check',
    frequency: 'monthly',
    next_due: '2026-07-27',
    subject: 'Subject',
    body: 'Body',
  });

  const result = runScheduler(db, { now: new Date('2026-07-27T09:00:00Z') });
  assert.equal(result.created, 0);
  assert.equal(result.skipped, 1);

  const after = db.prepare('SELECT next_due, active FROM reminders WHERE id = ?').get(reminder.id);
  assert.equal(after.next_due, '2026-08-27', 'schedule still advances');
  assert.equal(after.active, 1, 'reminder stays active so it works once an email is added');
  db.close();
});

test('a one-off reminder deactivates itself after firing', () => {
  const db = freshDb();
  const project = seedProject(db);
  const reminder = createReminder(db, project.id, {
    role: 'main_contractor',
    title: 'Single chase',
    frequency: 'once',
    next_due: '2026-07-27',
    subject: 'Subject',
    body: 'Body',
  });

  const result = runScheduler(db, { now: new Date('2026-07-27T09:00:00Z') });
  assert.equal(result.created, 1);
  assert.equal(result.deactivated, 1);

  const after = db.prepare('SELECT active FROM reminders WHERE id = ?').get(reminder.id);
  assert.equal(after.active, 0);
  db.close();
});

test('a paused reminder is ignored even when overdue', () => {
  const db = freshDb();
  const project = seedProject(db);
  createReminder(db, project.id, {
    role: 'main_contractor',
    title: 'Paused chase',
    frequency: 'monthly',
    next_due: '2026-01-01',
    subject: 'Subject',
    body: 'Body',
    active: false,
  });

  assert.equal(runScheduler(db, { now: new Date('2026-07-27T09:00:00Z') }).created, 0);
  db.close();
});

test('a long outage produces one catch-up draft, not one per missed month', () => {
  const db = freshDb();
  const project = seedProject(db);
  createReminder(db, project.id, {
    role: 'main_contractor',
    title: 'Monthly chase',
    frequency: 'monthly',
    next_due: '2026-01-15',
    subject: 'Subject',
    body: 'Body',
  });

  const result = runScheduler(db, { now: new Date('2026-07-27T09:00:00Z') });
  assert.equal(result.created, 1, 'one draft, not six');
  assert.equal(listDrafts(db, { status: 'draft' }).length, 1);
  db.close();
});

test('creating a reminder defaults to tomorrow so nothing sends unreviewed', () => {
  const db = freshDb();
  const project = seedProject(db);
  const reminder = createReminder(db, project.id, {
    role: 'main_contractor',
    title: 'Chase',
    frequency: 'monthly',
    subject: 'Subject',
    body: 'Body',
  });

  assert.ok(reminder.next_due > new Date().toISOString().slice(0, 10));
  db.close();
});

test('"draft now" works off-schedule and reports a repeat attempt', () => {
  const db = freshDb();
  const project = seedProject(db);
  const reminder = createReminder(db, project.id, {
    role: 'main_contractor',
    title: 'Chase',
    frequency: 'monthly',
    next_due: '2026-12-01',
    subject: 'Subject for {{project_name}}',
    body: 'Body',
  });

  const first = runReminderNow(db, reminder.id);
  assert.equal(first.already_existed, false);
  assert.equal(first.draft.subject, 'Subject for Riverside Hotel');

  const second = runReminderNow(db, reminder.id);
  assert.equal(second.already_existed, true, 'a second click reuses the existing draft');
  assert.equal(listDrafts(db, { status: 'draft' }).length, 1);

  const unchanged = db.prepare('SELECT next_due FROM reminders WHERE id = ?').get(reminder.id);
  assert.equal(unchanged.next_due, '2026-12-01', 'drafting now does not move the schedule');
  db.close();
});

test('"draft now" refuses when the role has no email address', () => {
  const db = freshDb();
  const project = seedProject(db);
  const reminder = createReminder(db, project.id, {
    role: 'specifier',
    title: 'Spec chase',
    frequency: 'monthly',
    next_due: '2026-12-01',
    subject: 'Subject',
    body: 'Body',
  });

  assert.throws(() => runReminderNow(db, reminder.id), /No email address/);
  db.close();
});
