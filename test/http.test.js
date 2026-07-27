import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Boots the real server on an ephemeral port against a throwaway data directory,
 * so these tests cover routing, headers, uploads and the session layer exactly as
 * a browser would meet them.
 */
async function startServer(env = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-test-'));

  const child = spawn(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', 'server.js'],
    {
      cwd: ROOT,
      env: { ...process.env, PORT: '0', CRM_HOST: '127.0.0.1', CRM_DATA_DIR: dataDir, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  const base = await new Promise((resolve, reject) => {
    let out = '';
    const timeout = setTimeout(() => reject(new Error(`server did not start: ${out}`)), 15000);

    child.stdout.on('data', (chunk) => {
      out += chunk.toString();
      const match = out.match(/running at (http:\/\/[\d.]+:\d+)/);
      if (match) {
        clearTimeout(timeout);
        resolve(match[1]);
      }
    });
    child.stderr.on('data', (chunk) => {
      out += chunk.toString();
    });
    child.on('exit', (code) => {
      clearTimeout(timeout);
      reject(new Error(`server exited with ${code}: ${out}`));
    });
  });

  const stop = async () => {
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('exit', resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  };

  return { base, stop, dataDir, child };
}

/** Small fetch wrapper that keeps the session cookie across calls. */
function client(base) {
  let cookie = '';
  return async function call(path, { method = 'GET', body, raw, headers = {} } = {}) {
    const options = { method, headers: { ...headers }, redirect: 'manual' };
    if (cookie) options.headers.cookie = cookie;

    if (raw !== undefined) options.body = raw;
    else if (body !== undefined) {
      options.headers['content-type'] = 'application/json';
      options.body = JSON.stringify(body);
    }

    const res = await fetch(`${base}${path}`, options);
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];

    const type = res.headers.get('content-type') || '';
    const payload = type.includes('application/json')
      ? await res.json()
      : type.startsWith('text/') || type.includes('message/rfc822')
        ? await res.text()
        : Buffer.from(await res.arrayBuffer());

    return { status: res.status, headers: res.headers, body: payload };
  };
}

/* ------------------------------------------------------------- happy paths --- */

test('the full project lifecycle works over HTTP', async (t) => {
  const server = await startServer();
  t.after(server.stop);
  const call = client(server.base);

  await t.test('serves the app shell and its assets', async () => {
    const page = await call('/');
    assert.equal(page.status, 200);
    assert.match(page.body, /<title>Project CRM<\/title>/);
    assert.match(page.headers.get('content-security-policy') || '', /script-src 'self'/);

    for (const asset of ['/app.css', '/app.js']) {
      assert.equal((await call(asset)).status, 200, asset);
    }
  });

  await t.test('exposes configuration the UI needs', async () => {
    const config = await call('/api/config');
    assert.equal(config.status, 200);
    assert.ok(config.body.statuses.includes('Specifying'));
    assert.equal(config.body.roles.length, 3);
    assert.ok(config.body.presets.some((p) => p.id === 'tiling_contractor_appointed'));
    assert.ok(config.body.placeholders.includes('contact_first_name'));
  });

  let projectId;

  await t.test('creates a project with contacts', async () => {
    const created = await call('/api/projects', {
      method: 'POST',
      body: {
        project_number: 'P-001',
        project_name: 'Riverside Hotel',
        project_manager: 'John Campbell',
        estimated_value: '£250,000',
        estimated_order_date: '2026-11-02',
        status: 'Specifying',
        contacts: {
          main_contractor: {
            company: 'Barr Construction',
            contact_name: 'Alice Nolan',
            email: 'alice@barr-construction.co.uk',
          },
        },
      },
    });

    assert.equal(created.status, 201);
    assert.equal(created.body.estimated_value, 250000);
    assert.equal(created.body.contacts.main_contractor.email, 'alice@barr-construction.co.uk');
    projectId = created.body.id;
  });

  await t.test('rejects a duplicate project number with 400', async () => {
    const dupe = await call('/api/projects', {
      method: 'POST',
      body: { project_number: 'P-001', project_name: 'Clash' },
    });
    assert.equal(dupe.status, 400);
    assert.match(dupe.body.error, /already in use/);
  });

  await t.test('lists the project in the grid', async () => {
    const list = await call('/api/projects');
    assert.equal(list.status, 200);
    assert.equal(list.body.length, 1);
    assert.equal(list.body[0].contacts.main_contractor.company, 'Barr Construction');
  });

  await t.test('saves a contact email against the tiling contractor', async () => {
    const saved = await call(`/api/projects/${projectId}/contacts/tiling_contractor`, {
      method: 'PUT',
      body: { company: 'Kane Tiling', contact_name: 'Sam Kane', email: 'sam@kanetiling.co.uk' },
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.email, 'sam@kanetiling.co.uk');
  });

  await t.test('refuses an unknown contact role', async () => {
    const bad = await call(`/api/projects/${projectId}/contacts/architect`, {
      method: 'PUT',
      body: { company: 'Nope' },
    });
    assert.equal(bad.status, 400);
  });

  await t.test('adds and removes a comment', async () => {
    const added = await call(`/api/projects/${projectId}/comments`, {
      method: 'POST',
      body: { body: 'Spoke to Alice - tender returns next month.', author: 'John' },
    });
    assert.equal(added.status, 201);

    const detail = await call(`/api/projects/${projectId}`);
    assert.equal(detail.body.comments.length, 1);
    assert.equal(detail.body.comments[0].author, 'John');

    assert.equal((await call(`/api/comments/${added.body.id}`, { method: 'DELETE' })).status, 200);
    assert.equal((await call(`/api/projects/${projectId}`)).body.comments.length, 0);
  });

  let documentId;

  await t.test('uploads a document and downloads it byte-for-byte', async () => {
    const contents = Buffer.from('%PDF-1.4 pretend drawing contents\n');

    const uploaded = await call(`/api/projects/${projectId}/documents`, {
      method: 'POST',
      raw: contents,
      headers: {
        'content-type': 'application/pdf',
        'x-filename': encodeURIComponent('Tiling layout rev B.pdf'),
        'x-uploaded-by': 'John',
      },
    });

    assert.equal(uploaded.status, 201);
    assert.equal(uploaded.body.filename, 'Tiling layout rev B.pdf');
    assert.equal(uploaded.body.size, contents.length);
    assert.ok(!('stored_name' in uploaded.body), 'the on-disk name is not exposed to the client');
    documentId = uploaded.body.id;

    const download = await call(`/api/documents/${documentId}/download`);
    assert.equal(download.status, 200);
    assert.equal(download.headers.get('x-content-type-options'), 'nosniff');
    assert.match(download.headers.get('content-disposition'), /attachment/);
    assert.ok(Buffer.from(download.body).equals(contents), 'the file comes back unchanged');
  });

  await t.test('decodes percent-encoded filenames and uploader names', async () => {
    const uploaded = await call(`/api/projects/${projectId}/documents`, {
      method: 'POST',
      raw: Buffer.from('quote'),
      headers: {
        'content-type': 'text/plain',
        'x-filename': encodeURIComponent('Devis - cafe refurb.txt'),
        'x-uploaded-by': encodeURIComponent('Jose Muniz'),
      },
    });

    assert.equal(uploaded.status, 201);
    assert.equal(uploaded.body.filename, 'Devis - cafe refurb.txt');
    assert.equal(uploaded.body.uploaded_by, 'Jose Muniz', 'stored decoded, not percent-encoded');

    await call(`/api/documents/${uploaded.body.id}`, { method: 'DELETE' });
  });

  await t.test('a malformed upload header is a bad request, not a crash', async () => {
    const bad = await call(`/api/projects/${projectId}/documents`, {
      method: 'POST',
      raw: Buffer.from('data'),
      headers: { 'content-type': 'text/plain', 'x-filename': '%E0%A4%A' },
    });
    // The name is unusable but recoverable, so this must not 500.
    assert.ok(bad.status === 201 || bad.status === 400, `unexpected ${bad.status}`);
    if (bad.status === 201) await call(`/api/documents/${bad.body.id}`, { method: 'DELETE' });
  });

  await t.test('deletes the document and removes it from disk', async () => {
    const before = fs.readdirSync(path.join(server.dataDir, 'documents', String(projectId)));
    assert.equal(before.length, 1);

    assert.equal((await call(`/api/documents/${documentId}`, { method: 'DELETE' })).status, 200);
    assert.equal((await call(`/api/documents/${documentId}/download`)).status, 404);

    const after = fs.readdirSync(path.join(server.dataDir, 'documents', String(projectId)));
    assert.equal(after.length, 0, 'the file is gone, not just the database row');
  });

  let reminderId;

  await t.test('creates the monthly tiling-contractor reminder', async () => {
    const config = await call('/api/config');
    const preset = config.body.presets.find((p) => p.id === 'tiling_contractor_appointed');

    const created = await call(`/api/projects/${projectId}/reminders`, {
      method: 'POST',
      body: {
        role: preset.role,
        title: preset.title,
        frequency: preset.frequency,
        subject: preset.subject,
        body: preset.body,
        next_due: '2026-08-01',
      },
    });

    assert.equal(created.status, 201);
    assert.equal(created.body.role, 'main_contractor');
    assert.equal(created.body.frequency, 'monthly');
    assert.equal(created.body.anchor_day, 1);
    reminderId = created.body.id;
  });

  let draftId;

  await t.test('drafts that reminder on demand, with placeholders filled in', async () => {
    const run = await call(`/api/reminders/${reminderId}/run`, { method: 'POST' });
    assert.equal(run.status, 200);
    assert.equal(run.body.already_existed, false);

    const draft = run.body.draft;
    draftId = draft.id;
    assert.equal(draft.to_email, 'alice@barr-construction.co.uk');
    assert.equal(draft.subject, 'P-001 - Riverside Hotel | Tiling contractor appointment');
    assert.ok(draft.body.startsWith('Hi Alice,'));
    assert.ok(!draft.body.includes('{{'));
    assert.match(draft.body, /02\/11\/2026/, 'the order date is formatted for a UK reader');
  });

  await t.test('lists the draft and downloads it as an .eml', async () => {
    const drafts = await call('/api/drafts?status=draft');
    assert.equal(drafts.body.length, 1);
    assert.equal(drafts.body[0].project_number, 'P-001');

    const eml = await call(`/api/drafts/${draftId}/eml`);
    assert.equal(eml.status, 200);
    assert.match(eml.headers.get('content-type'), /message\/rfc822/);
    assert.match(eml.body, /X-Unsent: 1/);
    assert.match(eml.body, /alice@barr-construction\.co\.uk/);
  });

  await t.test('edits a draft and marks it sent', async () => {
    const edited = await call(`/api/drafts/${draftId}`, {
      method: 'PATCH',
      body: { subject: 'Revised subject', body: 'Revised message' },
    });
    assert.equal(edited.body.subject, 'Revised subject');

    const sent = await call(`/api/drafts/${draftId}`, { method: 'PATCH', body: { status: 'sent' } });
    assert.equal(sent.body.status, 'sent');
    assert.ok(sent.body.sent_at, 'the send time is recorded');

    assert.equal((await call('/api/drafts?status=draft')).body.length, 0);
    assert.equal((await call('/api/drafts?status=sent')).body.length, 1);
  });

  await t.test('shows the reminder and the order date on the calendar', async () => {
    const calendar = await call('/api/calendar?from=2026-08-01&to=2026-11-30');
    assert.equal(calendar.status, 200);

    const reminder = calendar.body.find((e) => e.kind === 'reminder');
    assert.equal(reminder.date, '2026-08-01');
    assert.equal(reminder.role, 'main_contractor');
    assert.equal(reminder.has_email, true);

    const orderDate = calendar.body.find((e) => e.kind === 'order_date');
    assert.equal(orderDate.date, '2026-11-02');
  });

  await t.test('rejects a backwards calendar range', async () => {
    const bad = await call('/api/calendar?from=2026-11-01&to=2026-08-01');
    assert.equal(bad.status, 400);
  });

  await t.test('summarises the pipeline', async () => {
    const summary = await call('/api/summary');
    assert.equal(summary.body.total_projects, 1);
    assert.equal(summary.body.pipeline_value, 250000);
    assert.deepEqual(summary.body.managers, ['John Campbell']);
  });

  await t.test('exports and re-imports CSV', async () => {
    const csv = await call('/api/export/projects.csv');
    assert.equal(csv.status, 200);
    assert.match(csv.headers.get('content-disposition'), /attachment; filename="projects-/);
    assert.match(csv.body, /Project Number,Project Name/);
    assert.match(csv.body, /P-001/);

    const imported = await call('/api/import/projects', {
      method: 'POST',
      raw: csv.body,
      headers: { 'content-type': 'text/csv' },
    });
    assert.equal(imported.status, 200);
    assert.equal(imported.body.created, 0);
    assert.equal(imported.body.updated, 1, 'the existing project is updated, not duplicated');

    const newRow = await call('/api/import/projects', {
      method: 'POST',
      raw: 'Project Number,Project Name,Estimated Value,Project Status\nP-777,New Build,50000,Lead\n',
      headers: { 'content-type': 'text/csv' },
    });
    assert.equal(newRow.body.created, 1);
    assert.equal((await call('/api/projects')).body.length, 2);
  });

  await t.test('deletes a project and everything under it', async () => {
    assert.equal((await call(`/api/projects/${projectId}`, { method: 'DELETE' })).status, 200);
    assert.equal((await call(`/api/projects/${projectId}`)).status, 404);
    assert.equal((await call('/api/drafts?status=all')).body.length, 0, 'drafts went too');
  });
});

/* ------------------------------------------------------------- error paths --- */

test('bad requests are answered with useful status codes', async (t) => {
  const server = await startServer();
  t.after(server.stop);
  const call = client(server.base);

  assert.equal((await call('/api/projects/999')).status, 404);
  assert.equal((await call('/api/nope')).status, 404);
  assert.equal((await call('/api/projects/abc')).status, 400);

  const badJson = await call('/api/projects', {
    method: 'POST',
    raw: '{not json',
    headers: { 'content-type': 'application/json' },
  });
  assert.equal(badJson.status, 400);
  assert.match(badJson.body.error, /valid JSON/);

  // A 404 under /api must be JSON so the front end can read the message.
  const missing = await call('/api/drafts/999');
  assert.equal(missing.status, 404);
  assert.ok(missing.body.error);
});

test('static file serving cannot be walked out of the public directory', async (t) => {
  const server = await startServer();
  t.after(server.stop);

  // fetch() normalises "../" before sending, so hit the socket with a raw path.
  const raw = await new Promise((resolve, reject) => {
    const { hostname, port } = new URL(server.base);
    import('node:net').then(({ connect }) => {
      const socket = connect(Number(port), hostname, () => {
        socket.write('GET /../package.json HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
      });
      let data = '';
      socket.on('data', (chunk) => {
        data += chunk.toString();
      });
      socket.on('end', () => resolve(data));
      socket.on('error', reject);
    });
  });

  assert.ok(!raw.includes('"name": "crm-system"'), 'package.json must not be served');
  assert.match(raw, /HTTP\/1\.1 (403|404)/);
});

/* -------------------------------------------------------------------- auth --- */

test('setting a password locks the API until sign-in', async (t) => {
  const server = await startServer({ CRM_PASSWORD: 'ceramics-2026' });
  t.after(server.stop);
  const call = client(server.base);

  const session = await call('/api/session');
  assert.deepEqual(session.body, { required: true, authenticated: false });

  assert.equal((await call('/api/projects')).status, 401, 'locked before sign-in');

  const wrong = await call('/api/login', { method: 'POST', body: { password: 'guess' } });
  assert.equal(wrong.status, 401);
  assert.equal((await call('/api/projects')).status, 401, 'a failed attempt grants nothing');

  const right = await call('/api/login', { method: 'POST', body: { password: 'ceramics-2026' } });
  assert.equal(right.status, 200);
  assert.equal((await call('/api/projects')).status, 200, 'signed in');

  assert.equal((await call('/api/logout', { method: 'POST' })).status, 200);
  assert.equal((await call('/api/projects')).status, 401, 'signing out revokes access');
});

test('with no password set, the app is open and reports that', async (t) => {
  const server = await startServer();
  t.after(server.stop);
  const call = client(server.base);

  assert.deepEqual((await call('/api/session')).body, { required: false, authenticated: true });
  assert.equal((await call('/api/projects')).status, 200);
});

/* --------------------------------------------------------------- scheduler --- */

test('the scheduler endpoint drafts due reminders and is safe to run twice', async (t) => {
  const server = await startServer();
  t.after(server.stop);
  const call = client(server.base);

  const project = await call('/api/projects', {
    method: 'POST',
    body: {
      project_number: 'P-500',
      project_name: 'Overdue Project',
      contacts: { main_contractor: { company: 'Barr', email: 'alice@barr.co.uk' } },
    },
  });

  // Backdate the reminder so it is due, the way an untouched project would be.
  await call(`/api/projects/${project.body.id}/reminders`, {
    method: 'POST',
    body: {
      role: 'main_contractor',
      title: 'Monthly chase',
      frequency: 'monthly',
      subject: '{{project_number}} chase',
      body: 'Hi {{contact_first_name}}',
      next_due: '2020-01-06',
    },
  });

  const first = await call('/api/scheduler/run', { method: 'POST' });
  assert.equal(first.status, 200);
  assert.equal(first.body.created, 1);

  const second = await call('/api/scheduler/run', { method: 'POST' });
  assert.equal(second.body.created, 0, 'nothing is due a second time');

  const drafts = await call('/api/drafts?status=draft');
  assert.equal(drafts.body.length, 1);
  assert.equal(drafts.body[0].subject, 'P-500 chase');
});
