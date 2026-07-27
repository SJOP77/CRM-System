import { PROJECT_STATUSES, ROLES } from './config.js';
import { nowISO, parseDateInput, parseEmail, parseMoney, str } from './util.js';

/** Export column order — matches the on-screen grid, then the contact details. */
export const EXPORT_COLUMNS = [
  ['project_number', 'Project Number'],
  ['project_name', 'Project Name'],
  ['project_manager', 'Project Manager'],
  ['estimated_value', 'Estimated Value'],
  ['specifier', 'Specifier'],
  ['specifier_email', 'Specifier Email'],
  ['main_contractor', 'Main Contractor'],
  ['main_contractor_email', 'Main Contractor Email'],
  ['tiling_contractor', 'Tiling Contractor'],
  ['tiling_contractor_email', 'Tiling Contractor Email'],
  ['estimated_order_date', 'Estimated Order Date'],
  ['status', 'Project Status'],
];

function escapeCell(value) {
  const text = value === null || value === undefined ? '' : String(value);
  // A leading =, +, - or @ is treated as a formula by Excel, so prefix those with
  // an apostrophe. Anything with a delimiter or quote gets quoted.
  const guarded = /^[=+\-@]/.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(guarded) ? `"${guarded.replace(/"/g, '""')}"` : guarded;
}

/** Rows are plain objects keyed by the first element of EXPORT_COLUMNS. */
export function toCsv(rows, columns = EXPORT_COLUMNS) {
  const lines = [columns.map(([, header]) => escapeCell(header)).join(',')];
  for (const row of rows) {
    lines.push(columns.map(([key]) => escapeCell(row[key])).join(','));
  }
  // A UTF-8 BOM makes Excel open accented characters correctly on Windows.
  return `\ufeff${lines.join('\r\n')}\r\n`;
}

