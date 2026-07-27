/* Project CRM - front end. No build step, no dependencies. */

/* ---------------------------------------------------------------- helpers --- */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

/**
 * Builds a DOM node. Text always goes through `text:` or child nodes, never
 * innerHTML, so project data entered by users can never be interpreted as markup.
 */
function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);

  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2), value);
    } else if (value === true) node.setAttribute(key, '');
    else node.setAttribute(key, value);
  }

  for (const child of [].concat(children)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child.nodeType ? child : document.createTextNode(String(child)));
  }
  return node;
}

function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
  return node;
}

async function api(path, { method = 'GET', body, raw, headers = {} } = {}) {
  const options = { method, headers: { ...headers } };

  if (raw !== undefined) {
    options.body = raw;
  } else if (body !== undefined) {
    options.headers['content-type'] = 'application/json';
    options.body = JSON.stringify(body);
  }

  const res = await fetch(path, options);

  if (res.status === 401) {
    showLogin();
    throw new Error('Not signed in');
  }

  const isJson = (res.headers.get('content-type') || '').includes('application/json');
  const payload = isJson ? await res.json() : await res.text();

  if (!res.ok) {
    throw new Error((isJson && payload && payload.error) || `Request failed (${res.status})`);
  }
  return payload;
}

function toast(message, kind = '') {
  const node = el('div', { class: `toast ${kind ? `is-${kind}` : ''}`, text: message });
  $('#toasts').append(node);
  setTimeout(() => node.remove(), kind === 'error' ? 6000 : 3200);
}

/** Wraps an async handler so a thrown error surfaces as a toast, not a silent no-op. */
function guard(fn) {
  return (...args) =>
    Promise.resolve()
      .then(() => fn(...args))
      .catch((err) => toast(err.message, 'error'));
}

/* ------------------------------------------------------------- formatting --- */

const state = {
  config: null,
  projects: [],
  summary: null,
  filters: { search: '', status: 'all', manager: 'all', sort: 'project_number', dir: 'asc' },
  view: 'projects',
  openProjectId: null,
  project: null,
  drawerPane: 'details',
  calMonth: null, // { year, month } with month 0-indexed
  calEntries: [],
  drafts: [],
  draftFilter: 'draft',
  expandedDraft: null,
};

let money = (v) => String(v ?? '');

function setupFormatters() {
  const fmtWhole = new Intl.NumberFormat(state.config.locale, {
    style: 'currency',
    currency: state.config.currency,
    maximumFractionDigits: 0,
  });
  const fmtExact = new Intl.NumberFormat(state.config.locale, {
    style: 'currency',
    currency: state.config.currency,
    minimumFractionDigits: 2,
  });
  money = (value) => {
    if (value === null || value === undefined || value === '') return '';
    const num = Number(value);
    if (!Number.isFinite(num)) return '';
    return num % 1 === 0 ? fmtWhole.format(num) : fmtExact.format(num);
  };
}

function fmtDate(iso) {
  if (!iso) return '';
  const [y, m, d] = String(iso).slice(0, 10).split('-');
  return y && m && d ? `${d}/${m}/${y}` : String(iso);
}

