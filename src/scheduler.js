import { ROLE_KEYS } from './config.js';
import { buildContext, render } from './templates.js';
import { addDays, addMonths, badRequest, nowISO, parseISODate, today } from './util.js';

/** Recurrence options offered in the UI, in the order they are shown. */
export const FREQUENCIES = [
  { key: 'once', label: 'One-off' },
  { key: 'weekly', label: 'Weekly' },
  { key: 'fortnightly', label: 'Every 2 weeks' },
  { key: 'monthly', label: 'Monthly' },
  { key: 'quarterly', label: 'Every 3 months' },
  { key: 'biannually', label: 'Every 6 months' },
  { key: 'annually', label: 'Yearly' },
  { key: 'custom_days', label: 'Every N days' },
];

export const FREQUENCY_KEYS = FREQUENCIES.map((f) => f.key);

/**
 * The next date a reminder is due after `fromISO`.
 *
 * `anchorDay` is the day-of-month the schedule was originally set to. Month-based
 * frequencies clamp to the end of short months but keep the anchor, so a schedule
 * set on the 31st fires 31 Jan, 28 Feb, 31 Mar rather than walking backwards to
 * the 28th of every subsequent month. Returns null for one-offs, which do not repeat.
 */
export function nextDueDate(fromISO, frequency, { intervalDays = null, anchorDay = null } = {}) {
  switch (frequency) {
    case 'once':
      return null;
    case 'weekly':
      return addDays(fromISO, 7);
    case 'fortnightly':
      return addDays(fromISO, 14);
    case 'monthly':
      return addMonths(fromISO, 1, anchorDay);
    case 'quarterly':
      return addMonths(fromISO, 3, anchorDay);
    case 'biannually':
      return addMonths(fromISO, 6, anchorDay);
    case 'annually':
      return addMonths(fromISO, 12, anchorDay);
    case 'custom_days': {
      const days = Number(intervalDays);
      if (!Number.isInteger(days) || days < 1) {
        throw badRequest('A custom schedule needs an interval of at least 1 day');
      }
      return addDays(fromISO, days);
    }
    default:
      throw badRequest(`Unknown frequency: ${frequency}`);
  }
}

/**
 * Advances a due date past `asOf`, so a server that was switched off for six weeks
 * catches up to the next genuinely-future slot instead of drafting six backdated
 * chasers. Bounded to keep a bad interval from looping forever.
 */
export function advancePast(dueISO, asOfISO, frequency, opts = {}) {
  if (frequency === 'once') return null;
  let next = nextDueDate(dueISO, frequency, opts);
  let guard = 0;
  while (next && next <= asOfISO && guard < 500) {
    next = nextDueDate(next, frequency, opts);
    guard += 1;
  }
  return next;
}

export function anchorDayFor(isoDate) {
  const parsed = parseISODate(isoDate);
  return parsed ? parsed.getUTCDate() : null;
}

/* ------------------------------------------------------------- draft making */

const SELECT_DUE = `
  SELECT r.* FROM reminders r
  WHERE r.active = 1 AND r.next_due <= ?
  ORDER BY r.next_due ASC, r.id ASC
`;

/**
 * Creates an email draft for one reminder. Returns the draft row, or a skip
 * reason when there is nothing sensible to draft (no email address on the role,
 * or a draft for this exact due date already exists).
 */
export function draftForReminder(db, reminder, { dueDate = null, now = new Date() } = {}) {
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(reminder.project_id);
  if (!project) return { skipped: 'project-missing' };

  const contacts = db.prepare('SELECT * FROM contacts WHERE project_id = ?').all(reminder.project_id);
  const contact = contacts.find((c) => c.role === reminder.role);

  if (!contact || !contact.email) {
    return { skipped: 'no-email', reminder, project };
  }

  const context = buildContext(project, contacts, reminder.role, now);
  const due = dueDate || reminder.next_due;

  const existing = db
    .prepare('SELECT * FROM email_drafts WHERE reminder_id = ? AND due_date = ?')
    .get(reminder.id, due);
  if (existing) return { skipped: 'already-drafted', draft: existing };

  const info = db
    .prepare(
      `INSERT INTO email_drafts
         (project_id, reminder_id, role, to_name, to_email, subject, body, status, due_date, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?)`,
    )
    .run(
      project.id,
      reminder.id,
      reminder.role,
      contact.contact_name || '',
      contact.email,
      render(reminder.subject, context),
      render(reminder.body, context),
      due,
      nowISO(),
    );

  const draft = db
    .prepare('SELECT * FROM email_drafts WHERE id = ?')
    .get(Number(info.lastInsertRowid));

  return { draft };
}

/**
 * Looks for reminders due on or before today, drafts an email for each, then
 * rolls the schedule forward. Safe to call repeatedly — the unique index on
 * (reminder_id, due_date) means a second run the same day is a no-op.
 */
export function runScheduler(db, { now = new Date() } = {}) {
  const asOf = today(now);
  const due = db.prepare(SELECT_DUE).all(asOf);

  const result = { checked: due.length, created: 0, skipped: 0, deactivated: 0, drafts: [] };

  for (const reminder of due) {
    const outcome = draftForReminder(db, reminder, { dueDate: reminder.next_due, now });

    if (outcome.draft && !outcome.skipped) {
      result.created += 1;
      result.drafts.push(outcome.draft);
    } else {
      result.skipped += 1;
    }

    // A missing email address must not wedge the schedule: roll forward either
    // way so the next cycle gets a fresh chance once the address is filled in.
    const opts = { intervalDays: reminder.interval_days, anchorDay: reminder.anchor_day };
    let next = null;
    try {
      next = advancePast(reminder.next_due, asOf, reminder.frequency, opts);
    } catch {
      next = null;
    }

    if (next) {
      db.prepare('UPDATE reminders SET next_due = ?, last_run = ?, updated_at = ? WHERE id = ?').run(
        next,
        asOf,
        nowISO(),
        reminder.id,
      );
    } else {
      db.prepare(
        'UPDATE reminders SET active = 0, last_run = ?, updated_at = ? WHERE id = ?',
      ).run(asOf, nowISO(), reminder.id);
      result.deactivated += 1;
    }
  }

  return result;
}

/** Upcoming reminders plus project order dates, for the calendar view. */
export function calendarEntries(db, fromISO, toISO, { roles = ROLE_KEYS } = {}) {
  const reminders = db
    .prepare(
      `SELECT r.id, r.project_id, r.role, r.title, r.next_due AS date, r.frequency, r.active,
              p.project_number, p.project_name, c.company, c.email, c.contact_name
         FROM reminders r
         JOIN projects p ON p.id = r.project_id
    LEFT JOIN contacts c ON c.project_id = r.project_id AND c.role = r.role
        WHERE r.active = 1 AND r.next_due BETWEEN ? AND ?
        ORDER BY r.next_due ASC`,
    )
    .all(fromISO, toISO)
    .filter((r) => roles.includes(r.role))
    .map((r) => ({ ...r, kind: 'reminder', has_email: Boolean(r.email) }));

  const orderDates = db
    .prepare(
      `SELECT id AS project_id, project_number, project_name, status,
              estimated_order_date AS date, estimated_value
         FROM projects
        WHERE estimated_order_date BETWEEN ? AND ?
        ORDER BY estimated_order_date ASC`,
    )
    .all(fromISO, toISO)
    .map((p) => ({ ...p, kind: 'order_date', title: 'Estimated order date' }));

  return [...reminders, ...orderDates].sort((a, b) => a.date.localeCompare(b.date));
}
