import fs from 'node:fs';
import path from 'node:path';

import {
  CURRENCY,
  DOCS_DIR,
  DEFAULT_USER,
  LOCALE,
  MAX_UPLOAD_BYTES,
  PROJECT_STATUSES,
  ROLES,
  ROLE_KEYS,
} from './config.js';
import { EXPORT_COLUMNS, importRecords, mapCsvRows, parseCsv, toCsv } from './csv.js';
import { transaction } from './db.js';
import { buildEml, emlFilename } from './mail.js';
import {
  FREQUENCIES,
  FREQUENCY_KEYS,
  advancePast,
  anchorDayFor,
  calendarEntries,
  draftForReminder,
  runScheduler,
} from './scheduler.js';
import { PLACEHOLDERS, TEMPLATE_PRESETS } from './templates.js';
import {
  HttpError,
  addDays,
  badRequest,
  boolish,
  decodeHeaderValue,
  notFound,
  nowISO,
  oneOf,
  parseDateInput,
  parseEmail,
  parseId,
  parseMoney,
  randomId,
  readBody,
  readJson,
  requireStr,
  safeFilename,
  sendJson,
  sendText,
  str,
  today,
} from './util.js';

const DRAFT_STATUSES = ['draft', 'sent', 'dismissed'];

/* ------------------------------------------------------------------ reading */

const SORTABLE = {
  project_number: 'p.project_number',
  project_name: 'p.project_name',
  project_manager: 'p.project_manager',
  estimated_value: 'p.estimated_value',
  estimated_order_date: 'p.estimated_order_date',
  status: 'p.status',
  updated_at: 'p.updated_at',
};

/**
 * The grid rows. Contacts and counts are merged in JS rather than with three
 * LEFT JOINs plus correlated subqueries — at the scale this tool is for
 * (hundreds of projects, not millions) it is the same speed and far easier to read.
 */
export function listProjects(db, query = {}) {
  const where = [];
  const params = [];

  const search = str(query.search, { max: 120 });
  if (search) {
    // Matches the project fields and any contact company or name on the project.
    where.push(`(
      p.project_number LIKE ? OR p.project_name LIKE ? OR p.project_manager LIKE ?
      OR EXISTS (SELECT 1 FROM contacts c WHERE c.project_id = p.id
                 AND (c.company LIKE ? OR c.contact_name LIKE ? OR c.email LIKE ?))
    )`);
    const like = `%${search}%`;
    params.push(like, like, like, like, like, like);
  }

  const status = str(query.status, { max: 60 });
  if (status && status !== 'all') {
    where.push('p.status = ?');
    params.push(status);
  }

  const manager = str(query.manager, { max: 120 });
  if (manager && manager !== 'all') {
    where.push('p.project_manager = ?');
    params.push(manager);
  }

  const sortKey = SORTABLE[str(query.sort)] || SORTABLE.project_number;
  const dir = str(query.dir).toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';

  // NULL values sort last either way, so an empty order date never leads the list.
  const projects = db
    .prepare(
      `SELECT p.* FROM projects p ${clause}
       ORDER BY (${sortKey} IS NULL) ASC, ${sortKey} ${dir}, p.id ASC`,
    )
    .all(...params);

  if (projects.length === 0) return [];

  const ids = projects.map((p) => p.id);
  const placeholders = ids.map(() => '?').join(',');

  const contacts = db
    .prepare(`SELECT * FROM contacts WHERE project_id IN (${placeholders})`)
    .all(...ids);
  const commentCounts = tally(
    db.prepare(
      `SELECT project_id, COUNT(*) AS n FROM comments WHERE project_id IN (${placeholders}) GROUP BY project_id`,
    ).all(...ids),
  );
  const documentCounts = tally(
    db.prepare(
      `SELECT project_id, COUNT(*) AS n FROM documents WHERE project_id IN (${placeholders}) GROUP BY project_id`,
    ).all(...ids),
  );
  const draftCounts = tally(
    db.prepare(
      `SELECT project_id, COUNT(*) AS n FROM email_drafts
        WHERE project_id IN (${placeholders}) AND status = 'draft' GROUP BY project_id`,
    ).all(...ids),
  );
  const nextReminders = new Map(
    db.prepare(
      `SELECT project_id, MIN(next_due) AS next_due FROM reminders
        WHERE project_id IN (${placeholders}) AND active = 1 GROUP BY project_id`,
    )
      .all(...ids)
      .map((r) => [r.project_id, r.next_due]),
  );
  const reminderCounts = tally(
    db.prepare(
      `SELECT project_id, COUNT(*) AS n FROM reminders
        WHERE project_id IN (${placeholders}) AND active = 1 GROUP BY project_id`,
    ).all(...ids),
  );

  const byProject = new Map(ids.map((id) => [id, {}]));
  for (const contact of contacts) byProject.get(contact.project_id)[contact.role] = contact;

  return projects.map((project) => ({
    ...project,
    contacts: byProject.get(project.id) || {},
    comment_count: commentCounts.get(project.id) || 0,
    document_count: documentCounts.get(project.id) || 0,
    open_draft_count: draftCounts.get(project.id) || 0,
    reminder_count: reminderCounts.get(project.id) || 0,
    next_reminder_due: nextReminders.get(project.id) || null,
  }));
}

