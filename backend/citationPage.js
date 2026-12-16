/**
 * citationPage.js
 *
 * The page a reader sees when they open a cited source (beside the answer, or in its own tab).
 *
 * By default it shows ONLY what the answer relied on: the source's name and details at the top
 * (case name, citation, court, bench, date; author for articles), then each cited passage under
 * the heading it belongs to (the section of an Act, the Synopsis of a case, ...). Judgments are
 * set out as numbered paragraphs. `full: true` shows the whole text with the cited passages
 * marked, for the reader who asks for it.
 *
 * The stored chunks of a record overlap and are cut mid-word, so the record's text is rebuilt
 * first and split into real paragraphs; a cited passage is then always whole paragraphs.
 */

const { repairLostCharacters, sourceTypeLabel, cleanBookTitle, supportTokens, supportScore } = require('./citations');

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
const SECTION_HEADING = /^(\d{1,3}[A-Z]{0,4})\.\s+(.{2,200})$/;
// Amendment footnotes ("6. Enforced w.e.f. 01.04.2014 vide Notification …") look like section
// headings but are not.
const AMENDMENT_NOTE = /^\d{1,3}[A-Z]{0,4}\.\s+(?:Enforced|Substituted|Inserted|Omitted|Added|Renumbered|Re-?numbered|Amended|Deleted|Subs\.|Ins\.|Words?\b|The words\b|Proviso\b|Clause\b|Sub-section\b)|\bw\.e\.f\.|\bvide\s+(?:Notification|Act|the)\b/i;

