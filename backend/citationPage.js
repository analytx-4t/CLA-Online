/**
 * citationPage.js
 *
 * The page a reader sees when they open a cited source (beside the answer, or in its own tab).
 *
 * The source's name and details sit at the top (case name, citation, court, bench, date; author
 * for articles), then the WHOLE text of the record from top to bottom, with the words the answer
 * relies on highlighted (highlightSpans.js finds them) and the page opened at the first of them.
 * The reader can step from one highlighted passage to the next. Amendment footnote numbers in
 * the text link to their footnotes, as they do on CLA Online. A case law whose index holds only
 * the headnote is shown with the full judgment from the CLA Online API (withFullText).
 * Judgments are set out as numbered paragraphs. (A book passage opened here, which only happens
 * for old links, shows just the highlighted paragraphs.)
 *
 * The stored chunks of a record overlap and are cut mid-word, so the record's text is rebuilt
 * first and split into real paragraphs (for an Act: sections, sub-sections and provisos).
 */

const { repairLostCharacters, sourceTypeLabel, cleanBookTitle, supportTokens, supportScore } = require('./citations');
const { lexicalSpans, claimsFrom } = require('./highlightSpans');
const { withCommentaryText } = require('./commentaryTexts');

function escapeHTML(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function collapse(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function formatDate(value) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  if (date.getFullYear() <= 1900) return null; // the database's placeholder for an unknown date
  return date.toLocaleDateString('en-GB', { year: 'numeric', month: 'long', day: 'numeric' });
}

const COURTS = {
  sc: 'Supreme Court of India', bom: 'Bombay High Court', del: 'Delhi High Court', cal: 'Calcutta High Court',
  mad: 'Madras High Court', kar: 'Karnataka High Court', guj: 'Gujarat High Court', all: 'Allahabad High Court',
  'p&h': 'Punjab & Haryana High Court', ker: 'Kerala High Court', raj: 'Rajasthan High Court', ap: 'Andhra Pradesh High Court',
  mp: 'Madhya Pradesh High Court', ori: 'Orissa High Court', pat: 'Patna High Court', gau: 'Gauhati High Court',
  'j&k': 'Jammu & Kashmir High Court', hp: 'Himachal Pradesh High Court', tel: 'Telangana High Court', uttarakhand: 'Uttarakhand High Court',
  nclat: 'National Company Law Appellate Tribunal', nclt: 'National Company Law Tribunal', sat: 'Securities Appellate Tribunal',
  clb: 'Company Law Board', cci: 'Competition Commission of India', compat: 'Competition Appellate Tribunal',
  ch: 'Chancery Division (England)', hl: 'House of Lords', pc: 'Privy Council', ca: 'Court of Appeal (England)',
};

function courtName(court) {
  const raw = collapse(String(court || '').replace(/[()]/g, ''));
  if (!raw) return null;
  const key = raw.toLowerCase().replace(/\.$/, '').replace(/\s*-\s*\w+$/, '');
  return COURTS[key] || raw;
}

function titleCaseName(name) {
  const clean = collapse(name);
  if (!clean || clean !== clean.toUpperCase()) return clean;
  return clean.toLowerCase().replace(/(^|[\s.'-])(\p{L})/gu, (_, sep, letter) => sep + letter.toUpperCase());
}

// ---------------------------------------------------------------------------
// The record's text, rebuilt from its chunks
// ---------------------------------------------------------------------------

// Words printed letter by letter in some records ("t h e").
const SPACED_WORDS = new Set(['the', 'and', 'that', 'this', 'which', 'with', 'for', 'from', 'was', 'has', 'not', 'its', 'are', 'any', 'such', 'shall', 'bank', 'court']);
function fixSpacedLetters(text) {
  return text.replace(/(?<![\p{L}(])((?:\p{Ll} ){2,6}\p{Ll})(?![\p{L})])/gu, (match) => {
    const word = match.replace(/ /g, '');
    return SPACED_WORDS.has(word) ? word : match;
  });
}

function splitCitationFromName(text) {
  return text.replace(/(\[\d{4}\]\s+\d+\s+[A-Z]{2,6}(?:\s+\(Mag\.\))?\s+\d+)(?=[A-Z][a-z])/g, '$1\n');
}

function cleanChunkText(text) {
  // A journal citation run into the author's name: "[2015] 125 CLA (Mag.) 59Nikhil" → new line.
  return splitCitationFromName(fixSpacedLetters(repairLostCharacters(String(text || '')).replace(/\r\n?/g, '\n').replace(/[ \t ]+/g, ' ')));
}

/**
 * One string for the record, with the [start, end) range of each chunk in it.
 * A chunk whose overlap with the one before was removed continues it exactly (even mid-word).
 */
function joinChunks(chunks, { reflow = false } = {}) {
  let text = '';
  const ranges = [];
  chunks.forEach((chunk, position) => {
    let piece = cleanChunkText(chunk.text != null ? chunk.text : chunk.full_text);
    if (reflow) piece = piece.replace(/-\n(?=\p{Ll})/gu, '').replace(/[ \t]*\n(?!\s*\n)[ \t]*/g, ' ');
    if (position > 0 && text) {
      const continues = chunk.full_text != null && chunk.text != null && chunk.text !== chunk.full_text;
      const previous = chunks[position - 1];
      const samePage = !reflow || previous.page === chunk.page;
      let separator = '\n';
      if (!samePage) separator = '\n\n';
      else if (continues) separator = '';
      else if (/\b\d{1,3}[A-Z]{0,3}\.$/.test(text)) separator = ' '; // "141." then the section's heading
      else if (/\p{L}$/u.test(text) && /^\p{Ll}/u.test(piece)) separator = ' ';
      text += separator;
    }
    const start = text.length;
    text += piece;
    ranges.push({ start, end: text.length });
  });
  return { text, ranges };
}

// ---------------------------------------------------------------------------
// Paragraphs
// ---------------------------------------------------------------------------

const ACT_WORDS = '(?:Act|Code|Rules|Regulations|Ordinance|Constitution(?: of India)?|Directions?|Scheme)';
// "Negotiable Instruments Act, 1881 – Section 138 – ..." opens the catchwords of a headnote.
const CATCHWORDS_START = new RegExp(`^[A-Z][A-Za-z&'’(),. ]{2,140}?\\b${ACT_WORDS}\\b,?\\s*(?:\\d{4})?\\s*(?:\\([^)]{1,40}\\)\\s*)?[—–-]\\s*(?:Sections?|Ss?\\.|Rules?|Regulations?|Reg\\.|Articles?|Arts?\\.|Schedule|Paras?|Chapter|Clauses?|Preamble)\\b`);
const CATCHWORDS_INSIDE = new RegExp(`(?<=[.?!]["”’)]?\\s+)(?=[A-Z][A-Za-z&'’(),. ]{2,140}?\\b${ACT_WORDS}\\b,?\\s*(?:\\d{4})?\\s*(?:\\([^)]{1,40}\\)\\s*)?[—–-]\\s*(?:Sections?|Ss?\\.|Rules?|Regulations?|Reg\\.|Articles?|Arts?\\.|Schedule|Paras?|Chapter|Clauses?|Preamble)\\b)`, 'g');
// "... Held, yes [Paras 14 - 16]." followed by a new sentence: the next headnote starts.
const AFTER_HELD = /(?<=\bHeld\b[^\[\]]{0,240}\[\s*Paras?\b[^\]]{0,40}\]\s*\.?)\s+(?=[A-Z“"(])/g;
const CASE_HEADINGS = /^(SYNOPSIS|Synopsis|COMMENTS?|Comments?|Editorial [Cc]omments?|HEADNOTES?|Headnotes?|JUDGMENT|Judgment|ORDER|Order|FACTS|Facts|Held)\b[:.]?(?=\s+[A-Z“"(]|\s*$)/;
const SECTION_HEAD_INLINE = /(?<=[.:;]\s|^)(?=\d{1,3}[A-Z]{0,4}\.\s+[A-Z][^\n.]{2,180}\n)/gm;
// A section or rule heading run into the text: "... for registration. 3[14. Private placement. 1. For
// the purposes ...". "3[" is the number of an amendment footnote. The heading's title has no
// digits and ends with a full stop (or ":-"), which keeps "1. For the purposes of sub-section (2)"
// from reading as one. Captures: 1 = the heading, 2 = what follows it.
const RUN_IN_HEADING_RE = /(?<=^|[.:;]["”’)\]]?\s+|\]\s*)((?:\d{1,2}\[){0,2}\d{1,3}[A-Z]{0,3}\.\s*(?:\d{1,2}\[)?[A-Z][A-Za-z’'&,()\- ]{2,110}?(?:\.|:-|\.-|:—|\.—))\s+(?=[A-Z(“"]|\d{1,3}\.\s|\d{1,2}\[\(?\d)/g;
// Sub-sections "(2) The application money ...", provisos and explanations start new paragraphs.
const SUBSECTION_INLINE = /(?<=[.:;]["”’)\]]?\s)(?=(?:\d{1,2}\[)?\(\d{1,3}[A-Z]?\)\s+\S)|(?<=[.:;]\s)(?=(?:\d{1,2}\[)?(?:Provided(?: further| also)? that|Explanation\s*[.:\-–—]|Illustrations?\s*[.:\-–—]))/g;
const SECTION_HEADING = /^(\d{1,3}[A-Z]{0,4})\.\s*((?:\d{1,2}\[)?[^\s\d(].{1,200})$/;

/** "3[14. Private placement." → "14. Private placement" (footnote number and closing stop dropped). */
function headingCore(text) {
  return collapse(text).replace(/^(?:\d{1,2}\[)+(?=\d)/, '').replace(/(?:\.|:-|\.-|:—|\.—|:)$/, '').trim();
}

/** The title of a section heading as it is printed: "13[Issue of securities ...:-" → "Issue of securities ...". */
function headingTitle(text) {
  return collapse(text).replace(/^\d{1,2}\[/, '').replace(/\s*(?::-|\.-|:—|\.—|[.:])\s*$/, '').replace(/\]$/, '').trim();
}
// Amendment footnotes ("6. Enforced w.e.f. 01.04.2014 vide Notification …") look like section
// headings but are not.
const AMENDMENT_NOTE = /^\d{1,3}[A-Z]{0,4}\.\s+(?:Enforced|Substituted|Inserted|Omitted|Added|Renumbered|Re-?numbered|Numbered|Amended|Deleted|Subs\.|Ins\.|Words?\b|The words\b|Proviso\b|Clause\b|Sub-section\b)|\bw\.e\.f\.|\bvide\s+(?:Notification|Act|the)\b/i;

function splitPoints(text, kind) {
  const cuts = new Set([0]);
  const add = (re) => { re.lastIndex = 0; let m; while ((m = re.exec(text)) !== null) { cuts.add(m.index); if (m[0] === '') re.lastIndex += 1; } };
  // A line break followed by a lower-case word continues the sentence (a break in the stored text).
  if (kind === 'book') add(/\n\s*\n/g);
  else if (kind === 'commentary') add(/\n/g); // one paragraph per line (commentaryTexts.js)
  else add(/\n(?!\s*\p{Ll})/gu);
  if (kind === 'case') {
    add(CATCHWORDS_INSIDE);
    add(AFTER_HELD);
    add(/(?<=[.?!]["”’)]?\s+)(?=(?:SYNOPSIS|COMMENTS?|Synopsis|Comments)\s+[A-Z])/g);
  }
  if (kind === 'legislation') {
    add(SECTION_HEAD_INLINE);
    add(SUBSECTION_INLINE);
    // A run-in heading is a paragraph of its own: cut before it and after it.
    RUN_IN_HEADING_RE.lastIndex = 0;
    let m;
    while ((m = RUN_IN_HEADING_RE.exec(text)) !== null) {
      if (m[1].split(/\s+/).length > 16) continue;
      cuts.add(m.index);
      cuts.add(m.index + m[1].length);
    }
  }
  return [...cuts].sort((a, b) => a - b);
}

function isGenericHeading(line) {
  return line.length <= 90 && !/[.;:,]$/.test(line) && /[A-Za-z]/.test(line) &&
    (line === line.toUpperCase() || /^(?:chapter|part|schedule|section|rule|regulation|form|table|annexure)\b/i.test(line));
}

/**
 * The paragraphs of the record: [{ start, end, text, kind }] where kind is
 * heading | section | holding | catchwords | para.
 */
function paragraphs(text, kind) {
  const cuts = splitPoints(text, kind);
  const out = [];
  const push = (start, end, para) => {
    const raw = text.slice(start, end);
    const lead = raw.length - raw.trimStart().length;
    const body = collapse(raw);
    if (!body) return;
    out.push({ start: start + lead, end, text: body, kind: para });
  };
  for (let i = 0; i < cuts.length; i += 1) {
    const start = cuts[i];
    const end = i + 1 < cuts.length ? cuts[i + 1] : text.length;
    const body = collapse(text.slice(start, end));
    if (!body) continue;
    if (kind === 'commentary') {
      const note = body.charCodeAt(0) - NOTE_START;
      if (body.startsWith('## ')) push(text.indexOf('## ', start) + 3, end, 'heading');
      else push(start, end, 'para');
      const last = out[out.length - 1];
      if (last && note > 0 && note < MAX_NOTES) {
        last.footnote = String(note);
        last.text = `${note}. ${collapse(last.text.slice(1)).replace(/^\d{1,3}\s*[.)]?\s+/, '')}`;
      }
      continue;
    }
    if (kind === 'case') {
      const heading = body.match(CASE_HEADINGS);
      if (heading && heading[1] !== 'Held') {
        const offset = text.indexOf(heading[1], start);
        push(offset, offset + heading[1].length, 'heading');
        if (body.length > heading[0].length + 1) push(offset + heading[0].length, end, 'para');
        continue;
      }
      if (CATCHWORDS_START.test(body)) { push(start, end, 'catchwords'); continue; }
      push(start, end, 'para');
      continue;
    }
    if (kind === 'legislation' && body.length <= 200 && !AMENDMENT_NOTE.test(body)) {
      const core = headingCore(body);
      const m = core.match(SECTION_HEADING);
      // A heading's title has no digits and no inner sentence; "1. For the purposes of sub-section (2) ..." is text.
      const titleText = m ? headingTitle(m[2]) : '';
      if (m && !/;$/.test(body) && !/\d/.test(titleText) && titleText.split(/\s+/).length <= 16 && !/[.;]\s/.test(titleText)) {
        const heading = out.length;
        push(start, end, 'section');
        if (out[heading]) out[heading].heading = { number: m[1], title: headingTitle(m[2]) };
        continue;
      }
    }
    if (kind !== 'book' && isGenericHeading(body)) { push(start, end, 'heading'); continue; }
    push(start, end, 'para');
  }
  // In a headnote, the short line before the ratio that has no closing full stop is the holding.
  if (kind === 'case') {
    out.forEach((p, i) => {
      const next = out[i + 1];
      if (p.kind === 'para' && p.text.length >= 25 && p.text.length <= 400 && !/[.;:?!”")\]]$/.test(p.text) && next && next.kind !== 'heading') p.kind = 'holding';
    });
  }
  return out;
}

// Footnote numbers inside a text are kept as one private-use character each, so they never read
// as part of a word or a figure: U+E000 + n is the reference, U+E400 + n starts the footnote.
const NOTE_REF = 0xE000;
const NOTE_START = 0xE400;
const MAX_NOTES = 0x3FF;
const NOTE_CHARS = /[\uE000-\uE7FF]/g;

/** The words of a paragraph without its footnote numbers, same length (highlight ranges still fit). */
function wordsOf(text) {
  return String(text || '').replace(NOTE_CHARS, ' ');
}

/**
 * Articles, circulars and similar texts lost their footnote links when they were exported: the
 * number is glued to the word it follows ("stakeholders.3") and the notes stand at the end as
 * "1. ...", "2. ...". Where both are found, in order, they are linked again.
 */
function linkEndNotes(paras, kind) {
  if (kind !== 'other') return;
  const numbered = [];
  paras.forEach((p, i) => {
    const m = p.kind === 'para' && p.text.match(/^\[?(\d{1,3})(?:[.\])]\s*|\s+)(?=[A-Z(“"'‘])/);
    if (m) numbered.push({ i, n: Number(m[1]), lead: m[0].length });
  });
  let first = -1;
  numbered.forEach((x, k) => { if (x.n === 1) first = k; });
  if (first < 0 || numbered[first].i < paras.length * 0.4) return;
  const notes = [numbered[first]];
  for (const x of numbered.slice(first + 1)) if (x.n === notes[notes.length - 1].n + 1) notes.push(x);
  if (notes.length < 2) return;

  const refs = [];
  let at = { i: 0, pos: 0 };
  for (const note of notes) {
    // Glued to a word or its closing punctuation, and not the start of "1.2" or "2nd" or "5%".
    const re = new RegExp(`(?<=\\p{Ll}|\\p{L}{3}|[\\p{L})\\]][.,;:”’"')\\]]{1,3})${note.n}(?=[\\s,.;:)\\]”"]|$)(?!\\.\\d|[.,]\\d)`, 'u');
    for (let i = at.i; i < notes[0].i; i += 1) {
      const from = i === at.i ? at.pos : 0;
      const m = re.exec(paras[i].text.slice(from));
      if (!m) continue;
      const pos = from + m.index;
      refs.push({ i, pos, length: String(note.n).length, n: note.n });
      at = { i, pos: pos + String(note.n).length };
      break;
    }
  }
  if (refs.length < Math.max(2, Math.ceil(notes.length * 0.6))) return;
  for (const r of [...refs].reverse()) {
    const p = paras[r.i];
    p.text = `${p.text.slice(0, r.pos)}${String.fromCharCode(NOTE_REF + r.n)}${p.text.slice(r.pos + r.length)}`;
  }
  for (const note of notes) {
    const p = paras[note.i];
    p.footnote = String(note.n);
    p.text = `${note.n}. ${p.text.slice(note.lead)}`;
  }
}

const NATIVE_NUMBER = /^(\d{1,3})\s?\.\s*(?=[\p{L}“"'‘(\[])/u;

/**
 * The paragraph numbers a judgment prints itself: the longest run of numbers that starts at the
 * beginning and keeps rising by one to three (a number lost in the text is allowed for).
 * Numbered lists inside the judgment, quoted sections ("138. Dishonour of cheque ...") and
 * quoted passages of other judgments fall outside it. Many recent judgments were stored without
 * their numbers: a short run is then only a list or a quotation, and is not used.
 */
function nativeNumbers(body) {
  const found = [];
  body.forEach((p, i) => { const m = p.text.match(NATIVE_NUMBER); if (m) found.push({ i, n: Number(m[1]) }); });
  const best = found.map((x) => ({ length: x.n <= 3 ? 1 : 0, from: -1 }));
  let end = -1;
  found.forEach((x, k) => {
    for (let j = k - 1; j >= 0 && j >= k - 120; j -= 1) {
      const step = x.n - found[j].n;
      // On a tie the nearer paragraph wins, so a run stays in one piece.
      if (step >= 1 && step <= 3 && best[j].length && best[j].length + 1 > best[k].length) best[k] = { length: best[j].length + 1, from: j };
    }
    if (best[k].length && (end < 0 || best[k].length > best[end].length)) end = k;
  });
  const chain = new Map();
  for (let k = end; k >= 0; k = best[k].from) chain.set(found[k].i, found[k].n);
  if (chain.size < 3 || (chain.size < 15 && chain.size < body.length * 0.25)) chain.clear();
  return { chain, any: new Set(found.map((x) => x.i)) };
}

// Judgments are numbered paragraph by paragraph. Where the text carries its own numbers
// ("1. The appellant ..."), those are used, and nothing else is numbered: a number the judgment
// does not print would be mistaken for one that can be cited. A headnote shown above the
// judgment has no paragraph numbers.
function numberParagraphs(paras) {
  const judgment = paras.findIndex((p) => p.fullTextStart);
  const body = paras.slice(Math.max(0, judgment)).filter((p) => p.kind !== 'heading' && p.kind !== 'section');
  const { chain, any } = nativeNumbers(body);
  const useNative = chain.size > 0;
  let counter = 0;
  body.forEach((p, i) => {
    if (useNative) {
      if (chain.has(i)) { p.number = chain.get(i); p.native = true; p.text = p.text.replace(NATIVE_NUMBER, ''); }
    } else if (!any.has(i)) {
      counter += 1;
      p.number = counter;
    }
  });
}

// ---------------------------------------------------------------------------
// Which paragraphs the answer cited
// ---------------------------------------------------------------------------

/**
 * Which chunks of the document the answer cited.
 * New links carry the chunk ids. Links saved in older chats only carry the excerpt text, so
 * for those the chunk is found by looking for that text in the document.
 */
function findCitedChunks(chunks, citedIds, highlightText) {
  const idSet = new Set((citedIds || []).map(String));
  let cited = chunks.map((chunk, position) => (idSet.has(String(chunk.id)) ? position : -1)).filter((p) => p >= 0);
  if (cited.length || !highlightText) return cited;

  const needle = collapse(highlightText).toLowerCase();
  const probes = [0, 80, 160, 240]
    .map((offset) => needle.slice(offset, offset + 60))
    .filter((probe) => probe.length >= 30);
  for (const probe of probes) {
    cited = chunks
      .map((chunk, position) => (collapse(chunk.full_text || chunk.text).toLowerCase().includes(probe) ? position : -1))
      .filter((p) => p >= 0);
    if (cited.length) return cited.slice(0, 2);
  }
  return [];
}

function overlaps(p, range) {
  const shared = Math.min(p.end, range.end) - Math.max(p.start, range.start);
  if (shared <= 0) return false;
  return shared >= 15 || shared >= (p.end - p.start) / 2;
}

// ---------------------------------------------------------------------------
// HTML
// ---------------------------------------------------------------------------

// The footnote numbers of the record being drawn that have a footnote to link to (set by
// renderCitationPage while it draws one page; pages are drawn synchronously).
let footnoteTargets = null;
let footnoteRefsSeen = null;
// The paragraph numbers the judgment being drawn prints itself: "[Paras 14 - 16]" links to them.
let paragraphTargets = null;

function footnoteMarker(number) {
  if (!footnoteTargets || !footnoteTargets.has(number)) return `<sup class="fn">${number}</sup>`;
  const first = !footnoteRefsSeen.has(number);
  footnoteRefsSeen.add(number);
  return `<sup class="fn"><a href="#fn-${number}"${first ? ` id="fnref-${number}"` : ''} title="Footnote ${number}">${number}</a></sup>`;
}

function decorate(text, kind) {
  return escapeHTML(kind === 'catchwords' ? text.replace(/\s+-\s+/g, ' – ') : text)
    // "2[a term ...": the number of the amendment footnote, printed small and linked to the footnote.
    .replace(/(^|[\s(“"])(\d{1,3})\[/g, (_, lead, number) => `${lead}${footnoteMarker(number)}[`)
    .replace(NOTE_CHARS, (ch) => { const n = ch.charCodeAt(0) - NOTE_REF; return n > 0 && n < MAX_NOTES ? footnoteMarker(String(n)) : ''; })
    // "[Paras 14 -16]": the paragraphs of the judgment a headnote comes from.
    .replace(/\[\s*(Paras?)\s*([^\]]{1,40}?)\s*\]/g, (_, word, refs) => {
      const label = `${word === 'Para' ? 'Para' : 'Paras'} ${escapeHTML(refs.replace(/\s*-\s*/g, '–').replace(/&amp;/g, '&'))}`;
      const first = (refs.match(/\d{1,3}/) || [])[0];
      return paragraphTargets && first && paragraphTargets.has(Number(first))
        ? `<a class="para-ref" href="#para-${first}" title="Go to this paragraph of the judgment">${label}</a>`
        : `<span class="para-ref" title="Paragraphs of the judgment">${label}</span>`;
    })
    .replace(/\b(Held, (?:yes|no)\b)/g, '<strong class="held">$1</strong>');
}

/** The paragraph's text with the words the answer relies on (`ranges`) highlighted. */
function inlineHTML(text, ranges, kind) {
  if (!ranges || !ranges.length) return decorate(text, kind);
  let html = '';
  let cursor = 0;
  for (const r of ranges) {
    if (r.start < cursor) continue;
    html += decorate(text.slice(cursor, r.start), kind);
    html += `<mark class="claim-match">${decorate(text.slice(r.start, r.end), kind)}</mark>`;
    cursor = r.end;
  }
  return html + decorate(text.slice(cursor), kind);
}

function sectionWord(instrumentType, title) {
  const t = `${instrumentType || ''} ${title || ''}`;
  if (/\bregulations?\b/i.test(t)) return 'Regulation';
  if (/\brules?\b/i.test(t)) return 'Rule';
  return 'Section';
}

function sectionParts(p) {
  if (p.heading) return p.heading;
  const m = headingCore(p.text).match(SECTION_HEADING);
  return m ? { number: m[1], title: headingTitle(m[2]) } : { number: '', title: p.text };
}

function paragraphHTML(p, { ranges, numbered, word }) {
  if (p.kind === 'heading') return `<h3 class="doc-heading">${decorate(chapterText(p.text), p.kind)}</h3>`;
  if (p.kind === 'section') {
    const { number, title } = sectionParts(p);
    return `<h3 class="doc-heading section-heading">${number ? `<span class="sec-no">${escapeHTML(`${word} ${number}`)}</span>` : ''}${escapeHTML(title)}</h3>`;
  }
  const cls = p.kind === 'para' ? 'para' : `para ${p.kind}`;
  if (p.footnote) {
    // An amendment footnote: its number links back to where the text refers to it.
    const rest = p.text.replace(/^\d{1,3}\.\s*/, '');
    const back = footnoteRefsSeen && footnoteRefsSeen.has(p.footnote) ? `<a class="fn-back" href="#fnref-${p.footnote}" title="Back to the text">${p.footnote}.</a>` : `<span class="fn-back">${p.footnote}.</span>`;
    return `<div class="${cls} footnote" id="fn-${p.footnote}"><div class="ptext">${back} ${inlineHTML(rest, (ranges || []).map((r) => ({ start: r.start - (p.text.length - rest.length), end: r.end - (p.text.length - rest.length) })).filter((r) => r.start >= 0), p.kind)}</div></div>`;
  }
  const body = inlineHTML(p.text, ranges, p.kind);
  if (numbered && p.number != null) {
    return `<div class="${cls} numbered"${p.native ? ` id="para-${p.number}"` : ''}><span class="pnum" aria-label="Paragraph ${p.number}">${p.number}</span><div class="ptext">${body}</div></div>`;
  }
  return `<div class="${cls}"><div class="ptext">${body}</div></div>`;
}

/**
 * The heading a paragraph sits under: the section of an Act it belongs to, the part of a case
 * report (Synopsis, Comments), or the nearest heading; `index` is that heading's paragraph.
 */
function contextFor(paras, firstIndex, { isCase, isLegislation, word, sectionHint }) {
  for (let i = firstIndex - 1; i >= 0; i -= 1) {
    const p = paras[i];
    if (isLegislation && p.kind === 'section') {
      const { number, title } = sectionParts(p);
      return { index: i, label: number ? `${word} ${number}` : null, text: title };
    }
    if (p.kind === 'heading') {
      // Some Act texts were indexed without their section numbers: the answer still knows the
      // section (from the source title), so name it rather than only the chapter.
      if (isLegislation && sectionHint) return { index: i, label: sectionHint, text: chapterText(p.text) };
      return { index: i, label: null, text: chapterText(p.text) };
    }
  }
  if (isLegislation && sectionHint) return { index: -1, label: sectionHint, text: '' };
  if (isCase) return { index: -1, label: null, text: 'Headnotes' };
  return null;
}

/** "CHAPTER IVSHARE CAPITAL" (heading run into its title in the source) → "CHAPTER IV — SHARE CAPITAL". */
function chapterText(text) {
  return String(text || '').replace(/\b(CHAPTER|PART)\s+(X{0,3}(?:IX|IV|V?I{0,3}))\s*(?=[A-Z]{3})/, '$1 $2 — ');
}

/** The provision named in a source title such as "Companies Act 2013, Section 62". */
function sectionFromTitle(title) {
  const m = String(title || '').match(/\b(Section|Rule|Regulation|Article|Schedule)\s+([0-9]+[A-Z]*(?:\([0-9a-z]+\))*)/i);
  return m ? `${m[1][0].toUpperCase()}${m[1].slice(1).toLowerCase()} ${m[2]}` : '';
}

const PAGE_STYLES = `
    body.light-theme { --bg:#f7f7f7; --surface:#ffffff; --text:#111111; --muted:#5f6368; --border:rgba(0,0,0,0.09); --primary:#0C8742; --primary-soft:rgba(12,135,66,0.08); --cite-bg:#fff8dc; --cite-border:#e0b400; --claim-bg:#ffe27a; --claim-text:#1c1a00; --num-bg:#f1f3f2; }
    body.dark-theme { --bg:#111111; --surface:#171717; --text:#f4f4f4; --muted:#a3a3a3; --border:rgba(255,255,255,0.09); --primary:#27b36a; --primary-soft:rgba(39,179,106,0.12); --cite-bg:rgba(234,179,8,0.10); --cite-border:#d9a400; --claim-bg:rgba(234,179,8,0.45); --claim-text:#fffbe0; --num-bg:#232323; }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { background: var(--bg); color: var(--text); font-family: 'Inter', system-ui, sans-serif; line-height: 1.6; min-height: 100vh; }
    .top-nav { display:flex; align-items:center; justify-content:space-between; gap:12px; height:60px; padding:0 32px; background:var(--surface); border-bottom:1px solid var(--border); position:sticky; top:0; z-index:100; }
    .nav-brand { display:flex; align-items:center; gap:12px; font-weight:700; color:var(--primary); font-size:1.02rem; flex:0 0 auto; }
    .nav-brand img { height:28px; width:auto; }
    .nav-actions { display:flex; align-items:center; gap:8px; flex:0 0 auto; }
    .nav-doc { flex:1 1 auto; min-width:0; display:flex; align-items:center; justify-content:center; gap:10px; }
    .nav-doc .badge { margin-bottom:0; flex:0 0 auto; }
    .nav-doc-title { font-weight:700; font-size:0.95rem; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    @media (max-width:760px) { .nav-brand-name, .nav-doc { display:none; } }
    .btn { display:inline-flex; align-items:center; gap:6px; padding:7px 13px; font:600 0.84rem 'Inter', system-ui, sans-serif; border-radius:8px; cursor:pointer; text-decoration:none; border:1px solid var(--border); background:var(--surface); color:var(--text); }
    .btn:hover { border-color:var(--primary); }
    .btn:disabled { opacity:.45; cursor:default; border-color:var(--border); }
    .main-container { max-width:900px; margin:28px auto 60px; padding:0 20px; }
    .document-card { background:var(--surface); border:1px solid var(--border); border-top:4px solid var(--primary); border-radius:14px; overflow:hidden; }
    .header-bar { padding:28px 36px 18px; }
    .badge { display:inline-block; font-size:0.7rem; font-weight:700; text-transform:uppercase; letter-spacing:0.06em; padding:3px 9px; border-radius:6px; background:var(--primary-soft); color:var(--primary); margin-bottom:12px; }
    .document-title { font-family:'Times New Roman', Times, serif; font-size:1.6rem; font-weight:700; line-height:1.3; overflow-wrap:anywhere; }
    .document-subtitle { margin-top:6px; color:var(--muted); font-size:0.95rem; font-weight:600; }
    .meta-grid { display:grid; grid-template-columns:repeat(auto-fit, minmax(170px, 1fr)); gap:12px 22px; padding:16px 36px 20px; border-bottom:1px solid var(--border); }
    .meta-item { display:flex; flex-direction:column; gap:2px; min-width:0; }
    .meta-label { font-size:0.68rem; font-weight:700; text-transform:uppercase; letter-spacing:0.08em; color:var(--muted); }
    .meta-value { font-size:0.9rem; font-weight:600; overflow-wrap:anywhere; }
    .cite-banner { display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; padding:10px 36px; background:var(--primary-soft); border-bottom:1px solid var(--border); font-size:0.86rem; font-weight:600; }
    .cite-banner .count { color:var(--muted); font-weight:600; }
    .content-body { padding:22px 36px 30px; font-family:'Times New Roman', Times, serif; font-size:1.1rem; line-height:1.7; }
    .gap { text-align:center; color:var(--muted); letter-spacing:0.5em; font-size:0.9rem; margin:18px 0; user-select:none; }
    .ctx { font:700 0.72rem 'Inter', system-ui, sans-serif; text-transform:uppercase; letter-spacing:0.07em; color:var(--muted); margin:0 0 8px; display:flex; flex-wrap:wrap; gap:4px 8px; align-items:baseline; }
    .ctx .ctx-label { color:var(--primary); }
    .ctx .ctx-text { text-transform:none; letter-spacing:0; font-size:0.86rem; color:var(--text); font-family:'Times New Roman', Times, serif; font-weight:700; }
    .ctx .ctx-more { text-transform:none; letter-spacing:0; font-weight:500; font-style:italic; }
    .passage { scroll-margin-top:72px; }
    .passage.cited { border-left:3px solid var(--border); padding:2px 0 2px 16px; margin:0 0 22px; }
    .skip { color:var(--muted); font:600 0.95rem 'Inter', system-ui, sans-serif; margin:-0.4em 0 0.5em; user-select:none; }
    .doc-heading { font:700 0.98rem 'Inter', system-ui, sans-serif; margin:1.3em 0 0.6em; letter-spacing:0.01em; }
    .passage.cited > .doc-heading:first-child { margin-top:0.2em; }
    .section-heading .sec-no { color:var(--primary); margin-right:8px; }
    .para { display:flex; gap:12px; margin:0 0 0.9em; }
    .para .ptext { flex:1 1 auto; min-width:0; overflow-wrap:anywhere; }
    .para.numbered .pnum { flex:0 0 auto; min-width:28px; height:24px; padding:0 6px; margin-top:3px; border-radius:6px; background:var(--num-bg); border:1px solid var(--border); color:var(--muted); font:700 0.74rem/22px 'Inter', system-ui, sans-serif; text-align:center; }
    .para.holding .ptext { font-weight:700; }
    .para.catchwords .ptext { font:500 0.9rem/1.6 'Inter', system-ui, sans-serif; color:var(--muted); }
    .para.catchwords .held { color:var(--text); }
    .para-ref { display:inline-block; font:700 0.72rem/1.5 'Inter', system-ui, sans-serif; padding:0 7px; border-radius:999px; border:1px solid var(--border); background:var(--surface); color:var(--primary); white-space:nowrap; vertical-align:1px; }
    sup.fn { font:600 0.62em 'Inter', system-ui, sans-serif; color:var(--muted); margin-right:1px; }
    sup.fn a { color:var(--primary); text-decoration:none; padding:0 1px; border-radius:3px; }
    sup.fn a:hover { text-decoration:underline; }
    .para.footnote { font-size:0.92em; color:var(--muted); scroll-margin-top:60px; }
    .para.footnote .fn-back { font:700 0.8em 'Inter', system-ui, sans-serif; color:var(--primary); text-decoration:none; margin-right:4px; }
    .para.footnote:target, sup.fn a:target { background:var(--primary-soft); border-radius:4px; }
    a.para-ref { text-decoration:none; }
    a.para-ref:hover { border-color:var(--primary); }
    .para.numbered { scroll-margin-top:72px; }
    .para.numbered:target { background:var(--primary-soft); border-radius:6px; }
    .chapter-list { padding:10px 36px; border-bottom:1px solid var(--border); font-size:0.86rem; }
    .chapter-list summary { cursor:pointer; font-weight:600; color:var(--primary); }
    .chapter-list .count { color:var(--muted); font-weight:500; }
    .chapter-list ul { list-style:none; margin:8px 0 2px; max-height:320px; overflow:auto; }
    .chapter-list li > * { display:flex; gap:10px; padding:7px 8px; border-radius:6px; color:var(--text); text-decoration:none; line-height:1.4; }
    .chapter-list li a:hover { background:var(--primary-soft); }
    .chapter-list li[aria-current] > span { background:var(--primary-soft); font-weight:700; }
    .chapter-list .sec-no, .section-nav .sec-no { color:var(--primary); font-weight:700; min-width:34px; flex:0 0 auto; }
    .section-nav { display:flex; justify-content:space-between; gap:12px; padding:14px 36px 22px; border-top:1px solid var(--border); }
    .section-nav .btn { max-width:48%; text-align:left; line-height:1.35; }
    .section-nav .btn.next { text-align:right; }
    .section-nav .sec-no { min-width:0; }
    .full-text-break { font:700 0.78rem 'Inter', system-ui, sans-serif; text-transform:uppercase; letter-spacing:0.08em; color:var(--primary); border-top:1px solid var(--border); padding-top:14px; margin:26px 0 12px; }
    .content-body .ptext { text-align:justify; text-justify:inter-word; hyphens:auto; -webkit-hyphens:auto; }
    .content-body.full .passage.cited { border-left:3px solid var(--cite-border); background:var(--cite-bg); padding:8px 12px 2px 14px; margin:6px 0 16px -17px; border-radius:0 8px 8px 0; }
    @media (max-width:640px) { .content-body.full .passage.cited { margin-left:-12px; } }
    mark.claim-match { background:var(--claim-bg); color:var(--claim-text); padding:1px 2px; border-radius:3px; box-decoration-break:clone; -webkit-box-decoration-break:clone; }
    .section-heading + .para, .ctx + .para { margin-top:0.2em; }
    .page-label { font:700 0.72rem 'Inter', system-ui, sans-serif; text-transform:uppercase; letter-spacing:0.08em; color:var(--muted); margin:0 0 8px; }
    .doc-note { font:500 0.84rem 'Inter', system-ui, sans-serif; color:var(--muted); padding:12px 36px 16px; border-top:1px solid var(--border); display:flex; justify-content:space-between; gap:12px; flex-wrap:wrap; align-items:center; }
    .doc-note a { color:var(--primary); font-weight:600; text-decoration:none; }
    .doc-note a:hover { text-decoration:underline; }
    .footer-actions { display:flex; justify-content:space-between; align-items:center; gap:12px; padding:16px 36px; background:var(--bg); border-top:1px solid var(--border); font-size:0.8rem; color:var(--muted); }
    @media (max-width:640px) { .top-nav { padding:0 14px; } .header-bar, .meta-grid, .cite-banner, .content-body, .doc-note, .footer-actions { padding-left:18px; padding-right:18px; } .document-title { font-size:1.3rem; } }
    @media print { .top-nav, .footer-actions, .cite-banner .nav-actions, .doc-note a { display:none; } .document-card { border:none; } }
    /* Embedded beside the answer (the chat's source panel): no page chrome. */
    body.embed { background:var(--surface); }
    body.embed .top-nav, body.embed .footer-actions { display:none; }
    body.embed .main-container { margin:0; padding:0; max-width:none; }
    body.embed .document-card { border:none; border-radius:0; }
    body.embed .header-bar { padding:16px 20px 8px; }
    body.embed .document-title { font-size:1.18rem; }
    body.embed .badge { margin-bottom:8px; }
    body.embed .meta-grid { padding:10px 20px 14px; gap:10px 16px; grid-template-columns:repeat(auto-fit, minmax(130px, 1fr)); }
    body.embed .cite-banner { padding:8px 20px; font-size:0.82rem; position:sticky; top:0; z-index:2; }
    body.embed .content-body { padding:16px 20px 22px; font-size:1.04rem; }
    body.embed .chapter-list { padding:9px 20px; }
    body.embed .section-nav { padding:12px 20px 20px; }
    body.embed .cite-banner .btn { padding:4px 9px; font-size:0.78rem; }
    body.embed .doc-note { padding:10px 20px 14px; }
`;

const PAGE_SCRIPT = `
    function closeCitationTab() {
      window.close();
      setTimeout(function () { if (!window.closed) { window.location.href = '/HTML/chatbot_interface.html'; } }, 300);
    }
    (function () {
      var KEY = 'citation-theme';
      var button = document.getElementById('themeToggleBtn');
      function apply(theme) {
        document.body.classList.remove('light-theme', 'dark-theme');
        document.body.classList.add(theme === 'dark' ? 'dark-theme' : 'light-theme');
        if (button) button.textContent = theme === 'dark' ? '\\u2600' : '\\u263E';
      }
      var embedded = document.body.classList.contains('embed');
      var saved = null;
      try { saved = embedded ? null : localStorage.getItem(KEY); } catch (e) {}
      var current = (saved === 'light' || saved === 'dark') ? saved : (document.body.classList.contains('dark-theme') ? 'dark' : 'light');
      apply(current);
      if (button) button.addEventListener('click', function () {
        current = current === 'dark' ? 'light' : 'dark';
        apply(current);
        try { localStorage.setItem(KEY, current); } catch (e) {}
      });

      var cited = Array.prototype.slice.call(document.querySelectorAll('.passage.cited'));
      var position = Math.max(0, cited.findIndex(function (el) { return el.id === 'cited-focus'; }));
      var counter = document.getElementById('citedCount');
      var prev = document.getElementById('prevCited');
      var next = document.getElementById('nextCited');
      function update() {
        if (counter) counter.textContent = 'Passage ' + (position + 1) + ' of ' + cited.length;
        if (prev) prev.disabled = position <= 0;
        if (next) next.disabled = position >= cited.length - 1;
      }
      function show(index, smooth) {
        if (!cited.length) return;
        position = Math.max(0, Math.min(cited.length - 1, index));
        var top = cited[position].getBoundingClientRect().top + window.pageYOffset - (embedded ? 52 : 120);
        // The first passage sits right under the heading: no jump needed.
        if (position === 0 && document.body.dataset.mode === 'cited') top = 0;
        if (position === 0 && document.body.dataset.mode === 'full' && top < 200) top = 0;
        window.scrollTo({ top: Math.max(0, top), behavior: smooth ? 'smooth' : 'auto' });
        update();
      }
      if (prev) prev.addEventListener('click', function () { show(position - 1, true); });
      if (next) next.addEventListener('click', function () { show(position + 1, true); });
      var jump = document.getElementById('jumpToCited');
      if (jump) jump.addEventListener('click', function () { show(position, true); });
      var start = document.getElementById('toStart');
      if (start) start.addEventListener('click', function () { window.scrollTo({ top: 0, behavior: 'smooth' }); });
      // From another section of the commentary, back to the passage the answer cited.
      var CITED = 'cla-cited-page';
      var back = document.getElementById('backToCited');
      try {
        if (cited.length) sessionStorage.setItem(CITED, location.pathname + location.search);
        else if (back && sessionStorage.getItem(CITED)) {
          back.hidden = false;
          back.addEventListener('click', function () { location.href = sessionStorage.getItem(CITED); });
        }
      } catch (e) {}
      if (!cited.length) return;
      // Land on the passage the reader clicked from, and again once the fonts have settled the layout.
      show(position, false);
      window.addEventListener('load', function () { show(position, false); });
      if (document.fonts && document.fonts.ready) document.fonts.ready.then(function () { show(position, false); });
    })();
`;

function pageShell({ title, theme, body, typeLabel, embed = false, mode = 'cited' }) {
  const isDark = theme === 'dark';
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHTML(title)} | CLA Online Source</title>
  <link rel="icon" href="/assets/Images/logo.png" type="image/png">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap" rel="stylesheet">
  <style>${PAGE_STYLES}</style>
</head>
<body class="${isDark ? 'dark-theme' : 'light-theme'}${embed ? ' embed' : ''}" data-mode="${mode}">
  <header class="top-nav">
    <div class="nav-brand">
      <img src="/assets/Images/logo.png" alt="CLA Corporate Law Adviser">
      <span class="nav-brand-name">CLA Online</span>
    </div>
    <div class="nav-doc" title="${escapeHTML(title)}">${typeLabel ? `<span class="badge">${escapeHTML(typeLabel)}</span>` : ''}<span class="nav-doc-title">${escapeHTML(title)}</span></div>
    <div class="nav-actions">
      <button class="btn" type="button" onclick="closeCitationTab()">&larr; Back to chat</button>
      <button class="btn" id="themeToggleBtn" type="button" aria-label="Switch theme">${isDark ? '☀' : '☾'}</button>
    </div>
  </header>
  <div class="main-container">
    <div class="document-card">
${body}
      <div class="footer-actions">
        <span>CLA Online &mdash; source text as held in the CLA Online database</span>
      </div>
    </div>
  </div>
  <script>${PAGE_SCRIPT}</script>
</body>
</html>`;
}

function metaItem(label, value) {
  if (!value) return '';
  return `<div class="meta-item"><span class="meta-label">${escapeHTML(label)}</span><span class="meta-value">${escapeHTML(value)}</span></div>`;
}

/**
 * The record's paragraphs and which of them the answer cited.
 *
 * @param {Object} details   { document, chunks, complete } from search_documents.py get_citation
 * @param {Object} options   { citedIds, highlightText, title }
 * @returns {Object} { paras, candidates, ... }: `candidates` are the indexes of the cited
 *          paragraphs of text, the ones whose words can be highlighted
 */
function prepareCitation(details, options = {}) {
  const doc = details.document || {};
  const chunks = Array.isArray(details.chunks) ? details.chunks : [];
  const isBook = Boolean(doc.is_book);
  const table = String(doc.source_table || '');
  const isCase = /case/i.test(table);
  const isLegislation = /legis/i.test(table);
  const kind = details.commentary ? 'commentary' : isBook ? 'book' : isCase ? 'case' : isLegislation ? 'legislation' : 'other';

  const citedPositions = findCitedChunks(chunks, options.citedIds, options.highlightText);
  const { text, ranges } = joinChunks(chunks, { reflow: isBook });
  const paras = paragraphs(text, kind);
  const citedRanges = citedPositions.map((p) => ranges[p]);
  paras.forEach((p) => {
    p.cited = citedRanges.some((r) => overlaps(p, r));
    if (isBook) {
      const at = ranges.findIndex((r) => p.start < r.end && p.end > r.start);
      p.page = at >= 0 ? chunks[at].page : null;
    }
  });
  markFootnotes(paras, kind);
  // Where the full judgment read from the CLA Online API starts (see withFullText).
  const fullFrom = chunks.findIndex((c) => c.full_text_start);
  if (fullFrom >= 0) {
    const first = paras.find((p) => p.start >= ranges[fullFrom].start);
    if (first) first.fullTextStart = true;
  }
  if (isCase) numberParagraphs(paras);
  linkEndNotes(paras, kind);
  return { doc, chunks, paras, candidates: candidateParagraphs(paras, kind), isBook, isCase, isLegislation, kind, table };
}

/**
 * Amendment footnotes of an Act ("58. Substituted by the ... w.e.f. 03-12-2024"): each gets the
 * number its marker in the text ("58[") links to. Only the first footnote of a number is a target.
 */
function markFootnotes(paras, kind) {
  if (kind !== 'legislation') return;
  const seen = new Set();
  for (const p of paras) {
    if (p.kind !== 'para' && p.kind !== 'section') continue;
    const m = p.text.match(/^(\d{1,3})\.\s+\S/);
    if (!m || seen.has(m[1]) || !AMENDMENT_NOTE.test(p.text)) continue;
    if (!/^\d{1,3}\.\s+(?:Enforced|Substituted|Inserted|Omitted|Added|Renumbered|Re-?numbered|Numbered|Amended|Deleted|Subs\.|Ins\.|Words?\b|The words\b|Proviso\b|Clause\b|Sub-section\b|Prior to|Vide|In\b|By\b|Notified|Notification|Corrected|Brought|Came|Ins|Sub)/i.test(p.text)) continue;
    seen.add(m[1]);
    p.kind = 'para';
    p.footnote = m[1];
  }
}

/**
 * The record with its complete text from the CLA Online API (search worker action
 * "record_full_text"), when the index holds less of it. Most case laws were indexed from their
 * headnote only: the judgment is then shown below the headnote. When the API text already holds
 * the indexed text, it replaces it, and the cited chunks are found in it by their words.
 * @returns {{ details: Object, citedIds: string[] }}
 */
function withFullText(details, fullText, citedIds = []) {
  const chunks = Array.isArray(details && details.chunks) ? details.chunks : [];
  const apiText = String((fullText && fullText.text) || '').replace(/\r\n?/g, '\n').trim();
  if (!chunks.length || !apiText) return { details, citedIds };
  const indexed = collapse(chunks.map((c) => c.full_text || c.text).join(' '));
  const api = collapse(apiText);
  if (api.length < indexed.length * 1.3 + 400) return { details, citedIds };

  // Pieces of about a chunk's length, cut at line breaks.
  const pieces = [];
  let buffer = '';
  for (const line of apiText.split(/\n/)) {
    if (buffer.length + line.length > 2400 && buffer) { pieces.push(buffer); buffer = ''; }
    buffer += (buffer ? '\n' : '') + line;
  }
  if (buffer) pieces.push(buffer);
  const probesOf = (text) => {
    const c = collapse(text).toLowerCase();
    return [0, 90, 180, 270].map((o) => c.slice(o, o + 60)).filter((x) => x.length >= 30);
  };
  const apiLower = api.toLowerCase();
  const holdsIndexed = probesOf(chunks[0].full_text || chunks[0].text).some((x) => apiLower.includes(x));
  const recordId = details.document && details.document.record_id;
  const fullChunks = pieces.map((text, k) => ({ id: `full|${recordId}|${k}`, index: 100000 + k, text, full_text: text }));

  if (holdsIndexed) {
    const wanted = new Set(citedIds.map(String));
    const mapped = new Set();
    for (const chunk of chunks.filter((c) => wanted.has(String(c.id)))) {
      const probes = probesOf(chunk.full_text || chunk.text);
      fullChunks.forEach((piece) => {
        const lower = collapse(piece.text).toLowerCase();
        if (probes.some((x) => lower.includes(x))) mapped.add(piece.id);
      });
    }
    return { details: { ...details, chunks: fullChunks, complete: true, full_text: 'replaced' }, citedIds: mapped.size ? [...mapped] : citedIds };
  }
  fullChunks[0].full_text_start = true;
  return { details: { ...details, chunks: [...chunks, ...fullChunks], complete: true, full_text: 'appended' }, citedIds };
}

const MAX_CANDIDATE_CHARS = 11000;

/**
 * The paragraphs whose words may be highlighted. A stored chunk is a slice of the record cut
 * by length, so the words a sentence relies on can sit just outside it: the whole provision the
 * cited chunk belongs to is offered for an Act (a sentence citing section 62 may rest on its
 * clause (c) when the chunk only held clause (a)); a short record is offered whole; otherwise
 * the cited paragraphs and their neighbours.
 */
function candidateParagraphs(paras, kind) {
  // The catchwords of a headnote are an index of the case, not its words: never highlighted.
  const isText = (p) => p.kind === 'para' || p.kind === 'holding';
  const cited = paras.map((p, i) => (p.cited ? i : -1)).filter((i) => i >= 0);
  const textIndexes = paras.map((p, i) => (isText(p) ? i : -1)).filter((i) => i >= 0);
  // The cited passage could not be found in the record (an old link): look through all of it.
  if (!cited.length) return trimToBudget(paras, textIndexes, textIndexes);

  const chosen = new Set();
  const totalChars = textIndexes.reduce((sum, i) => sum + paras[i].text.length, 0);
  if (kind !== 'case' && totalChars <= MAX_CANDIDATE_CHARS) {
    textIndexes.forEach((i) => chosen.add(i));
  } else if (kind === 'legislation') {
    for (const i of cited) {
      let from = i;
      while (from > 0 && paras[from].kind !== 'section') from -= 1;
      let to = i + 1;
      while (to < paras.length && paras[to].kind !== 'section') to += 1;
      // No section headings in this text: the neighbours only.
      if (paras[from].kind !== 'section' && to >= paras.length) { from = Math.max(0, i - 3); to = Math.min(paras.length, i + 4); }
      for (let k = from; k < to; k += 1) chosen.add(k);
    }
  } else {
    for (const i of cited) for (let k = i - 1; k <= i + 1; k += 1) chosen.add(k);
  }
  const candidates = [...chosen].filter((i) => i >= 0 && i < paras.length && isText(paras[i])).sort((a, b) => a - b);
  return trimToBudget(paras, candidates, cited);
}

/** Drops the candidates farthest from the cited paragraphs until the text fits the model's budget. */
function trimToBudget(paras, candidates, cited) {
  const length = (i) => Math.min(paras[i].text.length, 2400);
  let total = candidates.reduce((sum, i) => sum + length(i), 0);
  if (total <= MAX_CANDIDATE_CHARS) return [...candidates];
  // Distances are worked out once: a long record can have thousands of paragraphs.
  const all = cited === candidates || cited.length === candidates.length;
  const distance = new Map(candidates.map((i) => [i, all ? 0 : cited.reduce((d, c) => Math.min(d, Math.abs(c - i)), Infinity)]));
  const kept = new Set(candidates);
  for (const i of [...candidates].sort((a, b) => distance.get(b) - distance.get(a) || b - a)) {
    if (total <= MAX_CANDIDATE_CHARS || kept.size <= 1) break;
    total -= length(i);
    kept.delete(i);
  }
  return candidates.filter((i) => kept.has(i));
}

/**
 * @param {Object} details   { document, chunks, complete } from search_documents.py get_citation
 * @param {Object} options   { theme, citedIds, highlightText, claim, claims, embed, author, title,
 *                             prepared (from prepareCitation), marks (ranges per candidate, from highlightSpans) }
 */
function renderCitationPage(details, options = {}) {
  const prep = options.prepared || prepareCitation(details, options);
  const { doc, paras, candidates, isBook, isCase, isLegislation, table } = prep;
  const typeLabel = doc.instrument_type || sourceTypeLabel(doc.source_table, isBook);
  const title = repairLostCharacters(isBook ? cleanBookTitle(doc.title) : collapse(doc.title)) || 'Source document';
  const word = sectionWord(doc.instrument_type, doc.title);
  const sectionHint = isLegislation ? sectionFromTitle(options.title) : '';

  // The words to highlight: from the model when the caller has them, else the closest clauses.
  const claims = claimsFrom(options.claims || options.claim || '');
  let marks = Array.isArray(options.marks) && options.marks.some((r) => r && r.length) ? options.marks : null;
  if (!marks) {
    // Without the model, the closest clauses of the cited paragraphs; the rest only if none match.
    marks = candidates.map((i) => (paras[i].cited ? lexicalSpans(paras[i].text, claims) : []));
    if (!marks.some((r) => r.length)) marks = candidates.map((i) => lexicalSpans(paras[i].text, claims));
  }
  const rangesAt = new Map(candidates.map((i, k) => [i, marks[k] || []]));

  // Only the paragraphs that hold highlighted words are shown.
  let shown = options.browse ? [] : candidates.filter((i) => rangesAt.get(i).length);
  // Nothing matched closely (the sentence is the answer's own reasoning, or it paraphrases
  // loosely): the paragraph closest to the sentence, a cited one when as close, with its
  // closest clause marked. Only when it shares no word at all is it shown without a mark.
  if (!options.browse && !shown.length && candidates.length) {
    const claimTokens = supportTokens(claims.join(' '));
    const ranked = candidates
      .map((i) => ({ i, score: claimTokens.size ? supportScore(claimTokens, supportTokens(paras[i].text)) : 0 }))
      .sort((a, b) => Number(paras[b.i].cited && b.score > 0) - Number(paras[a.i].cited && a.score > 0) || b.score - a.score || a.i - b.i);
    const best = ranked[0].score > 0 ? ranked[0].i : (candidates.find((i) => paras[i].cited) ?? candidates[0]);
    rangesAt.set(best, lexicalSpans(paras[best].text, claims, { minShared: 1, minPrecision: 0.15, max: 1 }));
    shown = [best];
  }
  const unmarked = !shown.some((i) => rangesAt.get(i).length);

  const numbered = isCase;
  let content = '';
  let blockCount = 0;
  const full = !isBook && options.full !== false;
  if (full) {
    // The whole record, top to bottom; each run of highlighted paragraphs is a cited passage
    // the reader can step through, and the page opens at the first.
    footnoteTargets = new Set(paras.filter((p) => p.footnote).map((p) => p.footnote));
    footnoteRefsSeen = new Set();
    paragraphTargets = new Set(paras.filter((p) => p.native).map((p) => p.number));
    try {
      const shownSet = new Set(shown);
      let open = false;
      paras.forEach((p, i) => {
        const isShown = shownSet.has(i);
        if (open && (!isShown || p.fullTextStart)) { content += '</section>'; open = false; }
        if (p.fullTextStart) content += `<div class="full-text-break">${isCase ? 'Full text of the judgment' : 'Full text'}</div>`;
        if (isShown && !open) {
          content += `<section class="passage cited"${blockCount === 0 ? ' id="cited-focus"' : ''}>`;
          open = true;
          // Name the provision the passage sits in when the text itself does not.
          const ctx = isLegislation ? contextFor(paras, i, { isCase, isLegislation, word, sectionHint }) : null;
          if (ctx && ctx.label && !content.includes(`sec-no">${escapeHTML(ctx.label)}<`)) {
            content += `<h3 class="doc-heading section-heading"><span class="sec-no">${escapeHTML(ctx.label)}</span>${escapeHTML(ctx.text || '')}</h3>`;
          }
          blockCount += 1;
        }
        content += paragraphHTML(p, { ranges: rangesAt.get(i) || [], numbered, word });
      });
      if (open) content += '</section>';
    } finally {
      footnoteTargets = null;
      footnoteRefsSeen = null;
      paragraphTargets = null;
    }
  }

  // Paragraphs under the same heading are shown together, under that heading.
  const blocks = [];
  for (const i of shown) {
    const ctx = contextFor(paras, i, { isCase, isLegislation, word, sectionHint });
    const key = ctx ? `${ctx.index}|${ctx.label}|${ctx.text}` : 'none';
    let block = blocks[blocks.length - 1];
    if (!block || block.key !== key) {
      block = { key, ctx, items: [] };
      blocks.push(block);
    }
    block.items.push(i);
  }

  if (!full) blocks.forEach((block, bi) => {
    if (bi > 0) content += '<div class="gap" aria-hidden="true">• • •</div>';
    const { ctx } = block;
    const first = block.items[0];
    const page = isBook && paras[first].page != null ? `<div class="page-label">Page ${escapeHTML(paras[first].page)}</div>` : '';
    let ctxHTML = '';
    if (ctx && (ctx.label || ctx.text)) {
      ctxHTML = ctx.label && isLegislation
        ? `<h3 class="doc-heading section-heading"><span class="sec-no">${escapeHTML(ctx.label)}</span>${escapeHTML(ctx.text)}</h3>`
        : `<div class="ctx">${ctx.label ? `<span class="ctx-label">${escapeHTML(ctx.label)}</span>` : ''}<span class="ctx-text">${escapeHTML(ctx.text)}</span></div>`;
    }
    let body = '';
    let previous = ctx && ctx.index >= 0 ? ctx.index : first - 1;
    for (const i of block.items) {
      // Text left out between two shown paragraphs (or between the heading and the first).
      const skipped = paras.slice(previous + 1, i).some((p) => p.kind !== 'heading' && p.kind !== 'section');
      if (skipped) body += '<div class="skip" aria-label="Text not shown">…</div>';
      body += paragraphHTML(paras[i], { ranges: rangesAt.get(i), numbered, word });
      previous = i;
    }
    content += `<section class="passage cited"${bi === 0 ? ' id="cited-focus"' : ''}>${page}${ctxHTML}${body}</section>`;
  });
  if (!content) content = '<p>No text is available for this source.</p>';

  let subtitle = '';
  if (isCase && doc.citation) subtitle = doc.citation;
  else if (isBook && doc.page_number) subtitle = `Page ${doc.page_number}${doc.total_pages ? ` of ${doc.total_pages}` : ''}`;
  else if (/comm/i.test(table) && doc.law_title && doc.law_title !== doc.title) subtitle = doc.law_title;

  const sections = doc.sections && !/^(general|\d+)$/i.test(String(doc.sections).trim()) ? repairLostCharacters(collapse(doc.sections)) : null;
  const author = titleCaseName(options.author || doc.author || '');
  const meta = [
    metaItem('Court', isCase ? courtName(doc.court) : null),
    metaItem('Bench', doc.judge ? String(doc.judge).split('#').map(titleCaseName).filter(Boolean).join(', ') : null),
    metaItem(isCase ? 'Date of judgment' : 'Date', !isLegislation && !isBook ? formatDate(doc.doc_date) : null),
    metaItem('Author', author || null),
    metaItem(isBook ? 'Topic' : 'Provision', sections || sectionHint || null),
    metaItem('Subject', !isBook && doc.subject && doc.subject !== doc.title ? collapse(doc.subject) : null),
  ].join('');

  const passageCount = full ? blockCount : blocks.length;
  const many = passageCount > 1;
  const commentary = details.commentary || null;
  const lead = unmarked
    ? (many ? 'Passages cited in the answer' : 'Passage cited in the answer')
    : 'Highlighted: the words the answer relies on';
  const fullNote = !full || details.complete === false ? '' : isCase ? (details.full_text === 'appended' ? ' · complete case: headnote and full judgment' : ' · complete case') : commentary ? ' · whole section' : ' · complete text';
  const jumps = full ? '<button class="btn" id="toStart" type="button">From the beginning</button><button class="btn" id="jumpToCited" type="button">Cited passage</button>' : '';
  const banner = options.browse
    ? '<div class="cite-banner"><span>Commentary<span class="count"> · whole section</span></span><span class="nav-actions"><button class="btn" id="backToCited" type="button" hidden>&larr; Back to the cited passage</button></span></div>'
    : '<div class="cite-banner">' +
    `<span>${lead}${fullNote ? `<span class="count">${escapeHTML(fullNote)}</span>` : ''}</span>` +
    `<span class="nav-actions">${jumps}` +
    (many ? `<span class="count" id="citedCount">Passage 1 of ${passageCount}</span><button class="btn" id="prevCited" type="button" aria-label="Previous passage">&lsaquo;</button><button class="btn" id="nextCited" type="button" aria-label="Next passage">&rsaquo;</button>` : '') +
    '</span></div>';
  const chapter = commentary ? chapterHTML(commentary, options) : { list: '', foot: '' };

  const body = `      <div class="header-bar">
        <span class="badge">${escapeHTML(typeLabel)}</span>
        <h1 class="document-title">${escapeHTML(title)}</h1>
        ${subtitle ? `<div class="document-subtitle">${escapeHTML(subtitle)}</div>` : ''}
      </div>
      ${meta ? `<div class="meta-grid">${meta}</div>` : ''}
      ${banner}${chapter.list}
      <div class="content-body${full ? ' full' : ''}">${content}</div>${chapter.foot}`;

  return pageShell({ title, theme: options.theme, body, typeLabel, embed: options.embed, mode: options.browse ? 'browse' : full ? 'full' : 'cited' });
}

/** The chapter of a commentary section: a list of its sections, and links to the ones before and after. */
function chapterHTML(section, options) {
  const { chapter } = section;
  const short = section.complete === false
    ? '<div class="doc-note"><span>The text of this section held in the chatbot’s database ends here.</span></div>' : '';
  if (!chapter || chapter.sections.length < 2) return { list: '', foot: short };
  const query = new URLSearchParams({ theme: options.theme === 'dark' ? 'dark' : 'light' });
  if (options.embed) query.set('embed', '1');
  const link = (s) => `/api/commentary-section?id=${encodeURIComponent(s.id)}&amp;${escapeHTML(query.toString())}`;
  const name = (s) => `${s.no ? `<span class="sec-no">${escapeHTML(s.no)}</span>` : ''}${escapeHTML(repairLostCharacters(s.title || ''))}`;
  const at = chapter.sections.findIndex((s) => s.id === section.id);
  const items = chapter.sections.map((s) => (s.id === section.id
    ? `<li aria-current="true"><span>${name(s)}</span></li>`
    : `<li><a href="${link(s)}">${name(s)}</a></li>`)).join('');
  const before = chapter.sections[at - 1];
  const after = chapter.sections[at + 1];
  return {
    list: `<details class="chapter-list"><summary>${escapeHTML(chapter.no ? `Chapter ${chapter.no} — ${chapter.title}` : chapter.title)}<span class="count"> · all ${chapter.sections.length} sections of the chapter</span></summary><ul>${items}</ul></details>`,
    foot: `${short}<nav class="section-nav" aria-label="Sections of the chapter">${before ? `<a class="btn" href="${link(before)}">&lsaquo; ${name(before)}</a>` : '<span></span>'}${after ? `<a class="btn next" href="${link(after)}">${name(after)} &rsaquo;</a>` : '<span></span>'}</nav>`,
  };
}

/** Any section of the commentary, read from the chapter list of a cited one. */
function renderCommentarySection(section, options = {}) {
  const base = { document: { source_table: 'CLASE_Commentary', record_id: section.id, title: section.title, law_title: 'Guide to Companies Act 2013', sections: section.no ? `Section ${section.no}` : null }, chunks: [] };
  const { details } = withCommentaryText(base, section);
  return renderCitationPage(details, { ...options, browse: true });
}

/**
 * Shown when the source can no longer be loaded. The reader still gets the passage the
 * answer cited, which the chat passes along with the link.
 */
function renderCitationNotFound({ theme, sourceTable, highlightText, title, embed = false }) {
  const passage = collapse(repairLostCharacters(highlightText));
  const body = `      <div class="header-bar">
        <span class="badge">${escapeHTML(sourceTypeLabel(sourceTable, /book/i.test(String(sourceTable || ''))))}</span>
        <h1 class="document-title">${escapeHTML(collapse(title) || 'Cited source')}</h1>
      </div>
      <div class="cite-banner"><span>${passage ? 'Passage cited in the answer' : 'This source could not be opened just now. Please try again in a moment.'}</span></div>
      <div class="content-body">${passage ? `<section class="passage cited" id="cited-focus"><div class="para"><div class="ptext">${escapeHTML(passage)}</div></div></section>` : ''}</div>`;
  return pageShell({ title: collapse(title) || 'Cited source', theme, body, embed });
}

module.exports = {
  withFullText,
  prepareCitation,
  renderCitationPage,
  renderCommentarySection,
  renderCitationNotFound,
  wordsOf,
  findCitedChunks,
  escapeHTML,
  // for tests
  joinChunks,
  paragraphs,
};