function tally(rows) {
  return new Map(rows.map((r) => [r.project_id, r.n]));
}

export function getProjectOr404(db, id) {
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
  if (!project) throw notFound(`No project with id ${id}`);
  return project;
}

/** A project with everything hanging off it, for the detail panel. */
export function getProjectDetail(db, id) {
  const project = getProjectOr404(db, id);
  const contactRows = db
    .prepare('SELECT * FROM contacts WHERE project_id = ?')
    .all(id);

  const contacts = {};
  for (const { key } of ROLES) {
    contacts[key] =
      contactRows.find((c) => c.role === key) || {
        role: key,
        company: '',
        contact_name: '',
        email: '',
        phone: '',
      };
  }

  return {
    ...project,
    contacts,
    comments: db
      .prepare('SELECT * FROM comments WHERE project_id = ? ORDER BY created_at DESC, id DESC')
      .all(id),
    documents: db
      .prepare(
        `SELECT id, project_id, filename, mime, size, uploaded_by, created_at
           FROM documents WHERE project_id = ? ORDER BY created_at DESC, id DESC`,
      )
      .all(id),
    reminders: db
      .prepare('SELECT * FROM reminders WHERE project_id = ? ORDER BY active DESC, next_due ASC')
      .all(id),
    drafts: db
      .prepare(
        `SELECT * FROM email_drafts WHERE project_id = ?
          ORDER BY (status = 'draft') DESC, created_at DESC LIMIT 50`,
      )
      .all(id),
  };
}

/* ------------------------------------------------------------------ writing */

function projectFields(body, { partial = false, existing = null } = {}) {
  const out = {};
  const has = (key) => Object.prototype.hasOwnProperty.call(body, key);

  if (!partial || has('project_number')) {
    out.project_number = requireStr(body.project_number, 'Project Number', { max: 60 });
  }
  if (!partial || has('project_name')) {
    out.project_name = requireStr(body.project_name, 'Project Name', { max: 300 });
  }
  if (!partial || has('project_manager')) {
    out.project_manager = str(body.project_manager, { max: 120 });
  }
  if (!partial || has('estimated_value')) {
    out.estimated_value = parseMoney(body.estimated_value);
  }
  if (!partial || has('estimated_order_date')) {
    out.estimated_order_date = parseDateInput(body.estimated_order_date, 'Estimated Order Date');
  }
  if (!partial || has('status')) {
    out.status = str(body.status, { max: 60 }) || existing?.status || 'Lead';
  }
  return out;
}

/** Turns SQLite's UNIQUE violation into a message that names the real problem. */
function guardDuplicateNumber(err, projectNumber) {
  if (String(err.message || '').includes('UNIQUE') && String(err.message).includes('project_number')) {
    return badRequest(`Project number "${projectNumber}" is already in use`);
  }
  return err;
}