function splitPoints(text, kind) {
  const cuts = new Set([0]);
  const add = (re) => { re.lastIndex = 0; let m; while ((m = re.exec(text)) !== null) { cuts.add(m.index); if (m[0] === '') re.lastIndex += 1; } };
  // A line break followed by a lower-case word continues the sentence (a break in the stored text).
  if (kind === 'book') add(/\n\s*\n/g);
  else add(/\n(?!\s*\p{Ll})/gu);
  if (kind === 'case') {
    add(CATCHWORDS_INSIDE);
    add(AFTER_HELD);
    add(/(?<=[.?!]["”’)]?\s+)(?=(?:SYNOPSIS|COMMENTS?|Synopsis|Comments)\s+[A-Z])/g);
  }
  if (kind === 'legislation') add(SECTION_HEAD_INLINE);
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
    if (kind === 'legislation' && SECTION_HEADING.test(body) && !/[.;:]$/.test(body) && body.length <= 200 && !AMENDMENT_NOTE.test(body)) { push(start, end, 'section'); continue; }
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

// Judgments are numbered paragraph by paragraph. Where the text carries its own numbers
// ("1. The appellant ..."), those are used.
function numberParagraphs(paras) {
  const body = paras.filter((p) => p.kind !== 'heading' && p.kind !== 'section');
  const native = body.map((p) => { const m = p.text.match(/^(\d{1,3})\.\s+(?=\S)/); return m ? Number(m[1]) : null; });
  const numbered = native.filter((n) => n !== null);
  const useNative = numbered.length >= 3 && numbered.every((n, i) => i === 0 || n > numbered[i - 1]);
  let counter = 0;
  body.forEach((p, i) => {
    if (useNative) {
      if (native[i] !== null) { p.number = native[i]; p.text = p.text.replace(/^\d{1,3}\.\s+/, ''); }
    } else {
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

// Of several cited chunks, the one that best matches the sentence the reader clicked from.
function pickFocusChunk(chunks, citedPositions, claim) {
  if (!citedPositions.length) return -1;
  if (!claim || citedPositions.length === 1) return citedPositions[0];
  const claimTokens = supportTokens(claim);
  let best = citedPositions[0];
  let bestScore = -1;
  for (const position of citedPositions) {
    const score = supportScore(claimTokens, supportTokens(chunks[position].full_text || chunks[position].text));
    if (score > bestScore) {
      best = position;
      bestScore = score;
    }
  }
  return best;
}

function overlaps(p, range) {
  const shared = Math.min(p.end, range.end) - Math.max(p.start, range.start);
  if (shared <= 0) return false;
  return shared >= 15 || shared >= (p.end - p.start) / 2;
}

const SENTENCE_SPLIT_RE = /(?<=[.;:?!])\s+(?=[A-Z(“"\d])/;

// Inside the cited passage, the sentences closest to the claim get the stronger highlight.
function claimSentenceSet(texts, claim) {
  const matches = new Set();
  if (!claim) return matches;
  const claimTokens = supportTokens(claim);
  if (claimTokens.size < 3) return matches;
  const scored = [];
  for (const text of texts) {
    for (const sentence of String(text).split(SENTENCE_SPLIT_RE)) {
      const clean = collapse(sentence);
      if (clean.length < 25) continue;
      scored.push({ sentence: clean, score: supportScore(claimTokens, supportTokens(clean)) });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  for (const item of scored.slice(0, 2)) {
    if (item.score >= 0.3) matches.add(item.sentence);
  }
  return matches;
}

// ---------------------------------------------------------------------------
// HTML
// ---------------------------------------------------------------------------

function inlineHTML(text, strong, kind) {
  const sentences = strong && strong.size ? text.split(SENTENCE_SPLIT_RE) : [text];
  return sentences.map((sentence) => {
    let html = escapeHTML(kind === 'catchwords' ? sentence.replace(/\s+-\s+/g, ' – ') : sentence)
      // "2[a term ...": the number of the amendment footnote, printed small.
      .replace(/(^|[\s(“"])(\d{1,2})\[/g, '$1<sup class="fn">$2</sup>[')
      // "[Paras 14 -16]": the paragraphs of the judgment a headnote comes from.
      .replace(/\[\s*(Paras?)\s*([^\]]{1,40}?)\s*\]/g, (_, word, refs) => `<span class="para-ref" title="Paragraphs of the judgment">${word === 'Para' ? 'Para' : 'Paras'} ${escapeHTML(refs.replace(/\s*-\s*/g, '–').replace(/&amp;/g, '&'))}</span>`)
      .replace(/\b(Held, (?:yes|no)\b)/g, '<strong class="held">$1</strong>');
    if (strong && strong.has(collapse(sentence))) html = `<mark class="claim-match">${html}</mark>`;
    return html;
  }).join(' ');
}

function sectionWord(instrumentType, title) {
  const t = `${instrumentType || ''} ${title || ''}`;
  if (/\bregulations?\b/i.test(t)) return 'Regulation';
  if (/\brules?\b/i.test(t)) return 'Rule';
  return 'Section';
}

function paragraphHTML(p, { strong, numbered, word }) {
  if (p.kind === 'heading') return `<h3 class="doc-heading">${escapeHTML(chapterText(p.text))}</h3>`;
  if (p.kind === 'section') {
    const m = p.text.match(SECTION_HEADING);
    return `<h3 class="doc-heading section-heading"><span class="sec-no">${escapeHTML(`${word} ${m[1]}`)}</span>${escapeHTML(m[2])}</h3>`;
  }
  const cls = p.kind === 'para' ? 'para' : `para ${p.kind}`;
  // The catchwords are an index of the case, not its words: they are never marked.
  const body = inlineHTML(p.text, p.kind === 'catchwords' ? null : strong, p.kind);
  if (numbered && p.number != null) {
    return `<div class="${cls} numbered"><span class="pnum" aria-label="Paragraph ${p.number}">${p.number}</span><div class="ptext">${body}</div></div>`;
  }
  return `<div class="${cls}"><div class="ptext">${body}</div></div>`;
}

/**
 * The heading a passage sits under, for a passage shown on its own: the section of an Act it
 * belongs to, the part of a case report (Synopsis, Comments), or the nearest heading.
 */
function contextFor(paras, firstIndex, { isCase, isLegislation, word, sectionHint }) {
  for (let i = firstIndex - 1; i >= 0; i -= 1) {
    const p = paras[i];
    if (isLegislation && p.kind === 'section') {
      const m = p.text.match(SECTION_HEADING);
      return { label: `${word} ${m[1]}`, text: m[2], continued: true };
    }
    if (p.kind === 'heading') {
      // Some Act texts were indexed without their section numbers: the answer still knows the
      // section (from the source title), so name it rather than only the chapter.
      if (isLegislation && sectionHint) return { label: sectionHint, text: chapterText(p.text), continued: false };
      return { label: null, text: chapterText(p.text), continued: false };
    }
  }
  if (isLegislation && sectionHint) return { label: sectionHint, text: '', continued: false };
  if (isCase) return { label: null, text: 'Headnotes', continued: false };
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
    .passage.cited { background:var(--cite-bg); border-left:4px solid var(--cite-border); border-radius:0 10px 10px 0; padding:14px 18px 6px; margin:0 0 22px; }
    .full .passage.cited { margin:14px 0 18px -18px; }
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
    mark.claim-match { background:var(--claim-bg); color:var(--claim-text); padding:1px 2px; border-radius:3px; box-decoration-break:clone; -webkit-box-decoration-break:clone; }
    .page-label { font:700 0.72rem 'Inter', system-ui, sans-serif; text-transform:uppercase; letter-spacing:0.08em; color:var(--muted); margin:0 0 8px; }
    .doc-note { font:500 0.84rem 'Inter', system-ui, sans-serif; color:var(--muted); padding:12px 36px 16px; border-top:1px solid var(--border); display:flex; justify-content:space-between; gap:12px; flex-wrap:wrap; align-items:center; }
    .doc-note a { color:var(--primary); font-weight:600; text-decoration:none; }
    .doc-note a:hover { text-decoration:underline; }
    .footer-actions { display:flex; justify-content:space-between; align-items:center; gap:12px; padding:16px 36px; background:var(--bg); border-top:1px solid var(--border); font-size:0.8rem; color:var(--muted); }
    @media (max-width:640px) { .top-nav { padding:0 14px; } .header-bar, .meta-grid, .cite-banner, .content-body, .doc-note, .footer-actions { padding-left:18px; padding-right:18px; } .document-title { font-size:1.3rem; } .full .passage.cited { margin-left:-10px; } }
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
    body.embed .full .passage.cited { margin-left:-12px; }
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
        window.scrollTo({ top: Math.max(0, top), behavior: smooth ? 'smooth' : 'auto' });
        update();
      }
      if (prev) prev.addEventListener('click', function () { show(position - 1, true); });
      if (next) next.addEventListener('click', function () { show(position + 1, true); });
      var jump = document.getElementById('jumpToCited');
      if (jump) jump.addEventListener('click', function () { show(position, true); });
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
 * @param {Object} details   { document, chunks, complete } from search_documents.py get_citation
 * @param {Object} options   { theme, citedIds, highlightText, claim, embed, full, fullUrl, citedUrl, author }
 */
function renderCitationPage(details, options = {}) {
  const doc = details.document || {};
  const chunks = Array.isArray(details.chunks) ? details.chunks : [];
  const isBook = Boolean(doc.is_book);
  const table = String(doc.source_table || '');
  const isCase = /case/i.test(table);
  const isLegislation = /legis/i.test(table);
  const typeLabel = doc.instrument_type || sourceTypeLabel(doc.source_table, isBook);
  const title = repairLostCharacters(isBook ? cleanBookTitle(doc.title) : collapse(doc.title)) || 'Source document';
  const word = sectionWord(doc.instrument_type, doc.title);
  const sectionHint = isLegislation ? sectionFromTitle(options.title) : '';

  const citedPositions = findCitedChunks(chunks, options.citedIds, options.highlightText);
  const focusChunk = pickFocusChunk(chunks, citedPositions, options.claim);

  const kind = isBook ? 'book' : isCase ? 'case' : isLegislation ? 'legislation' : 'other';
  const { text, ranges } = joinChunks(chunks, { reflow: isBook });
  const paras = paragraphs(text, kind);
  if (isCase) numberParagraphs(paras);
  const citedRanges = citedPositions.map((p) => ranges[p]);
  const focusRange = focusChunk >= 0 ? ranges[focusChunk] : null;
  paras.forEach((p) => {
    p.cited = citedRanges.some((r) => overlaps(p, r));
    p.focus = Boolean(focusRange && overlaps(p, focusRange));
    if (isBook) {
      const at = ranges.findIndex((r) => p.start < r.end && p.end > r.start);
      p.page = at >= 0 ? chunks[at].page : null;
    }
  });

  // Passages: runs of cited paragraphs. A heading between two cited paragraphs, or right
  // before one, belongs to the passage.
  const groups = [];
  let current = null;
  paras.forEach((p, i) => {
    const leadsIn = (p.kind === 'heading' || p.kind === 'section') && paras[i + 1] && paras[i + 1].cited;
    if (p.cited || leadsIn) {
      if (!current) { current = { first: i, items: [] }; groups.push(current); }
      current.items.push(p);
    } else {
      current = null;
    }
  });
  let focusGroup = groups.findIndex((g) => g.items.some((p) => p.focus));
  if (focusGroup < 0) focusGroup = 0;

  const showFull = options.full === true || !groups.length;
  const numbered = isCase;
  const strongFor = (group) => claimSentenceSet(group.items.filter((p) => p.kind !== 'catchwords').map((p) => p.text), options.claim);

  let content = '';
  if (showFull) {
    let lastPage = null;
    const groupAt = new Map(groups.map((g, gi) => [g.first, gi]));
    for (let i = 0; i < paras.length; i += 1) {
      const p = paras[i];
      if (isBook && p.page != null && p.page !== lastPage) {
        lastPage = p.page;
        content += `<div class="page-label">Page ${escapeHTML(p.page)}${doc.total_pages ? ` of ${escapeHTML(doc.total_pages)}` : ''}</div>`;
      }
      if (groupAt.has(i)) {
        const gi = groupAt.get(i);
        const group = groups[gi];
        const strong = gi === focusGroup ? strongFor(group) : null;
        content += `<section class="passage cited"${gi === focusGroup ? ' id="cited-focus"' : ''}>${group.items.map((q) => paragraphHTML(q, { strong, numbered, word })).join('')}</section>`;
        i += group.items.length - 1;
        continue;
      }
      content += paragraphHTML(p, { strong: null, numbered, word });
    }
  } else {
    groups.forEach((group, gi) => {
      if (gi > 0 && group.first > groups[gi - 1].first + groups[gi - 1].items.length) content += '<div class="gap" aria-hidden="true">• • •</div>';
      const startsWithHeading = group.items[0].kind === 'heading' || group.items[0].kind === 'section';
      const hasSection = group.items.some((p) => p.kind === 'section');
      let ctx = startsWithHeading ? null : contextFor(paras, group.first, { isCase, isLegislation, word, sectionHint });
      if (!ctx && sectionHint && !hasSection && !startsWithHeading) ctx = { label: sectionHint, text: '', continued: false };
      const page = isBook && group.items[0].page != null ? `<div class="page-label">Page ${escapeHTML(group.items[0].page)}</div>` : '';
      const ctxHTML = ctx ? `<div class="ctx">${ctx.label ? `<span class="ctx-label">${escapeHTML(ctx.label)}</span>` : ''}<span class="ctx-text">${escapeHTML(ctx.text)}</span>${ctx.continued ? '<span class="ctx-more">(continued)</span>' : ''}</div>` : '';
      const strong = gi === focusGroup ? strongFor(group) : null;
      content += `<section class="passage cited"${gi === focusGroup ? ' id="cited-focus"' : ''}>${page}${ctxHTML}${group.items.map((p) => paragraphHTML(p, { strong, numbered, word })).join('')}</section>`;
    });
  }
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
    metaItem(isBook ? 'Topic' : 'Section', sections || sectionHint || null),
    metaItem('Subject', !isBook && doc.subject && doc.subject !== doc.title ? collapse(doc.subject) : null),
  ].join('');

  const many = groups.length > 1;
  let banner;
  if (!groups.length) {
    banner = '<div class="cite-banner"><span>Full text of the cited source.</span></div>';
  } else if (showFull) {
    banner = '<div class="cite-banner">' +
      `<span>${many ? `The ${groups.length} passages cited in the answer are highlighted.` : 'The passage cited in the answer is highlighted.'}</span>` +
      '<span class="nav-actions"><button class="btn" id="jumpToCited" type="button">Go to cited passage</button>' +
      (many ? '<button class="btn" id="prevCited" type="button" aria-label="Previous passage">&lsaquo;</button><button class="btn" id="nextCited" type="button" aria-label="Next passage">&rsaquo;</button>' : '') +
      '</span></div>';
  } else {
    banner = '<div class="cite-banner">' +
      `<span>${many ? 'Passages cited in the answer' : 'Passage cited in the answer'}</span>` +
      (many ? `<span class="nav-actions"><span class="count" id="citedCount">Passage 1 of ${groups.length}</span><button class="btn" id="prevCited" type="button" aria-label="Previous passage">&lsaquo;</button><button class="btn" id="nextCited" type="button" aria-label="Next passage">&rsaquo;</button></span>` : '') +
      '</div>';
  }

  let note = '';
  const switchLink = showFull
    ? (groups.length && options.citedUrl ? `<a href="${escapeHTML(options.citedUrl)}">Show only the cited ${many ? 'passages' : 'passage'}</a>` : '')
    : (options.fullUrl ? `<a href="${escapeHTML(options.fullUrl)}" target="_blank" rel="noopener">Read the full ${isCase ? 'case report' : 'text'} &#8599;</a>` : '');
  const noteText = showFull && details.complete === false ? 'This is a very long document, so the part around the cited passage is shown.' : '';
  if (switchLink || noteText) note = `<div class="doc-note"><span>${escapeHTML(noteText)}</span>${switchLink}</div>`;

  const body = `      <div class="header-bar">
        <span class="badge">${escapeHTML(typeLabel)}</span>
        <h1 class="document-title">${escapeHTML(title)}</h1>
        ${subtitle ? `<div class="document-subtitle">${escapeHTML(subtitle)}</div>` : ''}
      </div>
      ${meta ? `<div class="meta-grid">${meta}</div>` : ''}
      ${banner}
      <div class="content-body${showFull ? ' full' : ''}">${content}</div>
      ${note}`;

  return pageShell({ title, theme: options.theme, body, typeLabel, embed: options.embed, mode: showFull ? 'full' : 'cited' });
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
  renderCitationPage,
  renderCitationNotFound,
  findCitedChunks,
  escapeHTML,
  // for tests
  joinChunks,
  paragraphs,
};