/** RFC 4180 parser: handles quoted fields, doubled quotes and embedded newlines. */
export function parseCsv(text) {
  const input = String(text).replace(/^\ufeff/, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < input.length; i++) {
    const char = input[i];

    if (inQuotes) {
      if (char === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
      continue;
    }

    if (char === '"') {
      inQuotes = true;
    } else if (char === ',') {
      row.push(field);
      field = '';
    } else if (char === '\r') {
      // Swallow CR; the LF that follows ends the row. A lone CR (old Mac
      // exports) would merge two lines, so treat it as a terminator too.
      if (input[i + 1] !== '\n') {
        row.push(field);
        rows.push(row);
        row = [];
        field = '';
      }
    } else if (char === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += char;
    }
  }

  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows.filter((r) => r.some((cell) => str(cell) !== ''));
}

/** "Project  Number", "project_number" and "PROJECT NUMBER" all match. */
function normaliseHeader(header) {
  return str(header).toLowerCase().replace(/[^a-z0-9]/g, '');
}

const HEADER_ALIASES = {
  projectnumber: 'project_number',
  projectno: 'project_number',
  number: 'project_number',
  ref: 'project_number',
  projectname: 'project_name',
  name: 'project_name',
  project: 'project_name',
  projectmanager: 'project_manager',
  manager: 'project_manager',
  pm: 'project_manager',
  estimatedvalue: 'estimated_value',
  value: 'estimated_value',
  estvalue: 'estimated_value',
  specifier: 'specifier',
  specifieremail: 'specifier_email',
  maincontractor: 'main_contractor',
  maincontractoremail: 'main_contractor_email',
  tilingcontractor: 'tiling_contractor',
  tilingcontractoremail: 'tiling_contractor_email',
  estimatedorderdate: 'estimated_order_date',
  orderdate: 'estimated_order_date',
  estorderdate: 'estimated_order_date',
  projectstatus: 'status',
  status: 'status',
  stage: 'status',
};

/**
 * Accepts the date formats a UK spreadsheet actually produces: ISO, dd/mm/yyyy
 * and dd-mm-yyyy. Ambiguous US-style input is read as dd/mm to match the locale.
 */
export function coerceDate(value) {
  const text = str(value, { max: 40 });
  if (!text) return null;

  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return parseDateInput(text, 'Estimated Order Date');

  const match = text.match(/^(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{2,4})$/);
  if (match) {
    const [, d, m, y] = match;
    const year = y.length === 2 ? `20${y}` : y;
    const iso = `${year}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
    return parseDateInput(iso, 'Estimated Order Date');
  }

  return null;
}

function coerceStatus(value) {
  const text = str(value, { max: 60 });
  if (!text) return 'Lead';
  const match = PROJECT_STATUSES.find((s) => s.toLowerCase() === text.toLowerCase());
  return match || text;
}

/**
 * Maps CSV rows onto project + contact records. Returns per-row errors rather
 * than throwing, so one malformed line does not abandon a 200-row import.
 */
export function mapCsvRows(rows) {
  if (rows.length === 0) return { records: [], errors: ['The file is empty'], headers: [] };

  const headers = rows[0].map((h) => HEADER_ALIASES[normaliseHeader(h)] || null);
  if (!headers.includes('project_number') && !headers.includes('project_name')) {
    return {
      records: [],
      headers,
      errors: [
        'Could not find a "Project Number" or "Project Name" column. Check the header row.',
      ],
    };
  }

  const records = [];
  const errors = [];

  for (let i = 1; i < rows.length; i++) {
    const raw = {};
    headers.forEach((key, col) => {
      if (key) raw[key] = rows[i][col];
    });

    const lineNo = i + 1;
    try {
      const projectNumber = str(raw.project_number, { max: 60 });
      const projectName = str(raw.project_name, { max: 300 });
      if (!projectNumber && !projectName) continue;

      records.push({
        project: {
          project_number: projectNumber || `IMPORT-${lineNo}`,
          project_name: projectName || projectNumber,
          project_manager: str(raw.project_manager, { max: 120 }),
          estimated_value: parseMoney(raw.estimated_value),
          estimated_order_date: coerceDate(raw.estimated_order_date),
          status: coerceStatus(raw.status),
        },
        contacts: ROLES.map(({ key }) => ({
          role: key,
          company: str(raw[key], { max: 200 }),
          contact_name: '',
          email: parseEmail(raw[`${key}_email`], `${key} email on line ${lineNo}`),
          phone: '',
        })).filter((c) => c.company || c.email),
      });
    } catch (err) {
      errors.push(`Line ${lineNo}: ${err.message}`);
    }
  }

  return { records, errors, headers };
}

/**
 * Inserts new projects and updates existing ones, matching on project number.
 * Blank cells never overwrite data that is already there, so a partial
 * spreadsheet can be re-imported safely.
 */
export function importRecords(db, records) {
  const summary = { created: 0, updated: 0, contacts: 0 };
  const stamp = nowISO();

  for (const { project, contacts } of records) {
    const existing = db
      .prepare('SELECT * FROM projects WHERE project_number = ?')
      .get(project.project_number);

    let projectId;
    if (existing) {
      projectId = existing.id;
      db.prepare(
        `UPDATE projects SET
           project_name = ?, project_manager = ?, estimated_value = ?,
           estimated_order_date = ?, status = ?, updated_at = ?
         WHERE id = ?`,
      ).run(
        project.project_name || existing.project_name,
        project.project_manager || existing.project_manager,
        project.estimated_value ?? existing.estimated_value,
        project.estimated_order_date ?? existing.estimated_order_date,
        project.status || existing.status,
        stamp,
        projectId,
      );
      summary.updated += 1;
    } else {
      const info = db
        .prepare(
          `INSERT INTO projects
             (project_number, project_name, project_manager, estimated_value,
              estimated_order_date, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          project.project_number,
          project.project_name,
          project.project_manager,
          project.estimated_value,
          project.estimated_order_date,
          project.status,
          stamp,
          stamp,
        );
      projectId = Number(info.lastInsertRowid);
      summary.created += 1;
    }

    for (const contact of contacts) {
      const current = db
        .prepare('SELECT * FROM contacts WHERE project_id = ? AND role = ?')
        .get(projectId, contact.role);

      if (current) {
        db.prepare(
          'UPDATE contacts SET company = ?, email = ?, updated_at = ? WHERE id = ?',
        ).run(contact.company || current.company, contact.email || current.email, stamp, current.id);
      } else {
        db.prepare(
          `INSERT INTO contacts (project_id, role, company, contact_name, email, phone, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(projectId, contact.role, contact.company, '', contact.email, '', stamp);
      }
      summary.contacts += 1;
    }
  }

  return summary;
}