export function createProject(db, body) {
  const fields = projectFields(body);
  const stamp = nowISO();

  return transaction(db, () => {
    let projectId;
    try {
      const info = db
        .prepare(
          `INSERT INTO projects
             (project_number, project_name, project_manager, estimated_value,
              estimated_order_date, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          fields.project_number,
          fields.project_name,
          fields.project_manager,
          fields.estimated_value,
          fields.estimated_order_date,
          fields.status,
          stamp,
          stamp,
        );
      projectId = Number(info.lastInsertRowid);
    } catch (err) {
      throw guardDuplicateNumber(err, fields.project_number);
    }

    // Contacts arrive as { specifier: {...}, main_contractor: {...} }.
    const contacts = body.contacts && typeof body.contacts === 'object' ? body.contacts : {};
    for (const { key, label } of ROLES) {
      if (contacts[key]) upsertContact(db, projectId, key, contacts[key], label);
    }

    return getProjectDetail(db, projectId);
  });
}

export function updateProject(db, id, body) {
  const existing = getProjectOr404(db, id);
  const fields = projectFields(body, { partial: true, existing });

  const keys = Object.keys(fields);
  if (keys.length > 0) {
    const assignments = keys.map((k) => `${k} = ?`).join(', ');
    try {
      db.prepare(`UPDATE projects SET ${assignments}, updated_at = ? WHERE id = ?`).run(
        ...keys.map((k) => fields[k]),
        nowISO(),
        id,
      );
    } catch (err) {
      throw guardDuplicateNumber(err, fields.project_number);
    }
  }

  return getProjectDetail(db, id);
}

export function upsertContact(db, projectId, role, body, label = role) {
  const company = str(body.company, { max: 200 });
  const contactName = str(body.contact_name, { max: 160 });
  const email = parseEmail(body.email, `${label} email`);
  const phone = str(body.phone, { max: 60 });
  const stamp = nowISO();

  const existing = db
    .prepare('SELECT id FROM contacts WHERE project_id = ? AND role = ?')
    .get(projectId, role);

  if (existing) {
    db.prepare(
      `UPDATE contacts SET company = ?, contact_name = ?, email = ?, phone = ?, updated_at = ?
        WHERE id = ?`,
    ).run(company, contactName, email, phone, stamp, existing.id);
  } else {
    db.prepare(
      `INSERT INTO contacts (project_id, role, company, contact_name, email, phone, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(projectId, role, company, contactName, email, phone, stamp);
  }

  return db.prepare('SELECT * FROM contacts WHERE project_id = ? AND role = ?').get(projectId, role);
}

export function deleteProject(db, id) {
  getProjectOr404(db, id);

  const docs = db.prepare('SELECT stored_name FROM documents WHERE project_id = ?').all(id);
  transaction(db, () => {
    db.prepare('DELETE FROM projects WHERE id = ?').run(id);
  });

  // Files are removed after the row is gone: an orphaned file wastes disk, but a
  // row pointing at a deleted file is a broken download.
  for (const doc of docs) removeDocumentFile(id, doc.stored_name);
  fs.rmSync(path.join(DOCS_DIR, String(id)), { recursive: true, force: true });
}

/* ---------------------------------------------------------------- documents */

function documentPath(projectId, storedName) {
  const dir = path.join(DOCS_DIR, String(projectId));
  const full = path.join(dir, storedName);
  // Defence in depth: stored names are generated, but never let a resolved path
  // escape the documents directory.
  if (!full.startsWith(path.join(DOCS_DIR, String(projectId)) + path.sep)) {
    throw new HttpError(400, 'Invalid document path');
  }
  return full;
}

function removeDocumentFile(projectId, storedName) {
  try {
    fs.rmSync(documentPath(projectId, storedName), { force: true });
  } catch {
    // Already gone, or unreadable — nothing useful to do at this point.
  }
}

export async function uploadDocument(db, projectId, req) {
  getProjectOr404(db, projectId);

  const rawName = safeFilename(decodeHeaderValue(req.headers['x-filename']), 'upload');
  if (!rawName) throw badRequest('A filename is required (x-filename header)');

  const buffer = await readBody(req, MAX_UPLOAD_BYTES);
  if (buffer.length === 0) throw badRequest('The uploaded file is empty');

  const dir = path.join(DOCS_DIR, String(projectId));
  fs.mkdirSync(dir, { recursive: true });

  const storedName = `${randomId(8)}-${rawName}`;
  fs.writeFileSync(documentPath(projectId, storedName), buffer);

  const info = db
    .prepare(
      `INSERT INTO documents (project_id, filename, stored_name, mime, size, uploaded_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      projectId,
      rawName,
      storedName,
      str(req.headers['content-type'], { max: 120 }) || 'application/octet-stream',
      buffer.length,
      str(decodeHeaderValue(req.headers['x-uploaded-by']), { max: 120 }) || DEFAULT_USER,
      nowISO(),
    );

  return db
    .prepare(
      'SELECT id, project_id, filename, mime, size, uploaded_by, created_at FROM documents WHERE id = ?',
    )
    .get(Number(info.lastInsertRowid));
}

export function sendDocument(db, id, res) {
  const doc = db.prepare('SELECT * FROM documents WHERE id = ?').get(id);
  if (!doc) throw notFound(`No document with id ${id}`);

  const full = documentPath(doc.project_id, doc.stored_name);
  if (!fs.existsSync(full)) throw notFound('The file is missing from disk');

  // RFC 5987 filename* carries non-ASCII names; the plain filename is the fallback.
  const asciiName = doc.filename.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '');
  res.writeHead(200, {
    'content-type': doc.mime || 'application/octet-stream',
    'content-length': doc.size,
    'content-disposition': `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(doc.filename)}`,
    // Untrusted uploads are served from the same origin, so stop the browser
    // sniffing them into something executable.
    'x-content-type-options': 'nosniff',
    'cache-control': 'private, max-age=0',
  });
  fs.createReadStream(full).pipe(res);
}

export function deleteDocument(db, id) {
  const doc = db.prepare('SELECT * FROM documents WHERE id = ?').get(id);
  if (!doc) throw notFound(`No document with id ${id}`);
  db.prepare('DELETE FROM documents WHERE id = ?').run(id);
  removeDocumentFile(doc.project_id, doc.stored_name);
}

/* ----------------------------------------------------------------- comments */

export function addComment(db, projectId, body) {
  getProjectOr404(db, projectId);
  const text = requireStr(body.body, 'Comment', { max: 20000 });
  const author = str(body.author, { max: 120 }) || DEFAULT_USER;

  const info = db
    .prepare('INSERT INTO comments (project_id, author, body, created_at) VALUES (?, ?, ?, ?)')
    .run(projectId, author, text, nowISO());

  db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(nowISO(), projectId);
  return db.prepare('SELECT * FROM comments WHERE id = ?').get(Number(info.lastInsertRowid));
}

export function deleteComment(db, id) {
  const row = db.prepare('SELECT id FROM comments WHERE id = ?').get(id);
  if (!row) throw notFound(`No comment with id ${id}`);
  db.prepare('DELETE FROM comments WHERE id = ?').run(id);
}

/* ---------------------------------------------------------------- reminders */

function reminderFields(body, { partial = false } = {}) {
  const out = {};
  const has = (key) => Object.prototype.hasOwnProperty.call(body, key);

  if (!partial || has('role')) out.role = oneOf(body.role, ROLE_KEYS, 'Role');
  if (!partial || has('title')) out.title = requireStr(body.title, 'Reminder name', { max: 200 });
  if (!partial || has('subject')) out.subject = requireStr(body.subject, 'Subject', { max: 500 });
  if (!partial || has('body')) out.body = requireStr(body.body, 'Message', { max: 20000 });
  if (!partial || has('frequency')) {
    out.frequency = oneOf(body.frequency, FREQUENCY_KEYS, 'Frequency');
  }
  if (!partial || has('active')) out.active = boolish(body.active, true) ? 1 : 0;

  if (!partial || has('interval_days')) {
    const raw = body.interval_days;
    const days = raw === '' || raw === null || raw === undefined ? null : Number(raw);
    if (days !== null && (!Number.isInteger(days) || days < 1 || days > 3650)) {
      throw badRequest('Interval must be a whole number of days between 1 and 3650');
    }
    out.interval_days = days;
  }

  if (!partial || has('next_due')) {
    out.next_due = parseDateInput(body.next_due, 'Next due date');
  }

  if (out.frequency === 'custom_days' && !out.interval_days && !partial) {
    throw badRequest('Choose how many days between each reminder');
  }

  return out;
}

export function createReminder(db, projectId, body) {
  getProjectOr404(db, projectId);
  const fields = reminderFields(body);

  // Default to starting tomorrow rather than today, so creating a reminder does
  // not immediately draft an email the user has not had a chance to review.
  const nextDue = fields.next_due || addDays(today(), 1);
  const stamp = nowISO();

  const info = db
    .prepare(
      `INSERT INTO reminders
         (project_id, role, title, frequency, interval_days, anchor_day,
          subject, body, next_due, active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      projectId,
      fields.role,
      fields.title,
      fields.frequency,
      fields.interval_days ?? null,
      anchorDayFor(nextDue),
      fields.subject,
      fields.body,
      nextDue,
      fields.active ?? 1,
      stamp,
      stamp,
    );

  return db.prepare('SELECT * FROM reminders WHERE id = ?').get(Number(info.lastInsertRowid));
}

export function updateReminder(db, id, body) {
  const existing = db.prepare('SELECT * FROM reminders WHERE id = ?').get(id);
  if (!existing) throw notFound(`No reminder with id ${id}`);

  const fields = reminderFields(body, { partial: true });

  // Moving the due date re-anchors the month-based schedules to the new day.
  if (fields.next_due) fields.anchor_day = anchorDayFor(fields.next_due);

  const frequency = fields.frequency || existing.frequency;
  const intervalDays = fields.interval_days ?? existing.interval_days;
  if (frequency === 'custom_days' && !intervalDays) {
    throw badRequest('Choose how many days between each reminder');
  }

  const keys = Object.keys(fields);
  if (keys.length > 0) {
    const assignments = keys.map((k) => `${k} = ?`).join(', ');
    db.prepare(`UPDATE reminders SET ${assignments}, updated_at = ? WHERE id = ?`).run(
      ...keys.map((k) => fields[k]),
      nowISO(),
      id,
    );
  }

  return db.prepare('SELECT * FROM reminders WHERE id = ?').get(id);
}

export function deleteReminder(db, id) {
  const row = db.prepare('SELECT id FROM reminders WHERE id = ?').get(id);
  if (!row) throw notFound(`No reminder with id ${id}`);
  db.prepare('DELETE FROM reminders WHERE id = ?').run(id);
}

/**
 * "Draft now" from the UI. Uses today's date rather than the scheduled one so it
 * cannot collide with the scheduled run's draft, and leaves the schedule alone.
 */
export function runReminderNow(db, id) {
  const reminder = db.prepare('SELECT * FROM reminders WHERE id = ?').get(id);
  if (!reminder) throw notFound(`No reminder with id ${id}`);

  const outcome = draftForReminder(db, reminder, { dueDate: today() });

  if (outcome.skipped === 'no-email') {
    throw badRequest(
      `No email address saved for the ${reminder.role.replace(/_/g, ' ')} on this project`,
    );
  }
  if (outcome.skipped === 'project-missing') throw notFound('The project no longer exists');

  return { draft: outcome.draft, already_existed: outcome.skipped === 'already-drafted' };
}

/* ------------------------------------------------------------------- drafts */

export function listDrafts(db, query = {}) {
  const status = str(query.status) || 'draft';
  const where = status === 'all' ? '' : 'WHERE d.status = ?';
  const params = status === 'all' ? [] : [status];

  return db
    .prepare(
      `SELECT d.*, p.project_number, p.project_name, p.status AS project_status
         FROM email_drafts d
         JOIN projects p ON p.id = d.project_id
         ${where}
        ORDER BY (d.status = 'draft') DESC, d.due_date ASC, d.id ASC
        LIMIT 500`,
    )
    .all(...params);
}

export function getDraftOr404(db, id) {
  const draft = db.prepare('SELECT * FROM email_drafts WHERE id = ?').get(id);
  if (!draft) throw notFound(`No draft with id ${id}`);
  return draft;
}

export function updateDraft(db, id, body) {
  const existing = getDraftOr404(db, id);
  const fields = {};
  const has = (key) => Object.prototype.hasOwnProperty.call(body, key);

  if (has('subject')) fields.subject = requireStr(body.subject, 'Subject', { max: 500 });
  if (has('body')) fields.body = requireStr(body.body, 'Message', { max: 40000 });
  if (has('to_email')) fields.to_email = parseEmail(body.to_email, 'Recipient');
  if (has('status')) {
    fields.status = oneOf(body.status, DRAFT_STATUSES, 'Status');
    // Marking as sent records when, which is what the project history shows.
    fields.sent_at = fields.status === 'sent' ? nowISO() : null;
  }

  const keys = Object.keys(fields);
  if (keys.length === 0) return existing;

  const assignments = keys.map((k) => `${k} = ?`).join(', ');
  db.prepare(`UPDATE email_drafts SET ${assignments} WHERE id = ?`).run(
    ...keys.map((k) => fields[k]),
    id,
  );

  return getDraftOr404(db, id);
}

export function deleteDraft(db, id) {
  getDraftOr404(db, id);
  db.prepare('DELETE FROM email_drafts WHERE id = ?').run(id);
}

export function sendDraftEml(db, id, res) {
  const draft = getDraftOr404(db, id);
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(draft.project_id);
  const eml = buildEml(draft);
  const filename = emlFilename(draft, project);

  res.writeHead(200, {
    'content-type': 'message/rfc822',
    'content-length': Buffer.byteLength(eml),
    'content-disposition': `attachment; filename="${filename.replace(/"/g, '')}"`,
    'cache-control': 'no-store',
  });
  res.end(eml);
}

/* ------------------------------------------------------------------ exports */

export function exportProjectsCsv(db, query = {}) {
  const rows = listProjects(db, query).map((p) => ({
    project_number: p.project_number,
    project_name: p.project_name,
    project_manager: p.project_manager,
    estimated_value: p.estimated_value ?? '',
    specifier: p.contacts.specifier?.company || '',
    specifier_email: p.contacts.specifier?.email || '',
    main_contractor: p.contacts.main_contractor?.company || '',
    main_contractor_email: p.contacts.main_contractor?.email || '',
    tiling_contractor: p.contacts.tiling_contractor?.company || '',
    tiling_contractor_email: p.contacts.tiling_contractor?.email || '',
    estimated_order_date: p.estimated_order_date || '',
    status: p.status,
  }));
  return toCsv(rows, EXPORT_COLUMNS);
}

export async function importProjectsCsv(db, req) {
  const raw = await readBody(req, MAX_UPLOAD_BYTES);
  if (raw.length === 0) throw badRequest('No file received');

  const { records, errors } = mapCsvRows(parseCsv(raw.toString('utf8')));
  if (records.length === 0) {
    throw badRequest(errors[0] || 'No usable rows found in the file');
  }

  const summary = transaction(db, () => importRecords(db, records));
  return { ...summary, errors, rows: records.length };
}

/* -------------------------------------------------------------- statistics */

export function summarise(db) {
  const totals = db
    .prepare(
      `SELECT COUNT(*) AS projects, COALESCE(SUM(estimated_value), 0) AS value
         FROM projects`,
    )
    .get();

  const openStatuses = ['Complete', 'Lost'];
  const pipeline = db
    .prepare(
      `SELECT COUNT(*) AS projects, COALESCE(SUM(estimated_value), 0) AS value
         FROM projects WHERE status NOT IN (?, ?)`,
    )
    .get(...openStatuses);

  const byStatus = db
    .prepare(
      `SELECT status, COUNT(*) AS projects, COALESCE(SUM(estimated_value), 0) AS value
         FROM projects GROUP BY status ORDER BY value DESC`,
    )
    .all();

  const managers = db
    .prepare(
      `SELECT DISTINCT project_manager FROM projects
        WHERE project_manager <> '' ORDER BY project_manager`,
    )
    .all()
    .map((r) => r.project_manager);

  const openDrafts = db
    .prepare("SELECT COUNT(*) AS n FROM email_drafts WHERE status = 'draft'")
    .get().n;

  // Reminders already due are drafted and rolled forward by the scheduler within
  // half an hour, so "overdue" would read zero almost always. What is useful is
  // what is about to land.
  const dueSoon = db
    .prepare('SELECT COUNT(*) AS n FROM reminders WHERE active = 1 AND next_due <= ?')
    .get(addDays(today(), 7)).n;

  // Active reminders whose own role has no email address: these silently do
  // nothing until someone fills the address in, so they are worth surfacing.
  const remindersWithoutEmail = db
    .prepare(
      `SELECT COUNT(*) AS n FROM reminders r
        WHERE r.active = 1
          AND NOT EXISTS (
            SELECT 1 FROM contacts c
             WHERE c.project_id = r.project_id AND c.role = r.role AND c.email <> ''
          )`,
    )
    .get().n;

  return {
    total_projects: totals.projects,
    total_value: totals.value,
    pipeline_projects: pipeline.projects,
    pipeline_value: pipeline.value,
    by_status: byStatus,
    managers,
    open_drafts: openDrafts,
    reminders_due_soon: dueSoon,
    reminders_without_email: remindersWithoutEmail,
  };
}

/* -------------------------------------------------------------------- routes */

/** [method, path pattern, handler]. `:name` segments become `params.name`. */
const ROUTES = [
  ['GET', '/api/config', (ctx) => sendJson(ctx.res, 200, {
    statuses: PROJECT_STATUSES,
    roles: ROLES,
    frequencies: FREQUENCIES,
    placeholders: PLACEHOLDERS,
    presets: TEMPLATE_PRESETS,
    currency: CURRENCY,
    locale: LOCALE,
    default_user: DEFAULT_USER,
    max_upload_bytes: MAX_UPLOAD_BYTES,
    today: today(),
  })],

  ['GET', '/api/summary', (ctx) => sendJson(ctx.res, 200, summarise(ctx.db))],

  ['GET', '/api/projects', (ctx) => sendJson(ctx.res, 200, listProjects(ctx.db, ctx.query))],
  ['POST', '/api/projects', async (ctx) =>
    sendJson(ctx.res, 201, createProject(ctx.db, await readJson(ctx.req)))],

  ['GET', '/api/projects/:id', (ctx) =>
    sendJson(ctx.res, 200, getProjectDetail(ctx.db, parseId(ctx.params.id)))],
  ['PATCH', '/api/projects/:id', async (ctx) =>
    sendJson(ctx.res, 200, updateProject(ctx.db, parseId(ctx.params.id), await readJson(ctx.req)))],
  ['DELETE', '/api/projects/:id', (ctx) => {
    deleteProject(ctx.db, parseId(ctx.params.id));
    sendJson(ctx.res, 200, { deleted: true });
  }],

  ['PUT', '/api/projects/:id/contacts/:role', async (ctx) => {
    const projectId = parseId(ctx.params.id);
    getProjectOr404(ctx.db, projectId);
    const role = oneOf(ctx.params.role, ROLE_KEYS, 'Role');
    const contact = upsertContact(ctx.db, projectId, role, await readJson(ctx.req), role);
    sendJson(ctx.res, 200, contact);
  }],

  ['POST', '/api/projects/:id/comments', async (ctx) =>
    sendJson(ctx.res, 201, addComment(ctx.db, parseId(ctx.params.id), await readJson(ctx.req)))],
  ['DELETE', '/api/comments/:id', (ctx) => {
    deleteComment(ctx.db, parseId(ctx.params.id));
    sendJson(ctx.res, 200, { deleted: true });
  }],

  ['POST', '/api/projects/:id/documents', async (ctx) =>
    sendJson(ctx.res, 201, await uploadDocument(ctx.db, parseId(ctx.params.id), ctx.req))],
  ['GET', '/api/documents/:id/download', (ctx) =>
    sendDocument(ctx.db, parseId(ctx.params.id), ctx.res)],
  ['DELETE', '/api/documents/:id', (ctx) => {
    deleteDocument(ctx.db, parseId(ctx.params.id));
    sendJson(ctx.res, 200, { deleted: true });
  }],

  ['POST', '/api/projects/:id/reminders', async (ctx) =>
    sendJson(ctx.res, 201, createReminder(ctx.db, parseId(ctx.params.id), await readJson(ctx.req)))],
  ['PATCH', '/api/reminders/:id', async (ctx) =>
    sendJson(ctx.res, 200, updateReminder(ctx.db, parseId(ctx.params.id), await readJson(ctx.req)))],
  ['DELETE', '/api/reminders/:id', (ctx) => {
    deleteReminder(ctx.db, parseId(ctx.params.id));
    sendJson(ctx.res, 200, { deleted: true });
  }],
  ['POST', '/api/reminders/:id/run', (ctx) =>
    sendJson(ctx.res, 200, runReminderNow(ctx.db, parseId(ctx.params.id)))],

  ['GET', '/api/calendar', (ctx) => {
    const from = parseDateInput(ctx.query.from, 'From date') || today();
    const to = parseDateInput(ctx.query.to, 'To date') || addDays(from, 90);
    if (to < from) throw badRequest('The "to" date is before the "from" date');
    sendJson(ctx.res, 200, calendarEntries(ctx.db, from, to));
  }],

  ['GET', '/api/drafts', (ctx) => sendJson(ctx.res, 200, listDrafts(ctx.db, ctx.query))],
  ['GET', '/api/drafts/:id', (ctx) =>
    sendJson(ctx.res, 200, getDraftOr404(ctx.db, parseId(ctx.params.id)))],
  ['PATCH', '/api/drafts/:id', async (ctx) =>
    sendJson(ctx.res, 200, updateDraft(ctx.db, parseId(ctx.params.id), await readJson(ctx.req)))],
  ['DELETE', '/api/drafts/:id', (ctx) => {
    deleteDraft(ctx.db, parseId(ctx.params.id));
    sendJson(ctx.res, 200, { deleted: true });
  }],
  ['GET', '/api/drafts/:id/eml', (ctx) => sendDraftEml(ctx.db, parseId(ctx.params.id), ctx.res)],

  ['POST', '/api/scheduler/run', (ctx) => {
    const result = runScheduler(ctx.db);
    sendJson(ctx.res, 200, { ...result, drafts: result.drafts.length });
  }],

  ['GET', '/api/export/projects.csv', (ctx) => {
    const csv = exportProjectsCsv(ctx.db, ctx.query);
    ctx.res.writeHead(200, {
      'content-type': 'text/csv; charset=utf-8',
      'content-length': Buffer.byteLength(csv),
      'content-disposition': `attachment; filename="projects-${today()}.csv"`,
      'cache-control': 'no-store',
    });
    ctx.res.end(csv);
  }],
  ['POST', '/api/import/projects', async (ctx) =>
    sendJson(ctx.res, 200, await importProjectsCsv(ctx.db, ctx.req))],
];

const COMPILED = ROUTES.map(([method, pattern, handler]) => {
  const names = [];
  const source = pattern
    .split('/')
    .map((segment) => {
      if (!segment.startsWith(':')) return escapeRegex(segment);
      names.push(segment.slice(1));
      return '([^/]+)';
    })
    .join('/');
  return { method, regex: new RegExp(`^${source}$`), names, handler };
});

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Dispatches an API request. Returns false when no route matches, so the caller
 * can fall through to static files.
 */
export async function handleApi(ctx) {
  for (const route of COMPILED) {
    const match = route.regex.exec(ctx.pathname);
    if (!match) continue;
    if (route.method !== ctx.method) continue;

    ctx.params = Object.fromEntries(route.names.map((name, i) => [name, decodeURIComponent(match[i + 1])]));
    await route.handler(ctx);
    return true;
  }

  // A path under /api that matched nothing should 404 as JSON, not as HTML.
  if (ctx.pathname.startsWith('/api/')) {
    sendJson(ctx.res, 404, { error: `No API route for ${ctx.method} ${ctx.pathname}` });
    return true;
  }

  return false;
}

export { sendText };
