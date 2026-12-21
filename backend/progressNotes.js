/**
 * progressNotes.js
 *
 * While an answer is being prepared, the chat shows status lines that match the question
 * ("Looking at Section 62 of the Companies Act 2013…", "Reviewing the commentary on Section 62…")
 * instead of generic ones ("Thinking…"). They come from what the research is actually doing: the
 * provisions the question names, then the passages being read.
 *
 * Pure functions, so they can be unit-tested.
 */

const { isBookResult, provisionOf, cleanBookTitle, repairLostCharacters } = require('./citations');

const MAX_TITLE = 72;
const MAX_NOTES_PER_UPDATE = 4;

function clean(text) {
  return repairLostCharacters(String(text || '')).replace(/\s+/g, ' ').trim();
}

function shorten(text, max = MAX_TITLE) {
  const t = clean(text);
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), 20)).replace(/[,;:\s]+$/, '')}…`;
}

const SMALL_WORDS = new Set(['a', 'an', 'and', 'as', 'at', 'by', 'for', 'in', 'of', 'on', 'or', 'the', 'to', 'v', 'vs', 'with']);
const ACRONYM = /^(?:SEBI|RBI|FEMA|ICDR|LODR|SAST|PIT|NCLT|NCLAT|MCA|ROC|IBC|LLP|CSR|ESOP|NBFC|FDI|ODI|ECB|DIN|KYC|GST|IEPF|CIRP|AIF|REIT|INVIT|II|III|IV|VI|VII|VIII|IX|X|XI|XII|XIII)$/;

/** An ALL-CAPS name in title case ("COMPANIES (SHARE CAPITAL) RULES" → "Companies (Share Capital) Rules"). */
function titleCase(name) {
  const t = clean(name);
  const letters = t.replace(/[^\p{L}]/gu, '');
  if (!letters || letters !== letters.toUpperCase()) return t;
  let first = true;
  return t.replace(/\p{L}[\p{L}'’]*/gu, (word) => {
    const lower = word.toLowerCase();
    const out = ACRONYM.test(word) ? word
      : (!first && SMALL_WORDS.has(lower)) ? lower
      : lower[0].toUpperCase() + lower.slice(1);
    first = false;
    return out;
  });
}

/** Which kind of instrument a provision belongs to: "Section 62" → act, "Rule 14" → rules. */
function provisionKind(provision) {
  if (/^rule\b/i.test(provision)) return /\brules?\b/i;
  if (/^regulation\b/i.test(provision)) return /\bregulations?\b/i;
  if (/^(?:section|schedule)\b/i.test(provision)) return /\b(?:act|code)\b/i;
  return null;
}

/** "Companies Act, 2013" → "the Companies Act, 2013"; a name already starting with "the" is kept. */
function withThe(name) {
  const t = clean(name);
  return /^the\s/i.test(t) ? t : `the ${t}`;
}

/** Provisions named in text: ["Section 62", "Rule 14"] (first seen first). */
function provisionsIn(text) {
  const found = [];
  const re = /\b(section|sec\.|rule|regulation|reg\.|article|schedule)\s+(\d{1,3}[A-Z]{0,3}(?:\(\w{1,4}\))*)/gi;
  let m;
  while ((m = re.exec(String(text || ''))) !== null) {
    const word = /^sec/i.test(m[1]) ? 'Section' : /^reg/i.test(m[1]) ? 'Regulation' : `${m[1][0].toUpperCase()}${m[1].slice(1).toLowerCase()}`;
    const label = `${word} ${m[2]}`;
    if (!found.some((f) => f.toLowerCase() === label.toLowerCase())) found.push(label);
  }
  return found;
}

/** The instruments named by the query expansion ("Companies Act, 2013; SEBI (ICDR) Regulations, 2018"). */
function instrumentsOf(expansion) {
  return String((expansion && (expansion.primaryAct || expansion.actFilter)) || '')
    .split(/\s*(?:;|\||\n)\s*/)
    .map(clean)
    .filter((name) => name && !/^none$/i.test(name))
    .slice(0, 3);
}

/** Status lines before anything is read: the provisions and instruments the question is about. */
function notesFromQuestion(question, expansion = {}) {
  const notes = [];
  const instruments = instrumentsOf(expansion);
  const provisions = provisionsIn(`${question || ''} ${(expansion && expansion.expandedQuery) || ''}`).slice(0, 2);
  const used = new Set();
  for (const provision of provisions) {
    // Only an instrument of the provision's kind: "Rule 13" is never "of the Companies Act".
    const kind = provisionKind(provision);
    const owner = kind && instruments.find((name) => kind.test(name) && !(/^(?:section|schedule)/i.test(provision) && /\b(?:rules|regulations)\b/i.test(name)));
    if (owner) used.add(owner);
    const verb = /^(?:rule|regulation)/i.test(provision) ? 'Reviewing' : 'Looking at';
    notes.push(`${verb} ${provision}${owner ? ` of ${withThe(titleCase(owner))}` : ''}`);
  }
  for (const name of instruments) {
    if (used.has(name)) continue;
    const verb = /\b(?:rules|regulations)\b/i.test(name) ? 'Reviewing' : 'Looking at';
    notes.push(`${verb} ${withThe(titleCase(name))}`);
  }
  const keywords = Array.isArray(expansion && expansion.keywords) ? expansion.keywords : [];
  // A subject ("rights issue"), never an instrument's name or a provision.
  const topic = keywords.map(clean).find((k) => k.length >= 4 && k.length <= 48
    && !/\b(?:section|rule|regulation|act|rules|regulations|code|circular|notification|guidelines|order)\b|\b(?:19|20)\d{2}\b|[()]/i.test(k));
  // Name every kind of source searched, so the reader sees commentary, procedures and articles are covered.
  const kinds = 'statutes, notifications, circulars, case law, commentaries, procedures, articles and books';
  if (topic) notes.push(`Searching ${kinds} on ${topic.toLowerCase()}`);
  return notes;
}

/**
 * The status line for one passage being read, or null.
 * @param {Object} r        a retrieved passage
 * @param {Object} context  { topProvision: "Section 62" } — what the question is mainly about
 */
function noteForPassage(r, { topProvision = '' } = {}) {
  if (!r) return null;
  const table = String(r.source_table || '');
  if (isBookResult(r)) {
    if (topProvision) return `Reviewing the commentary on ${topProvision}`;
    const book = cleanBookTitle(r.doc_title || r.file_name || '');
    return book ? `Reviewing the commentary in “${shorten(book, 60)}”` : 'Reviewing the commentary';
  }
  if (/legis/i.test(table)) {
    const instrument = titleCase(r.doc_title || r.law_title || '');
    if (!instrument) return null;
    const provision = provisionOf(r);
    const verb = /\b(?:rules|regulations)\b/i.test(instrument) ? 'Reviewing' : 'Looking at';
    return provision ? `${verb} ${provision} of ${withThe(shorten(instrument, 80))}` : `${verb} ${withThe(shorten(instrument, 80))}`;
  }
  const title = titleCase(r.doc_title || r.subject || r.law_title || '');
  if (!title) return null;
  if (/case/i.test(table)) return `Reading the judgment in ${shorten(title, 64)}`;
  if (/notif/i.test(table)) return `Checking the notification “${shorten(title)}”`;
  if (/circ/i.test(table)) return `Checking the circular “${shorten(title)}”`;
  if (/comm/i.test(table)) return `Reviewing the commentary on ${shorten(clean(r.sections || '') || title, 60)}`;
  if (/art/i.test(table)) return `Reading the article “${shorten(title)}”`;
  if (/proc/i.test(table)) return `Checking CLA’s procedure “${shorten(title)}”`;
  if (/query/i.test(table)) return 'Checking related expert queries';
  return null;
}

/**
 * New status lines for passages, most relevant first, never repeating one already shown.
 * @param {Array}  passages
 * @param {Set}    shown      lines already shown for this question (updated)
 * @param {Object} context    { topProvision }
 */
function notesFromPassages(passages, shown, context = {}) {
  const notes = [];
  for (const r of passages || []) {
    const note = noteForPassage(r, context);
    if (!note || shown.has(note)) continue;
    shown.add(note);
    notes.push(note);
    if (notes.length >= MAX_NOTES_PER_UPDATE) break;
  }
  return notes;
}

module.exports = { notesFromQuestion, notesFromPassages, noteForPassage, provisionsIn, titleCase };
