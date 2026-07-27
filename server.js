import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

import { handleApi } from './src/api.js';
import {
  HOST,
  PASSWORD,
  PORT,
  PUBLIC_DIR,
  SCHEDULER_INTERVAL_MS,
  DATA_DIR,
} from './src/config.js';
import { closeDb, getDb } from './src/db.js';
import { runScheduler } from './src/scheduler.js';
import { HttpError, randomId, readJson, sendJson, sendText, str, timingSafeEqual } from './src/util.js';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

/**
 * Scripts are same-origin only, which is what matters given the app renders
 * user-entered project data. Inline styles are allowed because the UI sets a few
 * widths and colours from data; inline scripts are not.
 */
const SECURITY_HEADERS = {
  'content-security-policy': [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
  ].join('; '),
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
  'x-frame-options': 'DENY',
};

/* -------------------------------------------------------------------- auth */

/**
 * Sessions live in memory: restarting the server signs everyone out, which is
 * the right trade for a tool with one shared password and no user accounts.
 * Auth is off entirely unless CRM_PASSWORD is set.
 */
const sessions = new Map();
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const AUTH_EXEMPT = new Set(['/api/login', '/api/session']);

function parseCookies(header) {
  const out = {};
  for (const part of str(header, { max: 4096 }).split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
  }
  return out;
}

function currentSession(req) {
  const token = parseCookies(req.headers.cookie).crm_session;
  if (!token) return null;
  const session = sessions.get(token);
  if (!session) return null;
  if (session.expires < Date.now()) {
    sessions.delete(token);
    return null;
  }
  return { token, ...session };
}

function login(req, res, body) {
  if (!PASSWORD) return sendJson(res, 200, { authenticated: true, required: false });

  if (!timingSafeEqual(str(body.password, { max: 200, trim: false }), PASSWORD)) {
    return sendJson(res, 401, { error: 'Incorrect password' });
  }

  // Drop expired tokens on each successful sign-in, so the map cannot grow
  // without bound over a long-running server.
  const now = Date.now();
  for (const [token, session] of sessions) {
    if (session.expires < now) sessions.delete(token);
  }

  const token = randomId(32);
  sessions.set(token, { expires: now + SESSION_TTL_MS });

  res.setHeader(
    'set-cookie',
    `crm_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
  );
  return sendJson(res, 200, { authenticated: true, required: true });
}

/* ------------------------------------------------------------ static files */

function serveStatic(pathname, res) {
  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const full = path.join(PUBLIC_DIR, relative);

  // Reject anything that resolves outside public/ before touching the disk.
  if (!full.startsWith(PUBLIC_DIR + path.sep)) {
    sendText(res, 403, 'Forbidden');
    return;
  }

  let stat;
  try {
    stat = fs.statSync(full);
  } catch {
    sendText(res, 404, 'Not found');
    return;
  }
  if (!stat.isFile()) {
    sendText(res, 404, 'Not found');
    return;
  }

  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'content-type': MIME_TYPES[path.extname(full).toLowerCase()] || 'application/octet-stream',
    'content-length': stat.size,
    // The UI is small and changes with the app, so revalidate every load rather
    // than serving a stale bundle after an update.
    'cache-control': 'no-cache',
  });
  fs.createReadStream(full).pipe(res);
}

/* ---------------------------------------------------------------- requests */

async function handle(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = decodeURIComponent(url.pathname);
  const isApi = pathname.startsWith('/api/');

  if (isApi) for (const [key, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(key, value);

  if (pathname === '/api/login' && req.method === 'POST') {
    return login(req, res, await readJson(req, 4096));
  }
  if (pathname === '/api/logout' && req.method === 'POST') {
    const session = currentSession(req);
    if (session) sessions.delete(session.token);
    res.setHeader('set-cookie', 'crm_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
    return sendJson(res, 200, { authenticated: false });
  }
  if (pathname === '/api/session') {
    return sendJson(res, 200, {
      required: Boolean(PASSWORD),
      authenticated: !PASSWORD || Boolean(currentSession(req)),
    });
  }

  if (PASSWORD && isApi && !AUTH_EXEMPT.has(pathname) && !currentSession(req)) {
    return sendJson(res, 401, { error: 'Not signed in' });
  }

  if (isApi) {
    const ctx = {
      req,
      res,
      db: getDb(),
      method: req.method,
      pathname,
      query: Object.fromEntries(url.searchParams),
      params: {},
    };
    if (await handleApi(ctx)) return undefined;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return sendText(res, 405, 'Method not allowed');
  }

  return serveStatic(pathname, res);
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    if (err instanceof HttpError) {
      sendJson(res, err.status, { error: err.message });
      return;
    }
    console.error('Unhandled request error:', err);
    sendJson(res, 500, { error: 'Something went wrong on the server' });
  });
});

/* ---------------------------------------------------------------- lifecycle */

function tick(label) {
  try {
    const result = runScheduler(getDb());
    if (result.created > 0 || result.deactivated > 0) {
      console.log(
        `[scheduler] ${label}: ${result.created} draft(s) created, ` +
          `${result.skipped} skipped, ${result.deactivated} one-off(s) closed`,
      );
    }
  } catch (err) {
    // A scheduler failure must never take the web server down with it.
    console.error('[scheduler] run failed:', err);
  }
}

let timer = null;

server.listen(PORT, HOST, () => {
  getDb();
  // Report the address actually bound, so PORT=0 (pick a free port) is usable.
  const bound = server.address();
  console.log(`CRM System running at http://${HOST}:${bound.port}`);
  console.log(`Data directory: ${DATA_DIR}`);
  if (PASSWORD) console.log('Password protection: on');

  // Catch up on anything that came due while the server was off, then keep checking.
  tick('startup');
  timer = setInterval(() => tick('scheduled'), SCHEDULER_INTERVAL_MS);
});

function shutdown(signal) {
  console.log(`\nReceived ${signal}, shutting down.`);
  if (timer) clearInterval(timer);
  server.close(() => {
    closeDb();
    process.exit(0);
  });
  // Do not hang forever on a stuck connection.
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

export { server };
