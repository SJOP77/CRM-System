import assert from 'node:assert/strict';
import test from 'node:test';

import { buildEml } from '../src/mail.js';
import { TEMPLATE_PRESETS, buildContext, formatMoney, render } from '../src/templates.js';

const project = {
  project_number: 'P-001',
  project_name: 'Riverside Hotel',
  project_manager: 'John Campbell',
  status: 'Specifying',
  estimated_value: 250000,
  estimated_order_date: '2026-11-02',
};

const contacts = [
  { role: 'specifier', company: 'Fowler Architects', contact_name: 'Priya Shah', email: 'priya@fowler.co.uk' },
  { role: 'main_contractor', company: 'Barr Construction', contact_name: 'Alice Nolan', email: 'alice@barr.co.uk' },
];

test('render fills placeholders and drops unknown ones', () => {
  const context = buildContext(project, contacts, 'main_contractor', new Date('2026-07-27T00:00:00Z'));

  assert.equal(render('Hi {{contact_first_name}}', context), 'Hi Alice');
  assert.equal(render('{{project_number}} - {{project_name}}', context), 'P-001 - Riverside Hotel');
  assert.equal(render('Order: {{estimated_order_date}}', context), 'Order: 02/11/2026');
  assert.equal(render('Today: {{today}}', context), 'Today: 27/07/2026');
  assert.equal(render('PM: {{project_manager}}', context), 'PM: John Campbell');
  assert.equal(render('Spec: {{specifier}}', context), 'Spec: Fowler Architects');
  assert.equal(render('Junk: {{no_such_thing}}', context), 'Junk: ');
});

test('placeholders tolerate whitespace and mixed case', () => {
  const context = buildContext(project, contacts, 'main_contractor');
  assert.equal(render('{{ project_name }}', context), 'Riverside Hotel');
  assert.equal(render('{{PROJECT_NAME}}', context), 'Riverside Hotel');
});

test('an unappointed tiling contractor reads as a sentence, not a blank', () => {
  const context = buildContext(project, contacts, 'main_contractor');
  assert.equal(context.tiling_contractor, 'not yet appointed');

  const withTiler = buildContext(
    project,
    [...contacts, { role: 'tiling_contractor', company: 'Kane Tiling', contact_name: '', email: '' }],
    'main_contractor',
  );
  assert.equal(withTiler.tiling_contractor, 'Kane Tiling');
});

test('a missing order date reads as a sentence, and a missing name falls back politely', () => {
  const context = buildContext(
    { ...project, estimated_order_date: null },
    [{ role: 'main_contractor', company: 'Barr Construction', contact_name: '', email: 'a@b.co.uk' }],
    'main_contractor',
  );
  assert.equal(context.estimated_order_date, 'not yet set');
  assert.equal(context.contact_first_name, 'there');
});

test('the tiling-contractor preset renders into a sensible email', () => {
  const preset = TEMPLATE_PRESETS.find((p) => p.id === 'tiling_contractor_appointed');
  assert.equal(preset.role, 'main_contractor');
  assert.equal(preset.frequency, 'monthly');

  const context = buildContext(project, contacts, 'main_contractor');
  const subject = render(preset.subject, context);
  const body = render(preset.body, context);

  assert.equal(subject, 'P-001 - Riverside Hotel | Tiling contractor appointment');
  assert.ok(body.startsWith('Hi Alice,'));
  assert.match(body, /tiling contractor has been appointed/);
  assert.ok(body.endsWith('John Campbell'));
  assert.ok(!body.includes('{{'), 'no placeholder is left unrendered');
});

test('every preset renders without leaving placeholders behind', () => {
  for (const preset of TEMPLATE_PRESETS) {
    const context = buildContext(project, contacts, preset.role);
    assert.ok(!render(preset.subject, context).includes('{{'), `${preset.id} subject`);
    assert.ok(!render(preset.body, context).includes('{{'), `${preset.id} body`);
  }
});

test('formatMoney shows whole pounds without stray decimals', () => {
  assert.equal(formatMoney(250000).replace(/ /g, ' '), '£250,000');
  assert.equal(formatMoney(1234.5).replace(/ /g, ' '), '£1,234.50');
  assert.equal(formatMoney(null), '');
  assert.equal(formatMoney(''), '');
});

/* ------------------------------------------------------------------- .eml --- */

test('buildEml produces an unsent message with a decodable body', () => {
  const eml = buildEml({
    to_name: 'Alice Nolan',
    to_email: 'alice@barr.co.uk',
    subject: 'P-001 - Riverside Hotel',
    body: 'Hi Alice,\n\nAny news?\n\nJohn',
  });

  const [headers, encodedBody] = eml.split('\r\n\r\n');
  assert.match(headers, /^X-Unsent: 1/m, 'Outlook opens this as an editable draft');
  assert.match(headers, /^To: "Alice Nolan" <alice@barr\.co\.uk>/m);
  assert.match(headers, /^Subject: P-001 - Riverside Hotel/m);
  assert.match(headers, /^Content-Transfer-Encoding: base64/m);

  const decoded = Buffer.from(encodedBody.replace(/\r\n/g, ''), 'base64').toString('utf8');
  assert.equal(decoded, 'Hi Alice,\n\nAny news?\n\nJohn');
});

test('buildEml encodes non-ASCII subjects rather than emitting raw bytes', () => {
  const eml = buildEml({
    to_name: '',
    to_email: 'a@b.co.uk',
    subject: 'Café refurbishment - £250,000',
    body: 'Body',
  });

  const headerBlock = eml.split('\r\n\r\n')[0];
  const subjectLine = headerBlock.split('\r\n').find((line) => line.startsWith('Subject:'));
  assert.match(subjectLine, /^Subject: =\?UTF-8\?B\?/);

  const encoded = subjectLine.replace('Subject: =?UTF-8?B?', '').replace('?=', '');
  assert.equal(Buffer.from(encoded, 'base64').toString('utf8'), 'Café refurbishment - £250,000');
});
