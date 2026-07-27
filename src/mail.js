import { safeFilename, str } from './util.js';

const CRLF = '\r\n';

/** RFC 2047 encoded-word, needed for any header that is not plain ASCII. */
function encodeHeader(value) {
  const text = str(value, { max: 990, trim: false });
  // eslint-disable-next-line no-control-regex
  if (/^[\x20-\x7e]*$/.test(text)) return text;
  return `=?UTF-8?B?${Buffer.from(text, 'utf8').toString('base64')}?=`;
}

function wrap76(base64) {
  return (base64.match(/.{1,76}/g) || []).join(CRLF);
}

function addressHeader(name, email) {
  const address = str(email);
  if (!address) return '';
  const display = str(name);
  return display ? `${encodeHeader(`"${display.replace(/"/g, '')}"`)} <${address}>` : address;
}

/**
 * Builds an RFC 5322 message for a draft.
 *
 * `X-Unsent: 1` is what makes Outlook open the file as an editable unsent message
 * rather than an already-received one; Apple Mail and Thunderbird treat it as a
 * draft too. The body is base64 so UTF-8 survives regardless of the mail client.
 */
export function buildEml(draft, { from = '', date = new Date() } = {}) {
  const headers = [
    'X-Unsent: 1',
    `Date: ${date.toUTCString().replace('GMT', '+0000')}`,
    `To: ${addressHeader(draft.to_name, draft.to_email)}`,
  ];

  const fromHeader = str(from);
  if (fromHeader) headers.push(`From: ${fromHeader}`);

  headers.push(
    `Subject: ${encodeHeader(draft.subject)}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
  );

  const body = wrap76(Buffer.from(String(draft.body ?? ''), 'utf8').toString('base64'));
  return `${headers.join(CRLF)}${CRLF}${CRLF}${body}${CRLF}`;
}

/** A filename that tells you which project the draft belongs to at a glance. */
export function emlFilename(draft, project) {
  const parts = [project?.project_number, project?.project_name, draft.due_date]
    .map((p) => str(p))
    .filter(Boolean)
    .join(' - ');
  return `${safeFilename(parts || `draft-${draft.id}`, `draft-${draft.id}`)}.eml`;
}
