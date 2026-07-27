import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

export const ROOT = path.resolve(here, '..');
export const PUBLIC_DIR = path.join(ROOT, 'public');

/** Everything the app writes lives under here, so backups are a single folder copy. */
export const DATA_DIR = process.env.CRM_DATA_DIR
  ? path.resolve(process.env.CRM_DATA_DIR)
  : path.join(ROOT, 'data');

export const DB_PATH = path.join(DATA_DIR, 'crm.db');
export const DOCS_DIR = path.join(DATA_DIR, 'documents');

export const PORT = Number(process.env.PORT || 3000);
export const HOST = process.env.CRM_HOST || '127.0.0.1';

/** Optional shared password. Unset means no login screen (fine for a single desktop). */
export const PASSWORD = process.env.CRM_PASSWORD || '';

export const CURRENCY = process.env.CRM_CURRENCY || 'GBP';
export const LOCALE = process.env.CRM_LOCALE || 'en-GB';

/** Who appears as the author of comments and the sender named in drafted emails. */
export const DEFAULT_USER = process.env.CRM_USER || '';

export const MAX_UPLOAD_BYTES = Number(process.env.CRM_MAX_UPLOAD_MB || 25) * 1024 * 1024;

/** How often the reminder scheduler looks for due emails while the server is running. */
export const SCHEDULER_INTERVAL_MS = Number(process.env.CRM_SCHEDULER_MINUTES || 30) * 60 * 1000;

/**
 * Pipeline stages. Any string is accepted on a project so you are never blocked by
 * this list, but these are what the dropdowns offer and what the colours key off.
 */
export const PROJECT_STATUSES = [
  'Lead',
  'Specifying',
  'Tender',
  'Awarded',
  'On Hold',
  'Order Placed',
  'Complete',
  'Lost',
];

/** The three contact roles tracked against every project. */
export const ROLES = [
  { key: 'specifier', label: 'Specifier' },
  { key: 'main_contractor', label: 'Main Contractor' },
  { key: 'tiling_contractor', label: 'Tiling Contractor' },
];

export const ROLE_KEYS = ROLES.map((r) => r.key);

export function roleLabel(key) {
  return ROLES.find((r) => r.key === key)?.label || key;
}
