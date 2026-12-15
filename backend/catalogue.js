/**
 * catalogue.js
 *
 * Questions that need a COMPLETE list ("summarise the amendments for December 2026", "what
 * resources of Dr Chandratre are in your database") cannot be answered from a similarity search,
 * which returns only the handful of passages closest to the question: that is how an answer came
 * to name one amendment out of nine, six books out of eight and eight articles out of a hundred.
 *
 * These questions go to the collection's catalogue instead (embedding/catalogue.py, built from
 * the CLA Online API listing): every record of the period or the author, with the opening
 * passage of each (citable as [Source N]) and the full listing. The Reasoning Agent also has the
 * catalogue as a tool (CLA_Catalogue) for questions this detector does not recognise.
 */

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const MONTH_RE = new RegExp(`\\b(${MONTHS.join('|')}|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)\\.?\\s*,?\\s*(\\d{4})\\b`, 'i');
const UPDATE_WORDS = /\b(amendments?|amended|notifications?|circulars?|updates?|changes?|developments?|issued|notified|press\s+releases?|master\s+directions?|regulatory\s+changes?|what'?s\s+new)\b/i;
const LIST_WORDS = /\b(all|every|list|summari[sz]e|summary|what\s+are\s+the|which|how\s+many|latest|recent)\b/i;
const AUTHOR_RE = /\b(?:by|of|from|authored\s+by|written\s+by)\s+((?:Dr\.?|Mr\.?|Ms\.?|Mrs\.?|Prof\.?|Justice)?\s*(?:[A-Z]\.?\s*){0,3}[A-Z][a-zA-Z'\-]{2,}(?:\s+[A-Z][a-zA-Z'\-]{2,}){0,2})/;
const WORKS_WORDS = /\b(resources?|works?|writings?|articles?|books?|publications?|authored|written|wrote|material)\b/i;
const IN_DB_WORDS = /\b(database|collection|library|cla\s*online|available|have\s+you\s+got|do\s+you\s+have|in\s+your)\b/i;
const BOOK_LIST_RE = /\b(?:which|what|list|how\s+many|all)\b[^.?]{0,40}\bbooks?\b|\bbooks?\b[^.?]{0,30}\b(?:available|in\s+(?:the|your)\s+(?:database|collection|library))/i;
const NOT_AN_AUTHOR = /^(?:the|section|companies|company|sebi|rbi|mca|india|indian|act|regulations?|rules?|law|board|court|nclt|nclat|supreme|high|government|ministry|fema|ibc|chapter|schedule|december|january|february|march|april|may|june|july|august|september|october|november)$/i;

function pad(n) {
  return String(n).padStart(2, '0');
}

function monthRange(monthToken, year) {
  const index = MONTHS.findIndex((m) => m.startsWith(monthToken.toLowerCase().slice(0, 3)));
  if (index === -1) return null;
  const last = new Date(Date.UTC(Number(year), index + 1, 0)).getUTCDate();
  return { date_from: `${year}-${pad(index + 1)}-01`, date_to: `${year}-${pad(index + 1)}-${pad(last)}`, label: `${MONTHS[index][0].toUpperCase()}${MONTHS[index].slice(1)} ${year}` };
}

function relativeRange(question, now = new Date()) {
  const ist = new Date(now.getTime() + 330 * 60000);
  const y = ist.getUTCFullYear();
  const m = ist.getUTCMonth();
  const iso = (d) => d.toISOString().slice(0, 10);
  if (/\bthis\s+month\b|\bcurrent\s+month\b/i.test(question)) {
    return { date_from: `${y}-${pad(m + 1)}-01`, date_to: iso(ist), label: 'this month' };
  }
  if (/\blast\s+month\b|\bprevious\s+month\b/i.test(question)) {
    const start = new Date(Date.UTC(y, m - 1, 1));
    const end = new Date(Date.UTC(y, m, 0));
    return { date_from: iso(start), date_to: iso(end), label: 'last month' };
  }
  const days = question.match(/\b(?:last|past)\s+(\d{1,3})\s+days\b/i);
  if (days) {
    return { date_from: iso(new Date(ist.getTime() - Number(days[1]) * 86400000)), date_to: iso(ist), label: `the last ${days[1]} days` };
  }
  if (/\b(?:this|last|past)\s+week\b/i.test(question)) {
    return { date_from: iso(new Date(ist.getTime() - 7 * 86400000)), date_to: iso(ist), label: 'the last 7 days' };
  }
  if (/\b(?:latest|recent)\s+(?:[\w-]+\s+){0,2}(?:amendments?|notifications?|circulars?|updates?|changes?|developments?)\b/i.test(question)) {
    return { date_from: iso(new Date(ist.getTime() - 30 * 86400000)), date_to: iso(ist), label: 'the last 30 days' };
  }
  return null;
}