function fmtDateTime(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  return date.toLocaleString(state.config?.locale || 'en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function fmtBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** ISO date for today in the browser's own timezone (not UTC, which can be a day off). */
function todayISO() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(
    now.getDate(),
  ).padStart(2, '0')}`;
}

function addDaysISO(iso, days) {
  const [y, m, d] = iso.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d + days));
  return date.toISOString().slice(0, 10);
}

function statusClass(status) {
  const slug = String(status || '').toLowerCase().replace(/\s+/g, '-');
  const known = (state.config?.statuses || []).some(
    (s) => s.toLowerCase().replace(/\s+/g, '-') === slug,
  );
  return `pill pill-${known ? slug : 'other'}`;
}

const ROLE_DOT = {
  specifier: 'dot-specifier',
  main_contractor: 'dot-main',
  tiling_contractor: 'dot-tiling',
};

function roleLabel(key) {
  return (state.config?.roles || []).find((r) => r.key === key)?.label || key;
}

function relativeDueLabel(iso) {
  if (!iso) return '';
  const days = Math.round(
    (Date.parse(`${iso}T00:00:00Z`) - Date.parse(`${todayISO()}T00:00:00Z`)) / 86400000,
  );
  if (days < 0) return `${Math.abs(days)} day${Math.abs(days) === 1 ? '' : 's'} overdue`;
  if (days === 0) return 'due today';
  if (days === 1) return 'due tomorrow';
  return `in ${days} days`;
}

/* ------------------------------------------------------------------ login --- */

function showLogin() {
  $('#login-screen').hidden = false;
  $('#app').hidden = true;
}

$('#login-form').addEventListener(
  'submit',
  guard(async (event) => {
    event.preventDefault();
    const error = $('#login-error');
    error.hidden = true;
    try {
      await api('/api/login', { method: 'POST', body: { password: $('#login-password').value } });
    } catch (err) {
      error.textContent = err.message;
      error.hidden = false;
      return;
    }
    $('#login-screen').hidden = true;
    $('#app').hidden = false;
    await boot();
  }),
);

$('#logout-btn').addEventListener(
  'click',
  guard(async () => {
    await api('/api/logout', { method: 'POST' });
    location.reload();
  }),
);

/* ------------------------------------------------------------------- stats --- */

function renderStats() {
  const host = clear($('#stats'));
  const s = state.summary;
  if (!s) return;

  const cards = [
    { label: 'Open pipeline', value: money(s.pipeline_value) },
    { label: 'Open projects', value: String(s.pipeline_projects) },
    { label: 'All projects', value: String(s.total_projects) },
    {
      label: 'Drafts waiting',
      value: String(s.open_drafts),
      alert: s.open_drafts > 0,
      onclick: () => setView('drafts'),
    },
    {
      label: 'Due in 7 days',
      value: String(s.reminders_due_soon),
      onclick: () => setView('calendar'),
    },
  ];

  // Only shown when there is something to fix.
  if (s.reminders_without_email > 0) {
    cards.push({
      label: 'Missing an email',
      value: String(s.reminders_without_email),
      alert: true,
      title: 'Reminders that cannot draft anything until an email address is saved',
    });
  }

  for (const card of cards) {
    host.append(
      el(
        'div',
        {
          class: `stat${card.alert ? ' is-alert' : ''}${card.onclick ? ' is-clickable' : ''}`,
          ...(card.title ? { title: card.title } : {}),
          ...(card.onclick ? { onclick: card.onclick } : {}),
        },
        [
          el('div', { class: 'stat-label', text: card.label }),
          el('div', { class: 'stat-value', text: card.value }),
        ],
      ),
    );
  }

  const badge = $('#draft-badge');
  badge.textContent = String(s.open_drafts);
  badge.hidden = s.open_drafts === 0;
}

/* ---------------------------------------------------------------- projects --- */

function cellCompany(contact) {
  if (!contact || (!contact.company && !contact.email)) {
    return el('span', { class: 'cell-missing', text: '—' });
  }
  const parts = [el('span', { text: contact.company || contact.email })];
  if (contact.company && contact.email) {
    parts.push(el('span', { class: 'cell-sub', text: contact.email }));
  } else if (contact.company && !contact.email) {
    parts.push(el('span', { class: 'cell-sub muted', text: 'no email saved' }));
  }
  return el('div', { class: 'cell-stack', title: [contact.company, contact.email].filter(Boolean).join(' - ') }, parts);
}

function renderProjects() {
  const body = clear($('#projects-body'));
  const foot = clear($('#projects-foot'));
  const empty = $('#projects-empty');

  if (state.projects.length === 0) {
    $('#projects-table').hidden = true;
    empty.hidden = false;
    empty.textContent =
      state.filters.search || state.filters.status !== 'all' || state.filters.manager !== 'all'
        ? 'No projects match these filters.'
        : 'No projects yet. Choose "New project" to add your first one, or import a CSV.';
    return;
  }

  $('#projects-table').hidden = false;
  empty.hidden = true;

  for (const project of state.projects) {
    const activity = [];
    if (project.comment_count) {
      activity.push(el('span', { class: 'chip', text: `${project.comment_count} note${project.comment_count === 1 ? '' : 's'}` }));
    }
    if (project.document_count) {
      activity.push(el('span', { class: 'chip', text: `${project.document_count} doc${project.document_count === 1 ? '' : 's'}` }));
    }
    if (project.reminder_count) {
      const due = project.next_reminder_due && project.next_reminder_due <= todayISO();
      activity.push(
        el('span', {
          class: `chip${due ? ' is-due' : ''}`,
          title: project.next_reminder_due ? `Next reminder ${fmtDate(project.next_reminder_due)}` : '',
          text: `${project.reminder_count} reminder${project.reminder_count === 1 ? '' : 's'}`,
        }),
      );
    }
    if (project.open_draft_count) {
      activity.push(el('span', { class: 'chip is-due', text: `${project.open_draft_count} draft` }));
    }

    const row = el(
      'tr',
      {
        class: state.openProjectId === project.id ? 'is-open' : '',
        dataset: { id: String(project.id) },
        onclick: () => openDrawer(project.id),
      },
      [
        el('td', { class: 'strong', text: project.project_number }),
        el('td', { title: project.project_name, text: project.project_name }),
        el('td', { text: project.project_manager || '—' }),
        el('td', { class: 'num', text: money(project.estimated_value) || '—' }),
        el('td', { class: 'contact' }, cellCompany(project.contacts.specifier)),
        el('td', { class: 'contact' }, cellCompany(project.contacts.main_contractor)),
        el('td', { class: 'contact' }, cellCompany(project.contacts.tiling_contractor)),
        el('td', { text: fmtDate(project.estimated_order_date) || '—' }),
        el('td', {}, el('span', { class: statusClass(project.status), text: project.status })),
        el('td', { class: 'activity-col' }, el('div', { class: 'chips' }, activity)),
      ],
    );
    body.append(row);
  }

  const total = state.projects.reduce((sum, p) => sum + (Number(p.estimated_value) || 0), 0);
  foot.append(
    el('tr', {}, [
      el('td', { text: `${state.projects.length} project${state.projects.length === 1 ? '' : 's'}` }),
      el('td', {}),
      el('td', {}),
      el('td', { class: 'num', text: money(total) }),
      el('td', { colspan: '6' }),
    ]),
  );

  for (const th of $$('#projects-table th.sortable')) {
    th.classList.remove('sort-asc', 'sort-desc');
    if (th.dataset.sort === state.filters.sort) {
      th.classList.add(state.filters.dir === 'desc' ? 'sort-desc' : 'sort-asc');
    }
  }
}

async function loadProjects() {
  const params = new URLSearchParams({
    search: state.filters.search,
    status: state.filters.status,
    manager: state.filters.manager,
    sort: state.filters.sort,
    dir: state.filters.dir,
  });
  state.projects = await api(`/api/projects?${params}`);
  renderProjects();
}

async function loadSummary() {
  state.summary = await api('/api/summary');
  renderStats();
  syncManagerFilter();
}

function syncManagerFilter() {
  const select = $('#filter-manager');
  const current = state.filters.manager;
  clear(select).append(el('option', { value: 'all', text: 'All' }));
  for (const manager of state.summary.managers) {
    select.append(el('option', { value: manager, text: manager }));
  }
  select.value = state.summary.managers.includes(current) ? current : 'all';
  state.filters.manager = select.value;

  const datalist = clear($('#manager-options'));
  for (const manager of state.summary.managers) datalist.append(el('option', { value: manager }));
}

/* ------------------------------------------------------------------ drawer --- */

async function openDrawer(id, pane = null) {
  state.openProjectId = id;
  if (pane) state.drawerPane = pane;
  state.project = await api(`/api/projects/${id}`);

  $('#drawer').hidden = false;
  $('#drawer-backdrop').hidden = false;
  $('#drawer-number').textContent = state.project.project_number;
  $('#drawer-title').textContent = state.project.project_name;

  $('#count-comments').textContent = state.project.comments.length || '';
  $('#count-documents').textContent = state.project.documents.length || '';
  $('#count-reminders').textContent =
    state.project.reminders.filter((r) => r.active).length || '';

  showPane(state.drawerPane);
  renderProjects();
}

function closeDrawer() {
  $('#drawer').hidden = true;
  $('#drawer-backdrop').hidden = true;
  state.openProjectId = null;
  state.project = null;
  renderProjects();
}

function showPane(name) {
  state.drawerPane = name;
  for (const tab of $$('.dtab')) tab.classList.toggle('is-active', tab.dataset.pane === name);
  for (const pane of $$('.pane')) pane.hidden = pane.id !== `pane-${name}`;

  const renderers = {
    details: renderDetailsPane,
    contacts: renderContactsPane,
    comments: renderCommentsPane,
    documents: renderDocumentsPane,
    reminders: renderRemindersPane,
  };
  renderers[name]?.();
}

$('#drawer-close').addEventListener('click', closeDrawer);
$('#drawer-backdrop').addEventListener('click', closeDrawer);
$('#drawer-tabs').addEventListener('click', (event) => {
  const tab = event.target.closest('.dtab');
  if (tab) showPane(tab.dataset.pane);
});

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  if ($$('dialog[open]').length > 0) return;
  if (!$('#drawer').hidden) closeDrawer();
});

/* -- details ---------------------------------------------------------------- */

function renderDetailsPane() {
  const p = state.project;
  const host = clear($('#pane-details'));

  const rows = [
    ['Project number', p.project_number],
    ['Project name', p.project_name],
    ['Project manager', p.project_manager || '—'],
    ['Estimated value', money(p.estimated_value) || '—'],
    ['Estimated order date', fmtDate(p.estimated_order_date) || '—'],
  ];

  const list = el('dl', { class: 'detail-list' });
  for (const [label, value] of rows) {
    list.append(el('dt', { text: label }), el('dd', { text: value }));
  }
  list.append(
    el('dt', { text: 'Status' }),
    el('dd', {}, el('span', { class: statusClass(p.status), text: p.status })),
  );
  list.append(el('dt', { text: 'Last updated' }), el('dd', { text: fmtDateTime(p.updated_at) }));

  host.append(
    el('div', { class: 'card' }, [
      el('div', { class: 'card-head' }, [
        el('span', { class: 'card-title', text: 'Project details' }),
        el('div', { class: 'card-actions' }, [
          el('button', {
            class: 'btn btn-sm',
            type: 'button',
            text: 'Edit',
            onclick: () => openProjectDialog(p),
          }),
        ]),
      ]),
      list,
    ]),
  );

  // Status is changed often enough to deserve a control of its own.
  const statusSelect = el('select', {
    onchange: guard(async (event) => {
      await api(`/api/projects/${p.id}`, {
        method: 'PATCH',
        body: { status: event.target.value },
      });
      toast('Status updated', 'success');
      await refreshAll();
      await openDrawer(p.id);
    }),
  });
  const statuses = [...new Set([...state.config.statuses, p.status])];
  for (const status of statuses) {
    statusSelect.append(el('option', { value: status, text: status, ...(status === p.status ? { selected: true } : {}) }));
  }

  host.append(
    el('div', { class: 'card' }, [
      el('div', { class: 'card-head' }, el('span', { class: 'card-title', text: 'Move stage' })),
      el('label', { text: 'Project status' }, statusSelect),
    ]),
  );

  host.append(
    el('div', { class: 'card' }, [
      el('div', { class: 'card-head' }, el('span', { class: 'card-title', text: 'Danger zone' })),
      el('p', { class: 'card-meta', text: 'Deleting a project also removes its comments, documents and reminders.' }),
      el('button', {
        class: 'btn btn-danger btn-sm',
        type: 'button',
        text: 'Delete project',
        onclick: guard(async () => {
          const ok = await confirmDialog(
            'Delete this project?',
            `"${p.project_name}" and everything attached to it will be permanently removed.`,
          );
          if (!ok) return;
          await api(`/api/projects/${p.id}`, { method: 'DELETE' });
          closeDrawer();
          toast('Project deleted', 'success');
          await refreshAll();
        }),
      }),
    ]),
  );
}

/* -- contacts --------------------------------------------------------------- */

function renderContactsPane() {
  const p = state.project;
  const host = clear($('#pane-contacts'));

  host.append(
    el('p', {
      class: 'hint',
      text:
        'Add an email address against each company so reminders can draft emails to them. ' +
        'Use "Add reminder" to set up a repeating chase.',
    }),
  );

  for (const { key, label } of state.config.roles) {
    const contact = p.contacts[key] || {};
    const inputs = {};

    const field = (name, labelText, type = 'text', placeholder = '') => {
      const input = el('input', {
        type,
        value: contact[name] || '',
        maxlength: name === 'email' ? '254' : '200',
        ...(placeholder ? { placeholder } : {}),
      });
      inputs[name] = input;
      return el('label', { text: labelText }, input);
    };

    const form = el('div', { class: 'contact-fields' }, [
      field('company', 'Company'),
      field('contact_name', 'Contact name'),
      field('email', 'Email address', 'email', 'name@company.co.uk'),
      field('phone', 'Phone', 'tel'),
    ]);

    const save = el('button', {
      class: 'btn btn-primary btn-sm',
      type: 'button',
      text: 'Save',
      onclick: guard(async () => {
        await api(`/api/projects/${p.id}/contacts/${key}`, {
          method: 'PUT',
          body: {
            company: inputs.company.value,
            contact_name: inputs.contact_name.value,
            email: inputs.email.value,
            phone: inputs.phone.value,
          },
        });
        toast(`${label} saved`, 'success');
        await refreshAll();
        await openDrawer(p.id, 'contacts');
      }),
    });

    const actions = [save];
    if (contact.email) {
      actions.unshift(
        el('a', {
          class: 'btn btn-sm',
          href: `mailto:${encodeURIComponent(contact.email)}`,
          text: 'Email now',
        }),
      );
    }
    actions.unshift(
      el('button', {
        class: 'btn btn-sm',
        type: 'button',
        text: 'Add reminder',
        onclick: () => openReminderDialog(null, key),
      }),
    );

    host.append(
      el('div', { class: 'card' }, [
        el('div', { class: 'card-head' }, [
          el('span', { class: 'card-title' }, [
            el('i', { class: `dot ${ROLE_DOT[key]}` }),
            label,
          ]),
          el('div', { class: 'card-actions' }, actions),
        ]),
        form,
      ]),
    );
  }
}

/* -- comments --------------------------------------------------------------- */

function renderCommentsPane() {
  const p = state.project;
  const host = clear($('#pane-comments'));

  const textarea = el('textarea', {
    rows: '4',
    maxlength: '20000',
    placeholder: 'Add a note about this project...',
  });
  const author = el('input', {
    value: state.config.default_user || localStorage.getItem('crm_author') || '',
    placeholder: 'Your name',
    maxlength: '120',
  });

  const submit = guard(async () => {
    if (!textarea.value.trim()) {
      toast('Write something first', 'error');
      return;
    }
    localStorage.setItem('crm_author', author.value.trim());
    await api(`/api/projects/${p.id}/comments`, {
      method: 'POST',
      body: { body: textarea.value, author: author.value },
    });
    toast('Comment added', 'success');
    await refreshAll();
    await openDrawer(p.id, 'comments');
  });

  host.append(
    el('div', { class: 'card' }, [
      el('label', { text: 'New comment' }, textarea),
      el('div', { class: 'card-actions', style: 'margin-top:10px;justify-content:flex-end' }, [
        el('div', { style: 'flex:1;max-width:220px' }, author),
        el('button', { class: 'btn btn-primary btn-sm', type: 'button', text: 'Add comment', onclick: submit }),
      ]),
    ]),
  );

  if (p.comments.length === 0) {
    host.append(el('p', { class: 'empty', text: 'No comments yet.' }));
    return;
  }

  for (const comment of p.comments) {
    host.append(
      el('article', { class: 'comment' }, [
        el('div', { class: 'comment-head' }, [
          el('span', { class: 'comment-author', text: comment.author || 'Unknown' }),
          el('span', { text: fmtDateTime(comment.created_at) }),
          el('button', {
            class: 'btn-link',
            type: 'button',
            text: 'Delete',
            style: 'margin-left:auto',
            onclick: guard(async () => {
              const ok = await confirmDialog('Delete this comment?', 'This cannot be undone.');
              if (!ok) return;
              await api(`/api/comments/${comment.id}`, { method: 'DELETE' });
              await refreshAll();
              await openDrawer(p.id, 'comments');
            }),
          }),
        ]),
        el('p', { class: 'comment-body', text: comment.body }),
      ]),
    );
  }
}

/* -- documents -------------------------------------------------------------- */

async function uploadFiles(projectId, files) {
  const max = state.config.max_upload_bytes;
  let uploaded = 0;

  for (const file of files) {
    if (file.size > max) {
      toast(`"${file.name}" is larger than the ${fmtBytes(max)} limit`, 'error');
      continue;
    }
    if (file.size === 0) {
      toast(`"${file.name}" is empty`, 'error');
      continue;
    }
    // The filename travels in a header, so percent-encode it: header values
    // cannot carry non-ASCII bytes.
    await api(`/api/projects/${projectId}/documents`, {
      method: 'POST',
      raw: file,
      headers: {
        'content-type': file.type || 'application/octet-stream',
        'x-filename': encodeURIComponent(file.name),
        'x-uploaded-by': encodeURIComponent(localStorage.getItem('crm_author') || ''),
        // Both headers are percent-encoded here and decoded on the server.
      },
    });
    uploaded += 1;
  }

  if (uploaded > 0) {
    toast(`${uploaded} file${uploaded === 1 ? '' : 's'} uploaded`, 'success');
    await refreshAll();
    await openDrawer(projectId, 'documents');
  }
}

function renderDocumentsPane() {
  const p = state.project;
  const host = clear($('#pane-documents'));

  const input = el('input', {
    type: 'file',
    multiple: true,
    hidden: true,
    onchange: guard(async (event) => {
      const files = [...event.target.files];
      event.target.value = '';
      await uploadFiles(p.id, files);
    }),
  });

  const zone = el('div', { class: 'dropzone', onclick: () => input.click() }, [
    el('strong', { text: 'Drop files here, or click to choose' }),
    el('div', { class: 'card-meta', text: `Drawings, specs, quotes - up to ${fmtBytes(state.config.max_upload_bytes)} each` }),
  ]);

  for (const type of ['dragenter', 'dragover']) {
    zone.addEventListener(type, (event) => {
      event.preventDefault();
      zone.classList.add('is-over');
    });
  }
  for (const type of ['dragleave', 'dragend']) {
    zone.addEventListener(type, () => zone.classList.remove('is-over'));
  }
  zone.addEventListener(
    'drop',
    guard(async (event) => {
      event.preventDefault();
      zone.classList.remove('is-over');
      await uploadFiles(p.id, [...(event.dataTransfer?.files || [])]);
    }),
  );

  host.append(zone, input);

  if (p.documents.length === 0) {
    host.append(el('p', { class: 'empty', text: 'No documents attached yet.' }));
    return;
  }

  for (const doc of p.documents) {
    host.append(
      el('div', { class: 'doc-row' }, [
        el('div', { class: 'doc-name', title: doc.filename }, [
          doc.filename,
          el('span', {
            class: 'cell-sub',
            text: `${fmtBytes(doc.size)} · ${fmtDateTime(doc.created_at)}${doc.uploaded_by ? ` · ${doc.uploaded_by}` : ''}`,
          }),
        ]),
        el('a', { class: 'btn btn-sm', href: `/api/documents/${doc.id}/download`, text: 'Download' }),
        el('button', {
          class: 'btn btn-sm',
          type: 'button',
          text: 'Delete',
          onclick: guard(async () => {
            const ok = await confirmDialog('Delete this document?', `"${doc.filename}" will be removed permanently.`);
            if (!ok) return;
            await api(`/api/documents/${doc.id}`, { method: 'DELETE' });
            await refreshAll();
            await openDrawer(p.id, 'documents');
          }),
        }),
      ]),
    );
  }
}

/* -- reminders -------------------------------------------------------------- */

function frequencyLabel(reminder) {
  if (reminder.frequency === 'custom_days') return `Every ${reminder.interval_days} days`;
  return (state.config.frequencies || []).find((f) => f.key === reminder.frequency)?.label || reminder.frequency;
}

function renderRemindersPane() {
  const p = state.project;
  const host = clear($('#pane-reminders'));

  host.append(
    el('div', { class: 'card-head' }, [
      el('span', { class: 'card-title', text: 'Scheduled emails' }),
      el('div', { class: 'card-actions' }, [
        el('button', {
          class: 'btn btn-primary btn-sm',
          type: 'button',
          text: 'Add reminder',
          onclick: () => openReminderDialog(null),
        }),
      ]),
    ]),
  );

  host.append(
    el('p', {
      class: 'hint',
      text:
        'A reminder drafts an email on a schedule - for example, every month asking the main ' +
        'contractor whether a tiling contractor has been appointed. Drafts appear under ' +
        '"Email drafts" for you to check before sending.',
    }),
  );

  if (p.reminders.length === 0) {
    host.append(el('p', { class: 'empty', text: 'No reminders set up for this project.' }));
  }

  for (const reminder of p.reminders) {
    const contact = p.contacts[reminder.role] || {};
    const noEmail = !contact.email;

    const meta = [
      `${frequencyLabel(reminder)} · to ${roleLabel(reminder.role)}`,
      contact.email ? ` (${contact.email})` : ' - no email saved',
    ].join('');

    host.append(
      el('div', { class: 'card' }, [
        el('div', { class: 'card-head' }, [
          el('span', { class: 'card-title' }, [
            el('i', { class: `dot ${ROLE_DOT[reminder.role]}` }),
            reminder.title,
          ]),
          el('div', { class: 'card-actions' }, [
            el('button', {
              class: 'btn btn-sm',
              type: 'button',
              text: 'Draft now',
              disabled: noEmail,
              title: noEmail ? 'Add an email address for this contact first' : '',
              onclick: guard(async () => {
                const result = await api(`/api/reminders/${reminder.id}/run`, { method: 'POST' });
                toast(result.already_existed ? 'A draft for today already exists' : 'Draft created', 'success');
                await refreshAll();
                await openDrawer(p.id, 'reminders');
              }),
            }),
            el('button', {
              class: 'btn btn-sm',
              type: 'button',
              text: 'Edit',
              onclick: () => openReminderDialog(reminder),
            }),
            el('button', {
              class: 'btn btn-sm',
              type: 'button',
              text: reminder.active ? 'Pause' : 'Resume',
              onclick: guard(async () => {
                await api(`/api/reminders/${reminder.id}`, {
                  method: 'PATCH',
                  body: { active: !reminder.active },
                });
                await refreshAll();
                await openDrawer(p.id, 'reminders');
              }),
            }),
            el('button', {
              class: 'btn btn-sm',
              type: 'button',
              text: 'Delete',
              onclick: guard(async () => {
                const ok = await confirmDialog('Delete this reminder?', `"${reminder.title}" will stop drafting emails.`);
                if (!ok) return;
                await api(`/api/reminders/${reminder.id}`, { method: 'DELETE' });
                await refreshAll();
                await openDrawer(p.id, 'reminders');
              }),
            }),
          ]),
        ]),
        el('div', { class: 'card-meta', text: meta }),
        el('div', {
          class: 'card-meta',
          text: reminder.active
            ? `Next due ${fmtDate(reminder.next_due)} (${relativeDueLabel(reminder.next_due)})`
            : 'Paused',
        }),
        el('div', { class: 'card-meta', text: `Subject: ${reminder.subject}` }),
      ]),
    );
  }

  const drafts = p.drafts.filter((d) => d.status === 'draft');
  if (drafts.length > 0) {
    host.append(
      el('h3', { class: 'section-heading', text: `Waiting to send (${drafts.length})` }),
      el(
        'div',
        {},
        drafts.map((draft) =>
          el('div', { class: 'card' }, [
            el('div', { class: 'card-head' }, [
              el('span', { class: 'card-title', text: draft.subject }),
              el('div', { class: 'card-actions' }, [
                el('button', {
                  class: 'btn btn-sm',
                  type: 'button',
                  text: 'Open in drafts',
                  onclick: () => {
                    closeDrawer();
                    state.expandedDraft = draft.id;
                    setView('drafts');
                  },
                }),
              ]),
            ]),
            el('div', { class: 'card-meta', text: `To ${draft.to_email} · due ${fmtDate(draft.due_date)}` }),
          ]),
        ),
      ),
    );
  }
}

/* ---------------------------------------------------------------- calendar --- */

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

function calRange() {
  const { year, month } = state.calMonth;
  const first = new Date(Date.UTC(year, month, 1));
  const last = new Date(Date.UTC(year, month + 1, 0));

  // Pad to whole Monday-start weeks so the grid is always rectangular.
  const leading = (first.getUTCDay() + 6) % 7;
  const start = new Date(first);
  start.setUTCDate(start.getUTCDate() - leading);

  const trailing = 6 - ((last.getUTCDay() + 6) % 7);
  const end = new Date(last);
  end.setUTCDate(end.getUTCDate() + trailing);

  return { start: start.toISOString().slice(0, 10), end: end.toISOString().slice(0, 10), first, last };
}

async function loadCalendar() {
  if (!state.calMonth) {
    const now = new Date();
    state.calMonth = { year: now.getFullYear(), month: now.getMonth() };
  }
  const { start, end } = calRange();
  state.calEntries = await api(`/api/calendar?from=${start}&to=${end}`);
  renderCalendar();
}

function entryDot(entry) {
  return entry.kind === 'order_date' ? 'dot-order' : ROLE_DOT[entry.role] || 'dot-main';
}

function entryLabel(entry) {
  return entry.kind === 'order_date'
    ? `${entry.project_number} order date`
    : `${entry.project_number} ${entry.title}`;
}

function renderCalendar() {
  const { year, month } = state.calMonth;
  $('#cal-title').textContent = `${MONTH_NAMES[month]} ${year}`;

  const grid = clear($('#cal-grid'));
  for (const dow of ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']) {
    grid.append(el('div', { class: 'cal-dow', text: dow }));
  }

  const byDate = new Map();
  for (const entry of state.calEntries) {
    if (!byDate.has(entry.date)) byDate.set(entry.date, []);
    byDate.get(entry.date).push(entry);
  }

  const { start, end } = calRange();
  const today = todayISO();

  for (let iso = start; iso <= end; iso = addDaysISO(iso, 1)) {
    const inMonth = Number(iso.slice(5, 7)) === month + 1;
    const entries = byDate.get(iso) || [];

    const cell = el('div', {
      class: `cal-cell${inMonth ? '' : ' is-muted'}${iso === today ? ' is-today' : ''}`,
    });
    cell.append(el('div', { class: 'cal-daynum', text: String(Number(iso.slice(8, 10))) }));

    for (const entry of entries.slice(0, 3)) {
      cell.append(
        el(
          'button',
          {
            class: 'cal-event',
            type: 'button',
            title: `${entryLabel(entry)} - ${entry.project_name}`,
            onclick: () => openDrawer(entry.project_id, entry.kind === 'reminder' ? 'reminders' : 'details'),
          },
          [el('i', { class: `dot ${entryDot(entry)}` }), el('span', { text: entryLabel(entry) })],
        ),
      );
    }
    if (entries.length > 3) {
      cell.append(el('div', { class: 'cal-more', text: `+${entries.length - 3} more` }));
    }

    grid.append(cell);
  }

  const agenda = clear($('#agenda'));
  const upcoming = state.calEntries.filter((e) => e.date >= today).slice(0, 20);

  if (upcoming.length === 0) {
    agenda.append(
      el('li', {}, el('span', { class: 'muted', text: 'Nothing scheduled in this month.' })),
    );
    return;
  }

  for (const entry of upcoming) {
    const actions = [];
    if (entry.kind === 'reminder') {
      actions.push(
        el('button', {
          class: 'btn btn-sm',
          type: 'button',
          text: 'Draft now',
          disabled: !entry.has_email,
          title: entry.has_email ? '' : 'No email address saved for this contact',
          onclick: guard(async () => {
            await api(`/api/reminders/${entry.id}/run`, { method: 'POST' });
            toast('Draft created', 'success');
            await refreshAll();
          }),
        }),
      );
    }
    actions.push(
      el('button', {
        class: 'btn btn-sm',
        type: 'button',
        text: 'Open project',
        onclick: () => openDrawer(entry.project_id, entry.kind === 'reminder' ? 'reminders' : 'details'),
      }),
    );

    agenda.append(
      el('li', {}, [
        el('span', { class: 'agenda-date', text: fmtDate(entry.date) }),
        el('i', { class: `dot ${entryDot(entry)}` }),
        el('div', { class: 'agenda-main' }, [
          el('span', { class: 'agenda-title', text: `${entry.project_number} — ${entry.project_name}` }),
          el('span', {
            class: 'cell-sub',
            text:
              entry.kind === 'order_date'
                ? `Estimated order date · ${relativeDueLabel(entry.date)}`
                : `${entry.title} · ${roleLabel(entry.role)}${entry.company ? ` (${entry.company})` : ''} · ${relativeDueLabel(entry.date)}`,
          }),
        ]),
        el('div', { class: 'card-actions' }, actions),
      ]),
    );
  }
}

$('#cal-prev').addEventListener(
  'click',
  guard(() => {
    const { year, month } = state.calMonth;
    state.calMonth = month === 0 ? { year: year - 1, month: 11 } : { year, month: month - 1 };
    return loadCalendar();
  }),
);

$('#cal-next').addEventListener(
  'click',
  guard(() => {
    const { year, month } = state.calMonth;
    state.calMonth = month === 11 ? { year: year + 1, month: 0 } : { year, month: month + 1 };
    return loadCalendar();
  }),
);

$('#cal-today').addEventListener(
  'click',
  guard(() => {
    const now = new Date();
    state.calMonth = { year: now.getFullYear(), month: now.getMonth() };
    return loadCalendar();
  }),
);

/* ------------------------------------------------------------------ drafts --- */

function mailtoHref(draft) {
  const params = new URLSearchParams({ subject: draft.subject, body: draft.body });
  // URLSearchParams encodes spaces as "+", which mail clients show literally.
  return `mailto:${encodeURIComponent(draft.to_email)}?${params.toString().replace(/\+/g, '%20')}`;
}

async function loadDrafts() {
  state.drafts = await api(`/api/drafts?status=${encodeURIComponent(state.draftFilter)}`);
  renderDrafts();
}

function renderDrafts() {
  const host = clear($('#drafts-list'));

  if (state.drafts.length === 0) {
    host.append(
      el('p', {
        class: 'empty',
        text:
          state.draftFilter === 'draft'
            ? 'No drafts waiting. Reminders will add them here when they come due.'
            : 'Nothing to show.',
      }),
    );
    return;
  }

  for (const draft of state.drafts) {
    const expanded = state.expandedDraft === draft.id;

    const head = el(
      'div',
      {
        class: 'draft-head',
        onclick: () => {
          state.expandedDraft = expanded ? null : draft.id;
          renderDrafts();
        },
      },
      [
        el('i', { class: `dot ${ROLE_DOT[draft.role] || 'dot-main'}` }),
        el('div', { class: 'draft-subject' }, [
          draft.subject,
          el('span', {
            class: 'cell-sub',
            text: `${draft.project_number} — ${draft.project_name}${draft.due_date ? ` · due ${fmtDate(draft.due_date)}` : ''}`,
          }),
        ]),
        el('span', { class: 'draft-to', text: draft.to_email }),
        el('span', {
          class: statusClass(draft.status === 'draft' ? 'Lead' : draft.status === 'sent' ? 'Order Placed' : 'Lost'),
          text: draft.status === 'draft' ? 'Waiting' : draft.status === 'sent' ? 'Sent' : 'Dismissed',
        }),
      ],
    );

    const card = el('article', { class: 'draft' }, head);

    if (expanded) {
      const to = el('input', { type: 'email', value: draft.to_email, maxlength: '254' });
      const subject = el('input', { value: draft.subject, maxlength: '500' });
      const body = el('textarea', { rows: '14', maxlength: '40000' });
      body.value = draft.body;

      const saveEdits = async () => {
        const updated = await api(`/api/drafts/${draft.id}`, {
          method: 'PATCH',
          body: { to_email: to.value, subject: subject.value, body: body.value },
        });
        Object.assign(draft, updated);
        return updated;
      };

      const actions = [
        el('button', {
          class: 'btn btn-primary btn-sm',
          type: 'button',
          text: 'Open in email program',
          onclick: guard(async () => {
            const updated = await saveEdits();
            window.location.href = mailtoHref(updated);
          }),
        }),
        el('button', {
          class: 'btn btn-sm',
          type: 'button',
          text: 'Download .eml',
          onclick: guard(async () => {
            await saveEdits();
            window.location.href = `/api/drafts/${draft.id}/eml`;
          }),
        }),
        el('button', {
          class: 'btn btn-sm',
          type: 'button',
          text: 'Save changes',
          onclick: guard(async () => {
            await saveEdits();
            toast('Draft saved', 'success');
          }),
        }),
        el('div', { class: 'toolbar-spacer' }),
      ];

      if (draft.status === 'draft') {
        actions.push(
          el('button', {
            class: 'btn btn-sm',
            type: 'button',
            text: 'Mark as sent',
            onclick: guard(async () => {
              await saveEdits();
              await api(`/api/drafts/${draft.id}`, { method: 'PATCH', body: { status: 'sent' } });
              toast('Marked as sent', 'success');
              state.expandedDraft = null;
              await refreshAll();
            }),
          }),
          el('button', {
            class: 'btn btn-sm',
            type: 'button',
            text: 'Dismiss',
            onclick: guard(async () => {
              await api(`/api/drafts/${draft.id}`, { method: 'PATCH', body: { status: 'dismissed' } });
              toast('Draft dismissed');
              state.expandedDraft = null;
              await refreshAll();
            }),
          }),
        );
      }

      actions.push(
        el('button', {
          class: 'btn btn-sm',
          type: 'button',
          text: 'Open project',
          onclick: () => openDrawer(draft.project_id, 'reminders'),
        }),
      );

      card.append(
        el('div', { class: 'draft-body' }, [
          el('label', { text: 'To' }, to),
          el('label', { text: 'Subject' }, subject),
          el('label', { text: 'Message' }, body),
          el('div', { class: 'draft-actions' }, actions),
          el('p', {
            class: 'card-meta',
            style: 'margin-top:10px',
            text: `Created ${fmtDateTime(draft.created_at)}${draft.sent_at ? ` · sent ${fmtDateTime(draft.sent_at)}` : ''}`,
          }),
        ]),
      );
    }

    host.append(card);
  }
}

$('#draft-filter').addEventListener(
  'change',
  guard((event) => {
    state.draftFilter = event.target.value;
    state.expandedDraft = null;
    return loadDrafts();
  }),
);

const runScheduler = guard(async () => {
  const result = await api('/api/scheduler/run', { method: 'POST' });
  toast(
    result.created > 0
      ? `${result.created} draft${result.created === 1 ? '' : 's'} created`
      : 'Nothing due right now',
    result.created > 0 ? 'success' : '',
  );
  await refreshAll();
});

$('#run-scheduler-btn').addEventListener('click', runScheduler);
$('#run-scheduler-btn-2').addEventListener('click', runScheduler);

/* ----------------------------------------------------------------- dialogs --- */

/* -- confirm --------------------------------------------------------------- */

function confirmDialog(title, message) {
  const dialog = $('#confirm-dialog');
  $('#confirm-title').textContent = title;
  $('#confirm-message').textContent = message;

  return new Promise((resolve) => {
    const finish = (answer) => {
      dialog.close();
      resolve(answer);
    };
    const onClick = (event) => {
      const choice = event.target.dataset.confirm;
      if (choice) {
        dialog.removeEventListener('click', onClick);
        finish(choice === 'yes');
      }
    };
    dialog.addEventListener('click', onClick);
    dialog.addEventListener(
      'close',
      () => {
        dialog.removeEventListener('click', onClick);
        resolve(false);
      },
      { once: true },
    );
    dialog.showModal();
  });
}

/* -- project --------------------------------------------------------------- */

let editingProjectId = null;

function buildDialogContacts(project = null) {
  const host = clear($('#dialog-contacts'));

  for (const { key, label } of state.config.roles) {
    const contact = project?.contacts?.[key] || {};
    host.append(
      el('div', { class: 'contact-group' }, [
        el('div', { class: 'contact-group-name' }, [el('i', { class: `dot ${ROLE_DOT[key]}` }), label]),
        el('div', { class: 'contact-fields' }, [
          el('label', { text: 'Company' }, el('input', { name: `${key}__company`, value: contact.company || '', maxlength: '200' })),
          el('label', { text: 'Contact name' }, el('input', { name: `${key}__contact_name`, value: contact.contact_name || '', maxlength: '160' })),
          el('label', { text: 'Email' }, el('input', { name: `${key}__email`, type: 'email', value: contact.email || '', maxlength: '254', placeholder: 'name@company.co.uk' })),
          el('label', { text: 'Phone' }, el('input', { name: `${key}__phone`, type: 'tel', value: contact.phone || '', maxlength: '60' })),
        ]),
      ]),
    );
  }
}

function openProjectDialog(project = null) {
  editingProjectId = project?.id || null;
  const form = $('#project-form');
  form.reset();

  $('#project-dialog-title').textContent = project ? 'Edit project' : 'New project';

  const statusSelect = clear($('#project-status-select'));
  const statuses = [...new Set([...state.config.statuses, ...(project ? [project.status] : [])])];
  for (const status of statuses) {
    statusSelect.append(el('option', { value: status, text: status }));
  }

  form.elements.project_number.value = project?.project_number || '';
  form.elements.project_name.value = project?.project_name || '';
  form.elements.project_manager.value = project?.project_manager || '';
  form.elements.estimated_value.value = project?.estimated_value ?? '';
  form.elements.estimated_order_date.value = project?.estimated_order_date || '';
  statusSelect.value = project?.status || state.config.statuses[0];

  buildDialogContacts(project);
  $('#project-form-error').hidden = true;
  $('#project-dialog').showModal();
}

$('#new-project-btn').addEventListener('click', () => openProjectDialog(null));

$('#project-form').addEventListener(
  'submit',
  guard(async (event) => {
    event.preventDefault();
    const form = event.target;
    const error = $('#project-form-error');
    error.hidden = true;

    const contacts = {};
    for (const { key } of state.config.roles) {
      contacts[key] = {
        company: form.elements[`${key}__company`].value,
        contact_name: form.elements[`${key}__contact_name`].value,
        email: form.elements[`${key}__email`].value,
        phone: form.elements[`${key}__phone`].value,
      };
    }

    const payload = {
      project_number: form.elements.project_number.value,
      project_name: form.elements.project_name.value,
      project_manager: form.elements.project_manager.value,
      estimated_value: form.elements.estimated_value.value,
      estimated_order_date: form.elements.estimated_order_date.value,
      status: form.elements.status.value,
    };

    try {
      let projectId = editingProjectId;
      if (projectId) {
        await api(`/api/projects/${projectId}`, { method: 'PATCH', body: payload });
        for (const [role, contact] of Object.entries(contacts)) {
          await api(`/api/projects/${projectId}/contacts/${role}`, { method: 'PUT', body: contact });
        }
      } else {
        const created = await api('/api/projects', { method: 'POST', body: { ...payload, contacts } });
        projectId = created.id;
      }

      $('#project-dialog').close();
      toast(editingProjectId ? 'Project updated' : 'Project created', 'success');
      await refreshAll();
      await openDrawer(projectId, editingProjectId ? state.drawerPane : 'contacts');
    } catch (err) {
      error.textContent = err.message;
      error.hidden = false;
    }
  }),
);

/* -- reminder -------------------------------------------------------------- */

let editingReminderId = null;
let lastFocusedTemplateField = null;

function openReminderDialog(reminder = null, role = null) {
  editingReminderId = reminder?.id || null;
  const form = $('#reminder-form');
  form.reset();

  $('#reminder-dialog-title').textContent = reminder ? 'Edit reminder' : 'New reminder';

  const roleSelect = clear($('#reminder-role'));
  for (const r of state.config.roles) roleSelect.append(el('option', { value: r.key, text: r.label }));

  const freqSelect = clear($('#reminder-frequency'));
  for (const f of state.config.frequencies) freqSelect.append(el('option', { value: f.key, text: f.label }));

  const presetSelect = clear($('#preset-select'));
  presetSelect.append(el('option', { value: '', text: reminder ? 'Keep current wording' : 'Choose a template...' }));
  for (const preset of state.config.presets) {
    presetSelect.append(el('option', { value: preset.id, text: preset.title }));
  }

  if (reminder) {
    roleSelect.value = reminder.role;
    freqSelect.value = reminder.frequency;
    form.elements.title.value = reminder.title;
    form.elements.subject.value = reminder.subject;
    form.elements.body.value = reminder.body;
    form.elements.next_due.value = reminder.next_due;
    form.elements.interval_days.value = reminder.interval_days || '';
    form.elements.active.checked = Boolean(reminder.active);
  } else {
    roleSelect.value = role || 'main_contractor';
    freqSelect.value = 'monthly';
    form.elements.next_due.value = addDaysISO(todayISO(), 1);
    form.elements.active.checked = true;

    // Pre-load the template that matches the role the user clicked from, which
    // for the main contractor is the tiling-contractor chase.
    const preset =
      state.config.presets.find((p) => p.role === roleSelect.value) || state.config.presets[0];
    if (preset) {
      presetSelect.value = preset.id;
      applyPreset(preset);
    }
  }

  syncIntervalField();
  renderPlaceholders();
  $('#reminder-form-error').hidden = true;
  $('#reminder-dialog').showModal();
}

function applyPreset(preset) {
  const form = $('#reminder-form');
  form.elements.title.value = preset.title;
  form.elements.subject.value = preset.subject;
  form.elements.body.value = preset.body;
  form.elements.role.value = preset.role;
  form.elements.frequency.value = preset.frequency;
  syncIntervalField();
}

function syncIntervalField() {
  const isCustom = $('#reminder-frequency').value === 'custom_days';
  $('#interval-field').hidden = !isCustom;
  const input = $('#reminder-form').elements.interval_days;
  input.required = isCustom;
  if (isCustom && !input.value) input.value = '30';
}

function renderPlaceholders() {
  const host = clear($('#placeholder-list'));
  for (const name of state.config.placeholders) {
    host.append(
      el('button', {
        type: 'button',
        text: `{{${name}}}`,
        onclick: () => insertPlaceholder(`{{${name}}}`),
      }),
    );
  }
}

function insertPlaceholder(token) {
  const form = $('#reminder-form');
  const field = lastFocusedTemplateField || form.elements.body;
  const start = field.selectionStart ?? field.value.length;
  const end = field.selectionEnd ?? field.value.length;
  field.value = field.value.slice(0, start) + token + field.value.slice(end);
  field.focus();
  field.setSelectionRange(start + token.length, start + token.length);
}

for (const name of ['subject', 'body']) {
  $('#reminder-form').elements[name].addEventListener('focus', (event) => {
    lastFocusedTemplateField = event.target;
  });
}

$('#preset-select').addEventListener('change', (event) => {
  const preset = state.config.presets.find((p) => p.id === event.target.value);
  if (preset) applyPreset(preset);
});

$('#reminder-frequency').addEventListener('change', syncIntervalField);

$('#reminder-form').addEventListener(
  'submit',
  guard(async (event) => {
    event.preventDefault();
    const form = event.target;
    const error = $('#reminder-form-error');
    error.hidden = true;

    const payload = {
      role: form.elements.role.value,
      title: form.elements.title.value,
      frequency: form.elements.frequency.value,
      next_due: form.elements.next_due.value,
      subject: form.elements.subject.value,
      body: form.elements.body.value,
      active: form.elements.active.checked,
      interval_days:
        form.elements.frequency.value === 'custom_days' ? form.elements.interval_days.value : null,
    };

    const projectId = state.openProjectId;

    try {
      if (editingReminderId) {
        await api(`/api/reminders/${editingReminderId}`, { method: 'PATCH', body: payload });
      } else {
        await api(`/api/projects/${projectId}/reminders`, { method: 'POST', body: payload });
      }
      $('#reminder-dialog').close();
      toast(editingReminderId ? 'Reminder updated' : 'Reminder created', 'success');
      await refreshAll();
      await openDrawer(projectId, 'reminders');
    } catch (err) {
      error.textContent = err.message;
      error.hidden = false;
    }
  }),
);

// "Cancel" buttons in dialogs.
for (const dialog of $$('dialog')) {
  dialog.addEventListener('click', (event) => {
    if (event.target.hasAttribute('data-close')) dialog.close();
  });
}

/* ------------------------------------------------------------ import/export --- */

$('#export-btn').addEventListener('click', () => {
  const params = new URLSearchParams({
    search: state.filters.search,
    status: state.filters.status,
    manager: state.filters.manager,
    sort: state.filters.sort,
    dir: state.filters.dir,
  });
  window.location.href = `/api/export/projects.csv?${params}`;
});

$('#import-btn').addEventListener('click', () => $('#import-file').click());

$('#import-file').addEventListener(
  'change',
  guard(async (event) => {
    const file = event.target.files[0];
    event.target.value = '';
    if (!file) return;

    const result = await api('/api/import/projects', {
      method: 'POST',
      raw: file,
      headers: { 'content-type': 'text/csv' },
    });

    toast(`${result.created} added, ${result.updated} updated`, 'success');
    if (result.errors?.length) {
      toast(`${result.errors.length} row(s) had problems: ${result.errors[0]}`, 'error');
    }
    await refreshAll();
  }),
);

/* -------------------------------------------------------------- filters/nav --- */

let searchTimer = null;
$('#search').addEventListener('input', (event) => {
  const value = event.target.value;
  clearTimeout(searchTimer);
  searchTimer = setTimeout(
    guard(() => {
      state.filters.search = value;
      return loadProjects();
    }),
    220,
  );
});

$('#filter-status').addEventListener(
  'change',
  guard((event) => {
    state.filters.status = event.target.value;
    return loadProjects();
  }),
);

$('#filter-manager').addEventListener(
  'change',
  guard((event) => {
    state.filters.manager = event.target.value;
    return loadProjects();
  }),
);

$('#projects-table').addEventListener(
  'click',
  guard((event) => {
    const th = event.target.closest('th.sortable');
    if (!th) return undefined;
    const key = th.dataset.sort;
    if (state.filters.sort === key) {
      state.filters.dir = state.filters.dir === 'asc' ? 'desc' : 'asc';
    } else {
      state.filters.sort = key;
      state.filters.dir = 'asc';
    }
    return loadProjects();
  }),
);

function setView(name) {
  state.view = name;
  for (const tab of $$('.tab')) tab.classList.toggle('is-active', tab.dataset.view === name);
  for (const view of ['projects', 'calendar', 'drafts']) {
    $(`#view-${view}`).hidden = view !== name;
  }
  if (name === 'calendar') loadCalendar().catch((err) => toast(err.message, 'error'));
  if (name === 'drafts') loadDrafts().catch((err) => toast(err.message, 'error'));
}

$('.tabs').addEventListener('click', (event) => {
  const tab = event.target.closest('.tab');
  if (tab) setView(tab.dataset.view);
});

/* -------------------------------------------------------------------- boot --- */

async function refreshAll() {
  await Promise.all([
    loadSummary(),
    loadProjects(),
    state.view === 'calendar' ? loadCalendar() : Promise.resolve(),
    state.view === 'drafts' ? loadDrafts() : Promise.resolve(),
  ]);
}

async function boot() {
  state.config = await api('/api/config');
  setupFormatters();

  const statusFilter = clear($('#filter-status'));
  statusFilter.append(el('option', { value: 'all', text: 'All' }));
  for (const status of state.config.statuses) {
    statusFilter.append(el('option', { value: status, text: status }));
  }

  await refreshAll();
}

(async function start() {
  const session = await fetch('/api/session').then((r) => r.json());

  if (session.required && !session.authenticated) {
    showLogin();
    $('#login-password').focus();
    return;
  }

  $('#app').hidden = false;
  $('#logout-btn').hidden = !session.required;

  try {
    await boot();
  } catch (err) {
    toast(err.message, 'error');
  }
})();
