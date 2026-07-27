import { CURRENCY, LOCALE, roleLabel } from './config.js';
import { firstName, str, today } from './util.js';

export function formatMoney(value) {
  if (value === null || value === undefined || value === '') return '';
  const num = Number(value);
  if (!Number.isFinite(num)) return '';
  return new Intl.NumberFormat(LOCALE, {
    style: 'currency',
    currency: CURRENCY,
    maximumFractionDigits: num % 1 === 0 ? 0 : 2,
  }).format(num);
}

export function formatDate(iso) {
  if (!iso) return '';
  const [y, m, d] = String(iso).split('-');
  if (!y || !m || !d) return String(iso);
  return `${d}/${m}/${y}`;
}

/**
 * Every placeholder available to a subject or body template. Kept as a flat
 * string map so rendering can never blow up on a missing nested value — an
 * unknown key renders as an empty string rather than the literal `{{key}}`,
 * which reads better in a half-filled project.
 */
export function buildContext(project, contacts, role, now = new Date()) {
  const byRole = Object.fromEntries((contacts || []).map((c) => [c.role, c]));
  const target = byRole[role] || {};

  return {
    project_number: str(project.project_number),
    project_name: str(project.project_name),
    project_manager: str(project.project_manager),
    status: str(project.status),
    estimated_value: formatMoney(project.estimated_value),
    estimated_order_date: formatDate(project.estimated_order_date) || 'not yet set',
    today: formatDate(today(now)),

    role: roleLabel(role),
    company: str(target.company),
    contact_name: str(target.contact_name),
    contact_first_name: firstName(target.contact_name),
    contact_email: str(target.email),

    specifier: str(byRole.specifier?.company),
    specifier_contact: str(byRole.specifier?.contact_name),
    main_contractor: str(byRole.main_contractor?.company),
    main_contractor_contact: str(byRole.main_contractor?.contact_name),
    tiling_contractor: str(byRole.tiling_contractor?.company) || 'not yet appointed',
    tiling_contractor_contact: str(byRole.tiling_contractor?.contact_name),
  };
}

export const PLACEHOLDERS = [
  'project_number',
  'project_name',
  'project_manager',
  'status',
  'estimated_value',
  'estimated_order_date',
  'today',
  'role',
  'company',
  'contact_name',
  'contact_first_name',
  'contact_email',
  'specifier',
  'main_contractor',
  'tiling_contractor',
];

/** Replaces `{{placeholder}}` tokens. Unknown tokens collapse to nothing. */
export function render(template, context) {
  return String(template ?? '').replace(/\{\{\s*([a-z_]+)\s*\}\}/gi, (_match, key) => {
    const value = context[String(key).toLowerCase()];
    return value === undefined || value === null ? '' : String(value);
  });
}

/**
 * Starting points offered in the "add reminder" dialog. The first one is the
 * monthly "have you appointed a tiling contractor?" chase.
 */
export const TEMPLATE_PRESETS = [
  {
    id: 'tiling_contractor_appointed',
    title: 'Has a tiling contractor been appointed?',
    role: 'main_contractor',
    frequency: 'monthly',
    subject: '{{project_number}} - {{project_name}} | Tiling contractor appointment',
    body: [
      'Hi {{contact_first_name}},',
      '',
      'I hope you are well.',
      '',
      'I am following up on {{project_name}} ({{project_number}}). Could you let me know',
      'whether a tiling contractor has been appointed for this project yet?',
      '',
      'If the tiling package is still open we would welcome the chance to support it -',
      'we can provide samples, specification support and pricing at short notice.',
      '',
      'The estimated order date we hold is {{estimated_order_date}}.',
      '',
      'Many thanks,',
      '{{project_manager}}',
    ].join('\n'),
  },
  {
    id: 'specification_progress',
    title: 'Specification progress check',
    role: 'specifier',
    frequency: 'monthly',
    subject: '{{project_number}} - {{project_name}} | Specification update',
    body: [
      'Hi {{contact_first_name}},',
      '',
      'A quick check-in on {{project_name}} ({{project_number}}).',
      '',
      'Could you let me know where the tiling specification currently stands, and',
      'whether anything has changed on the programme? We hold an estimated order',
      'date of {{estimated_order_date}}.',
      '',
      'If it would help, I am happy to send updated samples or technical data.',
      '',
      'Kind regards,',
      '{{project_manager}}',
    ].join('\n'),
  },
  {
    id: 'programme_and_order_date',
    title: 'Programme and order date check',
    role: 'tiling_contractor',
    frequency: 'monthly',
    subject: '{{project_number}} - {{project_name}} | Programme and order date',
    body: [
      'Hi {{contact_first_name}},',
      '',
      'Hope things are going well on {{project_name}} ({{project_number}}).',
      '',
      'Could you confirm whether the estimated order date of {{estimated_order_date}}',
      'still looks right, and let me know if the programme has moved?',
      '',
      'Happy to hold stock or firm up pricing once you have a clearer date.',
      '',
      'Best regards,',
      '{{project_manager}}',
    ].join('\n'),
  },
  {
    id: 'quarterly_review',
    title: 'Quarterly project review',
    role: 'main_contractor',
    frequency: 'quarterly',
    subject: '{{project_number}} - {{project_name}} | Quarterly review',
    body: [
      'Hi {{contact_first_name}},',
      '',
      'We review our live project list each quarter and {{project_name}}',
      '({{project_number}}) is on ours as {{status}}.',
      '',
      'Could you confirm the project is still progressing, and flag anything that has',
      'changed on scope, programme or the tiling package?',
      '',
      'Kind regards,',
      '{{project_manager}}',
    ].join('\n'),
  },
  {
    id: 'blank',
    title: 'Blank reminder',
    role: 'main_contractor',
    frequency: 'monthly',
    subject: '{{project_number}} - {{project_name}}',
    body: ['Hi {{contact_first_name}},', '', '', '', 'Kind regards,', '{{project_manager}}'].join('\n'),
  },
];