/**
 * Recognises a question that needs a complete list. Returns catalogue query params, or null.
 * @returns {null | { kind: 'period'|'author'|'books', params: object, label: string }}
 */
function detectCatalogueIntent(question, now = new Date()) {
  const q = String(question || '').trim();
  if (!q) return null;

  if (UPDATE_WORDS.test(q)) {
    const month = q.match(MONTH_RE);
    const range = month ? monthRange(month[1], month[2]) : relativeRange(q, now);
    if (range && (LIST_WORDS.test(q) || month)) {
      const tables = [];
      if (/\bnotifications?\b/i.test(q)) tables.push('Notifications');
      if (/\bcirculars?\b/i.test(q)) tables.push('Circular');
      return {
        kind: 'period',
        label: range.label,
        params: { tables: tables.length ? tables : ['Notifications', 'Circular'], date_from: range.date_from, date_to: range.date_to, limit: 120 },
      };
    }
  }

  const author = q.match(AUTHOR_RE);
  if (author && WORKS_WORDS.test(q) && (IN_DB_WORDS.test(q) || /\b(?:all|list|which|what)\b/i.test(q))) {
    const name = author[1].replace(/\s+/g, ' ').trim();
    const surname = name.split(' ').filter((w) => w.replace(/\./g, '').length > 2).pop() || '';
    if (surname && !NOT_AN_AUTHOR.test(surname)) {
      const tables = [];
      if (/\barticles?\b/i.test(q)) tables.push('Article');
      if (/\bbooks?\b/i.test(q)) tables.push('Book');
      return { kind: 'author', label: name, params: { author: name, tables, limit: 300 } };
    }
  }

  if (BOOK_LIST_RE.test(q)) {
    return { kind: 'books', label: 'CLA books', params: { tables: ['Book'], limit: 20 } };
  }
  return null;
}

const TABLE_LABEL = { Articles: 'Article', Notifications: 'Notification', Circular: 'Circular', Query: 'Expert query', CaseLaws: 'Case' };

function describeRecord(rec) {
  const parts = [rec.title || '(untitled)'];
  if (rec.author) parts.push(rec.author);
  if (rec.number) parts.push(rec.number);
  if (rec.t === 'Articles' && rec.vol && rec.year) parts.push(`[${rec.year}] ${rec.vol} CLA (Mag.)`);
  else if (rec.date) parts.push(rec.date);
  if (rec.type && rec.t !== 'Articles') parts.push(rec.type);
  if (rec.subject) parts.push(rec.subject);
  return `${TABLE_LABEL[rec.t] || rec.t}: ${parts.join(' | ')}`;
}

/** The complete listing as text for the model (not a source of law; titles and dates only). */
function listingText(result, label) {
  const lines = [];
  const books = result.books || [];
  lines.push(`CATALOGUE (complete list for ${label}; ${result.total} record(s)${books.length ? ` and ${books.length} book(s)` : ''}; catalogue as of ${result.built_at || 'unknown'}):`);
  if (result.by_table && Object.keys(result.by_table).length) {
    lines.push(`By kind: ${Object.entries(result.by_table).map(([t, n]) => `${TABLE_LABEL[t] || t} ${n}`).join(', ')}`);
  }
  books.forEach((b, i) => lines.push(`Book ${i + 1}: ${b.title} | ${b.author} | ${b.edition} edition | ${b.publisher || 'Corporate Law Adviser'} | ISBN ${b.isbn || '-'}`));
  (result.items || []).forEach((rec, i) => lines.push(`${i + 1}. ${describeRecord(rec)}`));
  if (result.total > (result.items || []).length) lines.push(`... and ${result.total - result.items.length} more not listed here.`);
  return lines.join('\n');
}

