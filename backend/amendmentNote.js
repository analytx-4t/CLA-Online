/**
 * The "last amended" note shown with a cited Act, Rules or Regulations (client, Dec 2026).
 *
 *   "Text as last amended on 20 January 2026"  the consolidated text carries that amendment
 *   "Last amended on 1 July 2026"              the amendment is in the database as its own
 *                                              notification, not yet in the consolidated text
 *
 * The date is the latest amendment in the database: the later of the date recorded in the
 * text's own footnotes and the newest amendment notification of the instrument. The note is
 * written only when that date is within the last two years, and only when the notifications were
 * actually looked up (`latest_amendments`, set by addNewerAmendments): a date that may not be
 * the latest is not shown. The note is built here, never by the model.
 */
const NOTE_YEARS = 2;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** "2026-07-01" from an ISO date or "1st July 2026"; null when it is neither. */
function isoDate(value) {
  const text = String(value || '').trim();
  const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return iso[0];
  const words = text.match(/^(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]+),?\s+(\d{4})/);
  const month = words ? MONTHS.findIndex((m) => m.toLowerCase() === words[2].toLowerCase()) : -1;
  return month < 0 ? null : `${words[3]}-${String(month + 1).padStart(2, '0')}-${words[1].padStart(2, '0')}`;
}

function readableDate(iso) {
  const [year, month, day] = iso.split('-').map(Number);
  return `${day} ${MONTHS[month - 1]} ${year}`;
}

/** The note for the passages of one cited instrument, or null. */
function lastAmendedNote(passages, now = new Date()) {
  const list = (passages || []).filter((p) => p && !p.is_book && /legis/i.test(String(p.source_table || '')));
  if (!list.length || !list.every((p) => Array.isArray(p.latest_amendments))) return null;
  if (list.some((p) => p.currency_status === 'superseded')) return null;
  const inText = list.map((p) => isoDate(p.last_amended)).filter(Boolean).sort().pop() || '';
  const notified = list.flatMap((p) => p.latest_amendments).map((a) => isoDate(a.date_text) || isoDate(a.date)).filter(Boolean).sort().pop() || '';
  const latest = notified > inText ? notified : inText;
  const today = now.toISOString().slice(0, 10);
  const cutoff = `${Number(today.slice(0, 4)) - NOTE_YEARS}${today.slice(4)}`;
  if (!latest || latest < cutoff || latest > today) return null;
  return `${latest === inText ? 'Text as last amended' : 'Last amended'} on ${readableDate(latest)}`;
}

module.exports = { lastAmendedNote, isoDate, readableDate };