/**
 * Runs a catalogue query and fetches citable passages for its entries.
 * @param {Function} runAction  (payload) => Promise<results>  (the search worker)
 */
async function runCatalogue(params, label, runAction) {
  const result = await runAction({ action: 'catalogue_query', params });
  const records = (result.items || []).slice(0, 40);
  let passages = [];
  try {
    passages = await runAction({ action: 'catalogue_passages', records, books: result.books || [] });
  } catch (error) {
    console.warn(`[Catalogue] Passages not read: ${error.message}`);
  }
  return { result, passages: Array.isArray(passages) ? passages : [], listing: listingText(result, label) };
}

// Case titles named in a question ("Bentley Stevens v Jones", "Escorts Ltd. vs Union of India").
// Returned as phrases to look up word for word; each is "<party> v <party>" with a shorter
// variant, since books often cite only the first party's surname.
const CASE_EDGE_WORDS = /^(?:give|me|show|find|get|the|this|that|case|cases|judgment|judgement|of|in|on|about|explain|what|is|was|held|decided|ruling|say|says|said|did|does|summarise|summarize|please|tell|discuss|regarding|re|-|–|:)$/i;

const CASE_CONNECTOR = /^(?:of|and|&|the|for|de|da|del|van|von|ltd\.?|pvt\.?|co\.?|inc\.?)$/i;
const CORPORATE_SUFFIX = /^(?:ltd|limited|pvt|private|co|company|inc|corp|corporation|llp|plc)\.?$/i;
const isCapital = (w) => /^[A-Z(]/.test(w);

// The run of party-name words next to "v": capitalised words and connectors when the question
// is capitalised, otherwise the words left after trimming question words.
function partyWords(words, fromEnd) {
  const list = fromEnd ? words.slice().reverse() : words.slice();
  const out = [];
  const anyCapital = list.some(isCapital);
  for (const raw of list) {
    const w = raw.replace(fromEnd ? /^[(]+/ : /[,.;:)?]+$/, '');
    if (!w) break;
    if (anyCapital) {
      if (isCapital(w) || (CASE_CONNECTOR.test(w) && out.length)) out.push(w);
      else break;
    } else {
      if (CASE_EDGE_WORDS.test(w) || /^(?:and|in|under|where|which|when|for|with|still|good|law|held|hold)$/i.test(w)) break;
      out.push(w);
    }
    if (out.length >= 5) break;
  }
  while (out.length && CASE_CONNECTOR.test(out[out.length - 1]) && !CORPORATE_SUFFIX.test(out[out.length - 1])) out.pop();
  return fromEnd ? out.reverse() : out;
}

function detectCaseNames(question) {
  const q = String(question || '').replace(/[“”"]/g, ' ');
  const names = [];
  const re = /((?:[^\s?]+\s+){0,6}?[^\s?]+)\s+(?:v\.?|vs\.?|versus)\s+([^\s?]+(?:\s+[^\s?]+){0,6})/gi;
  let m;
  while ((m = re.exec(q)) !== null) {
    const left = partyWords(m[1].split(/\s+/), true).filter((w) => !CASE_EDGE_WORDS.test(w));
    const right = partyWords(m[2].split(/\s+/), false);
    if (!left.length || !right.length) continue;
    names.push(`${left.join(' ')} v ${right.join(' ')}`);
    const core = left.filter((w) => !CORPORATE_SUFFIX.test(w) && !CASE_CONNECTOR.test(w));
    const rightCore = right.filter((w) => !CORPORATE_SUFFIX.test(w) && !CASE_CONNECTOR.test(w));
    // "Bentley Stevens v Jones" is often cited as "Stevens v Jones": a two-word personal name.
    if (left.length === 2 && core.length === 2 && rightCore.length && !/[()]/.test(left.join(' '))) {
      names.push(`${core[core.length - 1]} v ${rightCore[0]}`);
    }
  }
  return [...new Set(names)].slice(0, 4);
}

module.exports = { detectCatalogueIntent, detectCaseNames, runCatalogue, listingText, monthRange };
