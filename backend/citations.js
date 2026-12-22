/**
 * citations.js
 *
 * Turns the retrieved chunks and the model's draft answer into what the chat shows:
 *   - the numbered context block the model answers from ([Source N] per retrieved chunk)
 *   - an answer whose inline markers are [1], [2] ... matching a numbered source list
 *   - a source list holding only the documents the answer actually cites, numbered in the order
 *     the answer first cites them ([1] is the first citation in the text)
 *
 * Everything here is pure (no network, no database) so it can be unit-tested.
 */

const { plainMarkers, cleanReferences } = require('./answerPresentation');
const { laterTreatmentOf } = require('./laterTreatment');

// What the model writes when nothing on point was found. The reader never sees this sentence
// as it is: noAnswer.js turns it into a reply that says what was searched and how to rephrase.
const NO_ANSWER_TEXT = "I couldn't find authority on this in the CLA database.";
// The client's wording (Dec 2026). The chat shows it in small grey type under the answer.
const DISCLAIMER_TEXT = 'The information provided by CLAonline is for legal research purposes only and does not constitute legal advice. Users should verify all content against the relevant primary sources before relying on it.';
// A disclaimer line of any wording, old or new ("This is legal research, not legal advice.").
const DISCLAIMER_LINE_RE = /^[ \t>*_]*[^\n]{0,80}\b(?:not legal advice|does not constitute legal advice)\b[^\n]*$/gim;

const SOURCE_TYPE_LABELS = [
  [/legis/i, 'Legislation'],
  [/case/i, 'Case law'],
  [/notif/i, 'Notification'],
  [/circ/i, 'Circular'],
  [/comm/i, 'Commentary'],
  [/proc/i, 'Procedure'],
  [/art/i, 'Article'],
  [/query/i, 'Expert query'],
  [/book/i, 'Book'],
];

// Sources shown when the model answered from the context but wrote no inline markers.
const UNCITED_FALLBACK_SOURCES = 3;
const EXCERPT_LENGTH = 320;
const PASSAGE_TEXT_LENGTH = 1600;

function isNoAnswer(text) {
  return /could(?:n['’]t| not) find (?:any )?authority/i.test(String(text || ''));
}

function sourceTypeLabel(sourceTable, isBook) {
  if (isBook) return 'Book';
  const table = String(sourceTable || '');
  for (const [pattern, label] of SOURCE_TYPE_LABELS) {
    if (pattern.test(table)) return label;
  }
  return table || 'Source';
}

function isBookResult(r) {
  return Boolean(r && (r.is_book || r.source_table === 'CLA Books' || r.database_source === 'Pinecone_Books'));
}

// The source data has characters that were lost before indexing and now read as U+FFFD.
// Restore the likeliest punctuation so excerpts and source pages read cleanly.
function repairLostCharacters(text) {
  return String(text || '')
    .replace(/(\p{L})�(\p{L})/gu, '$1’$2')
    .replace(/�(?=\p{L}|\d)/gu, '“')
    .replace(/(?<=\p{L}|\d|[.,;:)])�/gu, '”')
    .replace(/\s�(?=\s|$)/gu, ' —')
    .replace(/�/g, '');
}

function collapseWhitespace(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

// Passage text of a retrieved chunk without the "[Table | Title: ... ]" context header.
function chunkBody(r) {
  if (!r) return '';
  if (typeof r.chunk_body === 'string' && r.chunk_body.trim()) return r.chunk_body;
  const text = String(r.chunk_text || r.content || r.text || '');
  if (!text.startsWith('[')) return text;
  const end = text.indexOf(']\n');
  return end === -1 ? text : text.slice(end + 1).replace(/^[\r\n]+/, '');
}

function truncateAtSentence(text, maxLength = EXCERPT_LENGTH) {
  const clean = collapseWhitespace(repairLostCharacters(text));
  if (clean.length <= maxLength) return clean;
  const slice = clean.slice(0, maxLength);
  const lastSentenceEnd = Math.max(slice.lastIndexOf('. '), slice.lastIndexOf('; '), slice.lastIndexOf('? '));
  if (lastSentenceEnd > maxLength * 0.5) return slice.slice(0, lastSentenceEnd + 1).trim();
  const lastSpace = slice.lastIndexOf(' ');
  return `${(lastSpace > 0 ? slice.slice(0, lastSpace) : slice).trim()}…`;
}

function cleanBookTitle(name) {
  return collapseWhitespace(String(name || '').replace(/\.pdf$/i, '').replace(/_PRINT(?:\s*\(\d+\))?(?:_\d+)?$/i, '').replace(/_/g, ' '));
}

// The name a reader would recognise the source by.
function displayTitle(r) {
  const title = collapseWhitespace(r.doc_title || r.law_title || r.subject || '');
  if (isBookResult(r)) return cleanBookTitle(r.doc_title || r.file_name || 'CLA reference book');
  if (isLegislation(r)) {
    const provision = provisionOf(r);
    return provision && !title.toLowerCase().includes(provision.toLowerCase()) ? `${title}, ${provision}` : title;
  }
  const table = String(r.source_table || '');
  if (/case/i.test(table) && r.citation && !title.includes(r.citation)) return `${title} ${r.citation}`;
  if (/comm/i.test(table) && r.law_title && r.law_title !== r.doc_title) {
    return `${collapseWhitespace(r.law_title)} — ${collapseWhitespace(r.sections || title)}`;
  }
  return title || `${table} #${r.record_id}`;
}

// How a book is named in the source list: the client asked for the author up front
// ("Publication by Dr. K R Chandratre titled ...").
function bookSourceTitle(r) {
  const title = cleanBookTitle(r.doc_title || r.file_name || 'CLA reference book');
  return r.author ? `Publication by ${r.author} titled “${title}”` : title;
}

// The person who wrote a book, article or expert answer, as the reader should see the name
// ("P M BAKSHI" -> "P M Bakshi"). Null for everything else: CLA's own commentary (the Guide to
// the Companies Act) and procedure notes are editorial and name nobody.
function authorOf(r) {
  if (!r || !r.author) return null;
  if (!isBookResult(r) && !/article|query/i.test(String(r.source_table || ''))) return null;
  const name = collapseWhitespace(repairLostCharacters(r.author));
  if (!/\p{L}{2}/u.test(name)) return null;
  if (name !== name.toUpperCase()) return name;
  return name.toLowerCase().replace(/(^|[\s.'-])(\p{L})/gu, (_, sep, letter) => sep + letter.toUpperCase());
}

// The surname of each person in an author line ("Aditya Gupta, Varun Mansinghka").
function authorSurnames(r) {
  return String(authorOf(r) || '').split(/\s*(?:,|&|\band\b)\s*/i)
    .map((name) => name.trim().split(/\s+/).pop())
    .filter((name) => name && name.replace(/[^\p{L}]/gu, '').length >= 3);
}

function namesAuthor(text, r) {
  return authorSurnames(r).some((surname) => new RegExp(`(?<!\\p{L})${surname.replace(/[^\p{L}\p{N}]/gu, '\\$&')}(?!\\p{L})`, 'iu').test(String(text || '')));
}

function isLegislation(r) {
  return /legis/i.test(String((r && r.source_table) || ''));
}

// The unit a provision of this instrument is numbered in.
function provisionUnit(title) {
  const t = String(title || '');
  if (/\bregulations?\b/i.test(t)) return 'Regulation';
  if (/\brules?\b/i.test(t)) return 'Rule';
  if (/\b(?:order|scheme)\b/i.test(t) && !/\bact\b/i.test(t)) return 'Paragraph';
  return 'Section';
}

// The provision a legislation chunk sets out: the resolver's reference when it has one, else
// the number the chunk opens with ("23. Offences and penalties ..."). Null when the chunk
// does not open a numbered provision (a chapter heading, the middle of a long section).
function provisionOf(r) {
  if (!r || !isLegislation(r)) return null;
  if (r.provision_ref) return collapseWhitespace(r.provision_ref);
  if (r.pinpoint_provision) return r.pinpoint_provision;
  const unit = provisionUnit(r.doc_title || r.law_title);
  const body = collapseWhitespace(chunkBody(r)).slice(0, 200);
  const opening = body.match(/^(?:\[?\s*)?(\d{1,3}[A-Z]{0,3})\s*\.\s*(?:\[|\(|[A-Z“"])/);
  if (opening) {
    // "2.Any surplus arising ..." inside rule 7 is an item of a list, not rule 2: provisions
    // run upwards, so a number below the provision the chunk lies in opens nothing.
    const within = parseInt(r.provision_start, 10);
    if (!(within > parseInt(opening[1], 10))) return `${unit} ${opening[1]}`;
  }
  // Recovered from the provision's heading (legislation_sections.py): the chunk lies wholly
  // inside one provision. One that runs into the next is settled by the answer's wording.
  if (r.provision_start && !(r.provision_inside || []).length) return `${unit} ${r.provision_start}`;
  return null;
}

// The provisions a chunk spans, from its heading lookup: where it starts and any that open in it.
function provisionCandidates(r) {
  const unit = provisionUnit(r.doc_title || r.law_title);
  return [r.provision_start, ...(r.provision_inside || [])].filter(Boolean).map((n) => `${unit} ${n}`);
}

/**
 * The cited legislation chunks that carry no provision number, for the heading lookup.
 * @returns {Array<{id, record_id, chunk_index, file_name, body}>}
 */
function chunksNeedingProvision(answerText, results = []) {
  const cited = new Set();
  MARKER_RUN_RE.lastIndex = 0;
  let match;
  while ((match = MARKER_RUN_RE.exec(String(answerText || ''))) !== null) {
    for (const n of numbersInMarkerRun(match[0])) cited.add(n - 1);
  }
  return [...cited].map((idx) => results[idx]).filter((r) => r && isLegislation(r) && !r.provision_ref && !r.pinpoint_provision && !r.provision_start)
    .map((r) => ({
      id: r.embedding_id || r.id,
      record_id: r.record_id,
      chunk_index: Number.isFinite(Number(r.chunk_index)) ? Number(r.chunk_index) : Number(String(r.embedding_id || '').split('|').pop()),
      file_name: r.file_name,
      body: chunkBody(r),
    }))
    .filter((item) => item.id && item.file_name && Number.isFinite(item.chunk_index));
}

/** Copies the heading lookup's answer onto the results ({id: {start, inside}}). */
function applyProvisionHints(results = [], hints = {}) {
  if (!hints || typeof hints !== 'object') return results;
  for (const r of results) {
    const hint = r && hints[r.embedding_id || r.id];
    if (!hint) continue;
    r.provision_start = hint.start || null;
    r.provision_inside = Array.isArray(hint.inside) ? hint.inside : [];
  }
  return results;
}

// Chunks of the same document (or the same book page, or the same provision of an Act) are
// one source, so a citation points at the provision rather than the whole Act.
function documentKey(r) {
  if (isBookResult(r)) return `book|${r.file_name || r.doc_title}|${r.page_number || r.parent_id || ''}`;
  const provision = provisionOf(r);
  if (provision) return `${r.source_table}|${r.record_id}|${provision.toLowerCase()}`;
  return `${r.source_table}|${r.record_id}`;
}

// A legislation chunk with no provision number of its own (the heading or the sub-sections
// of a section, without its number) takes the provision the answer names when citing it
// ("under section 166 ... [3]"): every sentence that cites the chunk and names exactly one
// provision must name the same one. Where the chunk text does contain provision numbers, the
// named one has to be among them.
function pinpointFromSentences(chunks, markerPlan, answer) {
  const tallies = new Map();
  // Sentences citing a chunk, by the one provision each names: a chunk that opens in section 140
  // and also holds section 142 is cited for section 142 when that is what the sentences are about.
  const votes = new Map();
  for (const marker of markerPlan) {
    const sentence = sentenceBefore(answer, marker.start);
    const refs = [...sentence.matchAll(/\b(section|regulation|rule|paragraph)s?\s+(\d{1,3}[A-Z]{0,3})\b/gi)];
    const distinct = [...new Set(refs.map((r) => `${r[1][0].toUpperCase()}${r[1].slice(1).toLowerCase().replace(/s$/, '')} ${r[2]}`))];
    if (distinct.length !== 1) continue;
    for (const idx of marker.chunkIndices) {
      const r = chunks[idx];
      if (r && isLegislation(r) && provisionOf(r)) {
        if (!votes.has(idx)) votes.set(idx, []);
        votes.get(idx).push(distinct[0]);
      }
      if (!r || !isLegislation(r) || provisionOf(r)) continue;
      if (!tallies.has(idx)) tallies.set(idx, new Set());
      tallies.get(idx).add(distinct[0]);
    }
  }
  for (const [idx, names] of votes) {
    const current = provisionOf(chunks[idx]);
    const provision = names.find((n) => names.filter((x) => x === n).length > names.length / 2);
    if (!provision || current.toLowerCase().startsWith(provision.toLowerCase())) continue;
    const [unit, number] = provision.split(' ');
    if (names.includes(current) || current.split(' ')[0].replace(/s$/, '') !== unit) continue;
    // Only when the chunk holds that provision's own heading ("142. Cognisance of offences").
    if (new RegExp(`(?:^|[\\s\\[.;])${number}\\s*\\.\\s*(?:\\d{0,2}\\[|\\()?[A-Z\u201c"]`).test(chunkBody(chunks[idx]))) {
      chunks[idx] = { ...chunks[idx], provision_ref: provision };
    }
  }
  for (const [idx, named] of tallies) {
    if (named.size !== 1) continue;
    const provision = [...named][0];
    const number = provision.split(' ')[1];
    const candidates = provisionCandidates(chunks[idx]);
    if (candidates.length) {
      const chosen = candidates.find((c) => c.split(' ')[1] === number);
      if (chosen) chunks[idx] = { ...chunks[idx], pinpoint_provision: chosen };
      continue;
    }
    const body = chunkBody(chunks[idx]);
    const numbered = /(?:^|\s)(?:section|regulation|rule)\s+\d|^\s*\d{1,3}[A-Z]{0,3}\s*\./i.test(body);
    if (numbered && !new RegExp(`(?:^|[^0-9])${number}(?![0-9])`).test(body)) continue;
    chunks[idx] = { ...chunks[idx], pinpoint_provision: provision };
  }

  // A chunk that runs from one provision into the next and was not settled by the wording is
  // cited for both ("Sections 68 and 69").
  for (let idx = 0; idx < chunks.length; idx += 1) {
    const r = chunks[idx];
    if (!r || provisionOf(r)) continue;
    const candidates = provisionCandidates(r);
    if (candidates.length === 1) chunks[idx] = { ...r, pinpoint_provision: candidates[0] };
    else if (candidates.length > 1) {
      const unit = candidates[0].split(' ')[0];
      const numbers = candidates.map((c) => c.split(' ')[1]);
      chunks[idx] = { ...r, pinpoint_provision: `${unit}s ${numbers.slice(0, -1).join(', ')} and ${numbers[numbers.length - 1]}` };
    }
  }

  // A chunk still without a provision that is only ever cited alongside one provision of the
  // same instrument ("... section 169 ... [5][7]", where [7] is Section 169 of that chapter)
  // is cited for that provision: it joins it rather than listing the bare Act a second time.
  const partners = new Map();
  for (const marker of markerPlan) {
    for (const idx of marker.chunkIndices) {
      const r = chunks[idx];
      if (!r || !isLegislation(r) || provisionOf(r)) continue;
      const doc = `${r.source_table}|${r.record_id}`;
      const named = new Set(marker.chunkIndices
        .map((other) => chunks[other])
        .filter((o) => o && o !== r && isLegislation(o) && `${o.source_table}|${o.record_id}` === doc)
        .map(provisionOf)
        .filter(Boolean));
      if (!partners.has(idx)) partners.set(idx, []);
      partners.get(idx).push(named);
    }
  }
  for (const [idx, perMarker] of partners) {
    if (perMarker.some((named) => named.size !== 1)) continue;
    const all = new Set(perMarker.map((named) => [...named][0]));
    if (all.size === 1) chunks[idx] = { ...chunks[idx], pinpoint_provision: [...all][0] };
  }
}

function relevanceOf(r) {
  for (const value of [r.cohere_relevance_score, r.backend_relevance_score, r.score]) {
    if (Number.isFinite(value)) return value;
  }
  return 0;
}

function rankingScoreOf(r) {
  return Number.isFinite(r.backend_relevance_score) ? r.backend_relevance_score : relevanceOf(r);
}

/**
 * The numbered context the model answers from. Source N is results[N - 1].
 */
function buildContextBlock(results) {
  return (results || []).map((r, idx) => formatContextPassage(r, idx + 1)).join('\n\n---\n\n');
}

/**
 * One passage of the context, labelled "[Source <number>]", with its type, title, authority
 * and currency lines and its text.
 */
function formatContextPassage(r, number) {
  const parts = [`[Source ${number}]`, `Type: ${sourceTypeLabel(r.source_table, isBookResult(r))}`, `Title: "${displayTitle(r)}"`];
  if (authorOf(r)) parts.push(`Author: ${authorOf(r)}`);
  if (r.provision_ref) parts.push(`Provision: ${r.provision_ref}`);
  if (r.sections && !/^(general|\d+)$/i.test(String(r.sections).trim())) parts.push(`Sections: ${collapseWhitespace(r.sections)}`);
  if (isBookResult(r) && (r.page_number || r.parent_id)) parts.push(`Page: ${r.page_number || r.parent_id}`);
  if (r.doc_date && !/legis/i.test(String(r.source_table || '')) && !isBookResult(r)) parts.push(`Date: ${String(r.doc_date).slice(0, 10)}`);
  const lines = [parts.join(' | ')];
  // How much the passage counts and whether it is current law (set by legalAuthority.js).
  if (r.defined_term) lines.push(`Statutory definition of: "${r.defined_term}"`);
  if (r.authority_label) lines.push(`Authority: ${r.authority_label}`);
  if (r.currency_note) lines.push(`Currency: ${r.currency_note}`);
  const later = laterTreatmentOf(r);
  if (later) lines.push(`Later treatment: ${later}`);
  lines.push(`Content: ${chunkBody(r)}`);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Inline markers
// ---------------------------------------------------------------------------

// [Source 3], [Sources 3, 4], [Source 3, Source 4], [3], [3, 4], [3-5] and runs of them.
// One or two digits only, so law-report years such as [2013] are never read as a marker.
const MARKER_BODY = '(?:Sources?\\s*)?\\d{1,2}(?:\\s*(?:,|;|&|and|-|\\u2013)\\s*(?:Sources?\\s*)?\\d{1,2})*';
const MARKER_RUN_RE = new RegExp(`\\s*(?:\\[\\s*${MARKER_BODY}\\s*\\]\\s*)+`, 'gi');
const SINGLE_MARKER_RE = new RegExp(`\\[\\s*(${MARKER_BODY})\\s*\\]`, 'gi');

function numbersInMarkerRun(run) {
  const numbers = [];
  SINGLE_MARKER_RE.lastIndex = 0;
  let match;
  while ((match = SINGLE_MARKER_RE.exec(run)) !== null) {
    const body = match[1];
    const rangeRe = /(\d{1,2})\s*(?:-|–)\s*(?:Sources?\s*)?(\d{1,2})/g;
    let range;
    const covered = new Set();
    while ((range = rangeRe.exec(body)) !== null) {
      const from = Number(range[1]);
      const to = Number(range[2]);
      if (to >= from && to - from <= 6) {
        for (let n = from; n <= to; n += 1) numbers.push(n);
        covered.add(range[1]).add(range[2]);
      }
    }
    for (const n of body.match(/\d{1,2}/g) || []) numbers.push(Number(n));
  }
  return [...new Set(numbers)];
}

// ---------------------------------------------------------------------------
// Does the cited passage actually support the sentence?
// ---------------------------------------------------------------------------

const SUPPORT_STOP_WORDS = new Set((
  'the a an and or of to for in on at by with from as is are was were be been being this that these those it its ' +
  'which who whom whose what when where how why not no nor but if then than so such can may must shall will would ' +
  'should could has have had do does did under over into upon within without also any all each every other more most ' +
  'only same own per about after before between through during above below there here their them they his her our your ' +
  'act section sections rule rules company companies law provides provided means where applicable accordance respect ' +
  'case held court person persons one two made make given'
).split(/\s+/));

function supportTokens(text) {
  const tokens = new Map();
  const normalized = String(text || '')
    .toLowerCase()
    .replace(/\*\*|==|__|`/g, ' ')
    .replace(/[^a-z0-9()\-\s]/g, ' ');
  for (const raw of normalized.split(/\s+/)) {
    const token = raw.replace(/^[()\-]+|[()\-]+$/g, '');
    if (!token) continue;
    const hasDigit = /\d/.test(token);
    if (!hasDigit && (token.length < 4 || SUPPORT_STOP_WORDS.has(token))) continue;
    // Section numbers, form numbers and years are what make a legal sentence specific.
    tokens.set(token, hasDigit ? 2 : 1);
    if (!hasDigit && token.length > 6) tokens.set(token.slice(0, 6), 1);
  }
  return tokens;
}

function supportScore(sentenceTokens, passageTokens) {
  let total = 0;
  let matched = 0;
  for (const [token, weight] of sentenceTokens) {
    total += weight;
    if (passageTokens.has(token)) matched += weight;
  }
  return total > 0 ? matched / total : 0;
}

// A full stop does not end a sentence after a single capital initial ("P. Mohanraj") or after
// one of these abbreviations ("Ltd. v. SEBI", "No. 12"). Written out in both cases because the
// pattern is case-sensitive: with the "i" flag, [A-Z] would match every letter and no
// ordinary sentence would ever be split.
const NON_TERMINAL_ABBREVIATIONS = ['v', 'vs', 's', 'ss', 'no', 'nos', 'sec', 'reg', 'cl', 'art', 'ltd', 'co', 'pvt', 'p', 'pp',
  'etc', 'viz', 'ie', 'eg', 'mr', 'dr', 'bom', 'del', 'cal', 'mad', 'ker', 'guj'];
const NOT_AFTER_ABBREVIATION = `(?<!\\b[A-Z]|\\b(?:${NON_TERMINAL_ABBREVIATIONS
  .map((word) => [...word].map((ch) => `[${ch}${ch.toUpperCase()}]`).join(''))
  .join('|')}))`;
const SENTENCE_BREAK_RE_SOURCE = `${NOT_AFTER_ABBREVIATION}[.?!]["”)]?\\s+(?=[A-Z(“"*=])`;

// Where the sentence (or list item) that a marker closes begins.
function sentenceStartBefore(text, position) {
  const windowStart = Math.max(0, position - 700);
  const before = text.slice(windowStart, position);
  const lineStart = before.lastIndexOf('\n') + 1;
  const segment = before.slice(lineStart);
  const previousMarker = [...segment.matchAll(/\]\s*[.;]?\s+(?=[A-Z(“"*=])/g)].pop();
  const sentenceBreaks = [...segment.matchAll(new RegExp(SENTENCE_BREAK_RE_SOURCE, 'g'))];
  const lastBreak = sentenceBreaks.pop();
  const cut = Math.max(
    lastBreak ? lastBreak.index + lastBreak[0].length : 0,
    previousMarker ? previousMarker.index + previousMarker[0].length : 0
  );
  return windowStart + lineStart + cut;
}

// The sentence (or list item) a marker closes.
function sentenceBefore(text, position) {
  return collapseWhitespace(text.slice(sentenceStartBefore(text, position), position).replace(/^[-*\d.)\s]+/, ''));
}

/**
 * Every cited sentence of an answer: where it starts, where its marker run ends, its text
 * and the passage numbers it cites. Used to check each claim against its sources.
 */
function locateCitedSentences(answer) {
  const text = String(answer || '');
  const located = [];
  MARKER_RUN_RE.lastIndex = 0;
  let match;
  while ((match = MARKER_RUN_RE.exec(text)) !== null) {
    const numbers = numbersInMarkerRun(match[0]);
    if (!numbers.length) continue;
    const start = sentenceStartBefore(text, match.index);
    located.push({
      start,
      markerStart: match.index,
      end: match.index + match[0].length,
      markerRun: match[0],
      sentence: collapseWhitespace(text.slice(start, match.index).replace(/^[-*\d.)\s]+/, '')),
      numbers,
    });
  }
  return located;
}

const REATTRIBUTE_MIN_SCORE = 0.5;   // another passage must cover at least half the sentence
const REATTRIBUTE_MARGIN = 0.3;      // ...and clearly beat the cited one
const UNSUPPORTED_MAX_SCORE = 0.12;  // below this the cited passage shares almost nothing with the sentence
const MIN_TOKENS_TO_JUDGE = 4;

/**
 * Checks one marker against the passages it cites. Keeps supported citations, swaps in a
 * passage that plainly supports the sentence better, and drops a citation only when the
 * cited passage shares essentially nothing with the sentence.
 */
/**
 * A sentence that names a provision ("Rule 13 applies to ...") and cites several passages keeps
 * only the passages of that provision when one of them is: a co-cited passage of another
 * provision of an instrument (the opening rules, a neighbouring section) would open on text
 * that does not say what the sentence says. Passages whose provision is unknown, and passages
 * that mention the named provision in their own words, are kept.
 */
function dropOffProvision(sentence, citedIndices, chunks) {
  if (citedIndices.length < 2) return citedIndices;
  const named = new Set();
  const re = /\b(section|rule|regulation|paragraph)s?\s+(\d{1,3}[A-Z]{0,3})\b/gi;
  let m;
  while ((m = re.exec(String(sentence || ''))) !== null) named.add(`${m[1].toLowerCase()} ${m[2].toUpperCase()}`);
  if (!named.size) return citedIndices;
  const verdict = citedIndices.map((idx) => {
    const r = chunks[idx];
    if (!r || !isLegislation(r)) return 'unknown';
    const unit = provisionUnit(r.doc_title || r.law_title).toLowerCase();
    if (![...named].some((p) => p.startsWith(`${unit} `))) return 'unknown';
    const own = [provisionOf(r), ...provisionCandidates(r)].filter(Boolean)
      .map((p) => String(p).toLowerCase().match(/(section|rule|regulation|paragraph)\s+(\d{1,3}[a-z]{0,3})/))
      .filter(Boolean).map((x) => `${x[1]} ${x[2].toUpperCase()}`);
    if (!own.length) return 'unknown';
    if (own.some((p) => named.has(p))) return 'match';
    const body = chunkBody(r).toLowerCase();
    if ([...named].some((p) => new RegExp(`\\b${p.replace(' ', '\\s+')}\\b`, 'i').test(body))) return 'unknown';
    return 'other';
  });
  if (!verdict.includes('match')) return citedIndices;
  return citedIndices.filter((_, k) => verdict[k] !== 'other');
}

function verifyMarker(sentence, citedIndices, passageTokenList) {
  const sentenceTokens = supportTokens(sentence);
  let weight = 0;
  for (const w of sentenceTokens.values()) weight += w;
  if (sentenceTokens.size < MIN_TOKENS_TO_JUDGE || weight < 5) return citedIndices;

  const scores = passageTokenList.map((tokens) => supportScore(sentenceTokens, tokens));
  const kept = citedIndices.filter((idx) => scores[idx] > UNSUPPORTED_MAX_SCORE);
  if (kept.length === citedIndices.length) return citedIndices;

  const bestCited = Math.max(0, ...citedIndices.map((idx) => scores[idx]));
  let bestOther = -1;
  for (let idx = 0; idx < scores.length; idx += 1) {
    if (citedIndices.includes(idx)) continue;
    if (bestOther === -1 || scores[idx] > scores[bestOther]) bestOther = idx;
  }
  if (bestOther !== -1 && scores[bestOther] >= REATTRIBUTE_MIN_SCORE && scores[bestOther] - bestCited >= REATTRIBUTE_MARGIN) {
    return [...kept, bestOther];
  }
  return kept;
}

// ---------------------------------------------------------------------------
// Answer text clean-up
// ---------------------------------------------------------------------------

const MAIN_HEADINGS = ['Summary', 'Overview', 'Analysis', 'Assumptions', 'Conclusion'];

function headingText(line) {
  return line.trim()
    .replace(/^#{1,6}\s*/, '')
    .replace(/^(?:\*\*|__)(.*?)(?:\*\*|__)\s*:?$/, '$1')
    .replace(/\s*:$/, '')
    .trim();
}

function isStandaloneHeadingLine(line) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > 140) return false;
  if (/^#{1,6}\s+\S/.test(trimmed)) return true;
  return /^(?:\*\*|__)[^*_].*?(?:\*\*|__)\s*:?$/.test(trimmed) && !/[.;]$/.test(headingText(trimmed));
}

/**
 * Main headings (Overview / Analysis / Conclusion) become "## Heading"; any other standalone
 * heading becomes "### Heading", so the chat can style the two levels differently.
 * A trailing "Sources Used" list is dropped: the chat renders the source list itself. With
 * `keepSourcesSection` (Reasoning Agent answers, whose format includes a Sources section with
 * pinpoint citations and weight tags) it is kept as a "### Sources" sub-heading.
 */
function normalizeAnswerStructure(answer, { keepSourcesSection = false } = {}) {
  const lines = String(answer || '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let skippingSources = false;

  for (const line of lines) {
    const trimmed = line.trim();
    const bare = headingText(trimmed);
    const main = MAIN_HEADINGS.find((h) => h.toLowerCase() === bare.toLowerCase());
    const looksLikeHeading = isStandaloneHeadingLine(line) || (main && trimmed.length <= bare.length + 8);

    if (!keepSourcesSection && /^sources?(?:\s+used|\s+relied\s+on|\s+cited)?$/i.test(bare) && (looksLikeHeading || trimmed.length <= bare.length + 8)) {
      skippingSources = true;
      continue;
    }
    if (skippingSources) {
      if (trimmed.includes('not legal advice')) {
        skippingSources = false;
        out.push(trimmed);
      } else if (main && looksLikeHeading) {
        skippingSources = false;
        out.push(`## ${main}`);
      }
      continue;
    }

    if (main && looksLikeHeading) {
      out.push(`## ${main}`);
    } else if (isStandaloneHeadingLine(line)) {
      out.push(`### ${bare}`);
    } else {
      out.push(line);
    }
  }

  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// Sentences that talk about the research process instead of the law. The answer has to read
// as a standalone piece, so these are removed if the model writes them anyway.
const META_SENTENCE_PATTERNS = [
  /\b(?:the|this|our)\s+(?:CLAOnline\s+)?database\b/i,
  /\bCLAOnline\s+database\b/i,
  /\b(?:retrieved|supplied)\s+(?:material|materials|sources?|documents?|chunks?|context|excerpts?|text|authorit(?:y|ies))\b/i,
  /\b(?:search|provided|supplied)\s+context\b/i,
  /\bsource\s+agents?\b/i,
  /\bgaps?\s+in\s+(?:the|this)\s+(?:analysis|answer|research|sources?|material|record|authorit(?:y|ies))\b/i,
  /\bsources?\s+(?:provided|available|supplied)\s+(?:here\s+)?(?:do|does|did)\s+not\b/i,
  /\b(?:not|nothing)\s+(?:covered|contained|available|found|addressed|located)\s+(?:in|by|among)\s+(?:the\s+)?(?:available\s+|provided\s+)?(?:sources?|material|materials|documents?)\b/i,
  /\bcould\s+not\s+be\s+(?:confirmed|verified|located|found)\s+(?:in|from|among)\s+(?:the\s+)?(?:available\s+|provided\s+)?(?:sources?|material|materials|documents?)\b/i,
  /\bbased\s+(?:solely\s+)?on\s+the\s+(?:provided|available|retrieved|supplied)\b/i,
  /\b(?:passages?|materials?|sources?|documents?|excerpts?|extracts?)\s+(?:provided|supplied|available|given|above|cited|here)\b[^.]*\b(?:do(?:es)?|did)\s+not\b/i,
  /\bthe\s+(?:material|passages?|excerpts?|extracts?)\s+(?:describes?|addresses?|covers?|sets?\s+out|deals?\s+with|do(?:es)?\s+not)\b/i,
  /\b(?:do|does|did)\s+not\s+(?:address|set\s+out|contain|cover|deal\s+with|state|specify|answer)\b[^.]*\b(?:you\s+have\s+raised|your\s+question|the\s+question\s+(?:asked|raised))\b/i,
  /\b(?:cannot|can\s+not|could\s+not)\s+be\s+answered\s+from\b/i,
  /\bthe\s+available\s+(?:\w+\s+)?(?:material|materials|text|texts|passages?|sources?|extracts?|excerpts?)\b/i,
];

// "Text amended through 28 November 2024; amendments after that date have not been verified":
// the reader takes it to mean that later amendments exist. The chat shows
// no such date (client, 21 Dec 2026), so these are removed wherever the model writes them.
const MONTH_NAME = '(?:January|February|March|April|May|June|July|August|September|October|November|December)';
const ANY_DATE = `(?:\\d{1,2}(?:st|nd|rd|th)?\\s+${MONTH_NAME},?\\s+\\d{4}|${MONTH_NAME}\\s+(?:\\d{1,2},?\\s+)?\\d{4}|\\d{4}-\\d{2}-\\d{2}|\\d{1,2}[-./]\\d{1,2}[-./]\\d{4}|\\d{4})`;
const AMENDED_TILL = `(?:amended|current|updated|consolidated|amendments?(?:\\s+recorded)?)\\s+(?:up\\s*to|till|until|through)\\s+(?:and\\s+including\\s+)?${ANY_DATE}`;
const AMENDED_TILL_LEAD = '(?:(?:the\\s+)?(?:(?:current|consolidated|cited|operative)\\s+)*(?:text|version)\\s+(?:is\\s+)?(?:(?:identified|recorded)\\s+)?(?:as\\s+)?(?:(?:carries|carrying|records?|with)\\s+)?|(?:consolidated\\s+text;\\s*)?(?:records?|carries|carrying|with)\\s+|as\\s+)?';
const AMENDED_TILL_PAREN_RE = new RegExp(`\\s*\\(${AMENDED_TILL_LEAD}${AMENDED_TILL}\\)`, 'gi');
const AMENDED_TILL_CLAUSE_RE = new RegExp(`\\s*[,;–—]\\s*${AMENDED_TILL_LEAD}${AMENDED_TILL}(\\s*,(?=\\s+[a-z]))?(?![-\\w])`, 'gi');
// A sentence about nothing but the state of the text.
const AMENDED_TILL_SENTENCE_RE = new RegExp(`\\b(?:texts?|versions?|regulations?|rules?|act|code|law|passages?)\\b[^.;,]{0,40}?\\b(?:is|are|carry|carries|records?)\\b[^.;,]{0,40}?${AMENDED_TILL}(?:\\W|\\[\\d+\\])*(?:$|(?:and\\s+|but\\s+)?(?:later|subsequent|further|any|amendments?|changes?)\\b[^.]*$)`, 'i');
const UNVERIFIED_AMENDMENT_RES = [
  /\b(?:(?:later|subsequent|further)\s+(?:amendments?|changes)|(?:amendments?|changes)\s+(?:made\s+|notified\s+)?(?:after|since|beyond))\b[^.]*\bnot\s+(?:been\s+)?(?:\w+\s+)?(?:verified|checked|confirmed|reviewed)\b/i,
  /\bnot\s+(?:been\s+)?(?:verified|checked|confirmed)\s+(?:beyond|after|since)\b/i,
  /\b(?:check|verify|confirm)\b[^.?]*\b(?:later|subsequent|further)\s+amendments?\b[^?]*$/i,
];

function stripAmendedTill(answer) {
  const original = String(answer || '');
  if (!/amend|verified/i.test(original)) return original;
  const kept = [];
  for (const line of original.split('\n')) {
    if (!/amend|verified|current\s+through/i.test(line) || /^\s*(?:#{1,6}\s|\|)/.test(line)) { kept.push(line); continue; }
    const prefix = (line.match(/^\s*(?:[-*•]\s+|\d+[.)]\s+|>\s*)?/) || [''])[0];
    const body = splitSentences(line.slice(prefix.length))
      .filter((sentence) => {
        const plain = sentence.trim().replace(/[.!]+(?=(?:["”)\s]|\[\d+\])*$)/, '');
        return !AMENDED_TILL_SENTENCE_RE.test(plain) && !UNVERIFIED_AMENDMENT_RES.some((re) => re.test(plain));
      })
      .join('')
      .replace(AMENDED_TILL_PAREN_RE, '')
      .replace(AMENDED_TILL_CLAUSE_RE, '');
    if (body.trim()) kept.push(prefix + body.trim());
  }
  return kept.join('\n').replace(/\n{3,}/g, '\n\n');
}

const DANGLING_FOLLOW_UP = /^(?:that|this|such)\s+(?:material|note|source|content)\b/i;

const SENTENCE_BOUNDARY_RE = new RegExp(`${NOT_AFTER_ABBREVIATION}[.?!]["”)]*(?:\\s*\\[[^\\]]{1,40}\\])*(?=\\s+[A-Z(“"*=[]|\\s*$)`, 'g');

function splitSentences(text) {
  const sentences = [];
  let start = 0;
  SENTENCE_BOUNDARY_RE.lastIndex = 0;
  let match;
  while ((match = SENTENCE_BOUNDARY_RE.exec(text)) !== null) {
    const end = match.index + match[0].length;
    sentences.push(text.slice(start, end));
    start = end;
  }
  if (start < text.length) sentences.push(text.slice(start));
  return sentences;
}

function stripMetaCommentary(answer) {
  if (isNoAnswer(answer) && String(answer).trim().length < 200) return answer;

  const lines = String(answer || '').split('\n');
  const kept = [];
  for (const line of lines) {
    if (!line.trim() || /^#{1,6}\s/.test(line.trim()) || line.includes('not legal advice')) {
      kept.push(line);
      continue;
    }
    if (!META_SENTENCE_PATTERNS.some((pattern) => pattern.test(line))) {
      kept.push(line);
      continue;
    }
    const prefix = (line.match(/^\s*(?:[-*]\s+|\d+[.)]\s+|>\s*)/) || [''])[0];
    const sentences = splitSentences(line.slice(prefix.length));
    const survivors = [];
    let removedPrevious = false;
    for (const sentence of sentences) {
      const text = sentence.trim().replace(/^\(/, '');
      const isMeta = META_SENTENCE_PATTERNS.some((pattern) => pattern.test(sentence));
      if (isMeta || (removedPrevious && DANGLING_FOLLOW_UP.test(text))) {
        removedPrevious = true;
        continue;
      }
      removedPrevious = false;
      survivors.push(sentence);
    }
    const rebuilt = survivors.join('').trim();
    if (rebuilt) kept.push(prefix + rebuilt);
  }

  // A heading whose content was removed entirely goes too.
  const result = [];
  for (let i = 0; i < kept.length; i += 1) {
    const line = kept[i];
    if (/^###\s/.test(line.trim())) {
      let j = i + 1;
      while (j < kept.length && !kept[j].trim()) j += 1;
      if (j >= kept.length || /^#{1,6}\s/.test(kept[j].trim()) || kept[j].includes('not legal advice')) continue;
    }
    result.push(line);
  }
  return result.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// True when a structured answer has nothing left under Analysis or Conclusion. That happens
// when the model had no on-point material and wrote only about what was missing: the reader
// should get the plain "could not find authority" reply, not an empty shell.
function isHollowAnswer(answer) {
  const text = String(answer || '');
  const bodyOf = (heading) => {
    const start = text.search(new RegExp(`^## ${heading}\\s*$`, 'm'));
    if (start === -1) return null;
    const rest = text.slice(start).replace(/^## .*\n?/, '');
    const next = rest.search(/^## /m);
    return (next === -1 ? rest : rest.slice(0, next))
      .split('\n')
      .filter((line) => !/^#{1,6}\s/.test(line.trim()) && !line.includes('not legal advice'))
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
  };
  const summary = bodyOf('Summary');
  const analysis = bodyOf('Analysis');
  const conclusion = bodyOf('Conclusion');
  if (summary !== null && summary.length >= 60) return false;
  return (analysis !== null && analysis.length < 60) || (conclusion !== null && conclusion.length < 30);
}

// ---------------------------------------------------------------------------
// Sources
// ---------------------------------------------------------------------------

function buildSource(group, number) {
  const lead = group.chunks[0];
  const isBook = isBookResult(lead);
  const fileName = lead.file_name || lead.filename || null;
  const pageNumber = isBook ? (lead.page_number || lead.parent_id || 1) : null;
  const passages = group.chunks.map((r) => ({
    embedding_id: r.embedding_id || null,
    chunk_index: Number.isFinite(r.chunk_index) ? r.chunk_index : null,
    excerpt: truncateAtSentence(chunkBody(r)),
    // The whole passage, so the chat can show the sentence that supports a given claim.
    text: collapseWhitespace(repairLostCharacters(chunkBody(r))).slice(0, PASSAGE_TEXT_LENGTH),
    relevance: Number(relevanceOf(r).toFixed(4)),
  }));
  const meaningfulSections = lead.sections && !/^(general|\d+)$/i.test(String(lead.sections).trim())
    ? collapseWhitespace(repairLostCharacters(lead.sections)) : null;

  return {
    number,
    title: repairLostCharacters(isBook ? bookSourceTitle(lead) : displayTitle(lead)),
    book_title: isBook ? cleanBookTitle(lead.doc_title || lead.file_name) : null,
    edition: isBook ? (lead.edition || null) : null,
    page_label: isBook ? (lead.page_label || null) : null,
    type_label: sourceTypeLabel(lead.source_table, isBook),
    source_table: isBook ? 'CLA Books' : (lead.source_table || 'Unknown'),
    record_id: lead.record_id,
    parent_id: lead.parent_id,
    embedding_id: passages[0].embedding_id,
    passages,
    excerpt: passages[0].excerpt,
    is_book: isBook,
    // Book files are served page by page through /api/book-page; the raw file name is not
    // shown to readers.
    filename: fileName,
    file_name: fileName,
    page_number: pageNumber,
    page_no: pageNumber,
    s3_url: null,
    database_source: lead.database_source || (isBook ? 'Pinecone_Books' : 'Pinecone_DB'),
    law_title: lead.law_title || null,
    citation: lead.citation || null,
    court: lead.court || null,
    sections: meaningfulSections,
    category: isBook ? 'Book' : (lead.category || null),
    subject: isBook ? null : (lead.subject && lead.subject !== lead.doc_title ? lead.subject : null),
    doc_date: /legis/i.test(String(lead.source_table || '')) || isBook ? null : (lead.doc_date || null),
    // Legal metadata of the source (set by legalAuthority.js and the legislation catalogue).
    provision: lead.provision_ref || null,
    authority_tier: lead.authority_tier || null,
    currency_status: lead.currency_status || null,
    currency_note: lead.currency_note || null,
    instrument_year: lead.instrument_year || null,
    last_amended: lead.last_amended || null,
    author: authorOf(lead) || lead.author || null,
    score: Number(group.relevance.toFixed(4)),
  };
}

// "... were observed." + credit -> "... were observed (credit)."
function withCredit(segment, credit) {
  const closing = (segment.match(/[.;:,]+$/) || [''])[0];
  return `${segment.slice(0, segment.length - closing.length)} (${credit})${closing}`;
}

/**
 * A sentence that names an author together with a title must cite that work. Where its number
 * leads to another work by the same person (an article instead of the book), the title is
 * corrected to the one cited.
 */
function matchCreditedTitles(answer, sources = [], chunks = []) {
  const titleOf = (s) => (isBookResult(s) ? cleanBookTitle(s.book_title || s.doc_title || s.title) : collapseWhitespace(s.title || s.doc_title));
  const known = [...sources, ...chunks].filter(authorOf);
  let text = String(answer || '');
  for (const claim of locateCitedSentences(text).reverse()) {
    const cited = claim.numbers.map((n) => sources.find((s) => s.number === n)).filter((s) => s && authorOf(s));
    if (!cited.length) continue;
    const sentence = text.slice(claim.start, claim.markerStart);
    const fixed = sentence.replace(/\*([^*\n]{4,200})\*/g, (all, title) => {
      const same = (s) => titleOf(s).toLowerCase() === title.trim().toLowerCase();
      const wrong = known.find(same);
      if (!wrong || cited.some(same)) return all;
      const right = cited.find((s) => authorOf(s) === authorOf(wrong) && namesAuthor(sentence, s));
      return right ? `*${titleOf(right)}*` : all;
    });
    if (fixed !== sentence) text = text.slice(0, claim.start) + fixed + text.slice(claim.markerStart);
  }
  return text;
}

/**
 * Commentary is shown with the name of the person who wrote it (client, 22 Dec 2026). The answer
 * model is told to name the author in the sentence; where it did not, the first citation of
 * each book or article gets the name here: "... on inquiry (Dr. K R Chandratre, *Legal Doctrines
 * & Principles*). [5]". "see also" where the sentence rests on other sources as well, so that
 * the wording of an Act or a judgment is never credited to the author. A later paragraph or list
 * item that rests on the author alone and does not say so gets the name only.
 */
function nameAuthors(answer, sources = []) {
  const byNumber = new Map(sources.map((s) => [s.number, s]));
  const workOf = (s) => `${authorOf(s)}|${s.book_title || s.title}`;
  const named = new Set();
  let earlier = '';
  return String(answer || '').split('\n').map((line) => {
    const above = earlier;
    earlier += `${line}\n`;
    if (/^\s*(?:#{1,6}\s|\|)/.test(line)) return line;
    let out = '';
    let cursor = 0;
    for (const match of line.matchAll(/[ \t]*(?:\[\d{1,2}\][ \t]*)+/g)) {
      const cited = [...match[0].matchAll(/\d{1,2}/g)].map((m) => byNumber.get(Number(m[0]))).filter(Boolean);
      const alone = cited.length > 0 && cited.every((s) => authorOf(s));
      const before = line.slice(0, match.index);
      const written = cited.filter((s) => authorOf(s) && !named.has(workOf(s)));
      if (!written.length) {
        if (alone && !namesAuthor(line, cited[0]) && !out) {
          out += withCredit(line.slice(cursor, match.index), [...new Set(cited.map(authorOf))].join('; '));
          cursor = match.index;
        }
        continue;
      }
      const fresh = [];
      for (const s of written) {
        if (named.has(workOf(s))) continue;
        named.add(workOf(s));
        // Named already in the writer's own words: in this paragraph, or above with the title.
        if (!namesAuthor(before, s) && !(above.includes(s.book_title || s.title) && namesAuthor(above, s))) fresh.push(s);
      }
      if (!fresh.length) continue;
      const credits = [];
      for (const author of new Set(fresh.map(authorOf))) {
        const titles = fresh.filter((s) => authorOf(s) === author).map((s) => `*${String(s.book_title || s.title).replace(/\*/g, '')}*`);
        credits.push(`${author}, ${titles.join(' and ')}`);
      }
      out += withCredit(line.slice(cursor, match.index), `${alone ? '' : 'see also '}${credits.join('; ')}`);
      cursor = match.index;
    }
    return out + line.slice(cursor);
  }).join('\n');
}

/**
 * Final answer + source list.
 *
 * @param {string} answerText  Model answer with [Source N] / [N] markers (N = position in results).
 * @param {Array}  results     The retrieved chunks exactly as numbered in the context block.
 * @param {Object} [options]   { keepSourcesSection }: see normalizeAnswerStructure().
 * @returns {{answer: string, sources: Array, stats: Object}}
 */
function finalizeAnswer(answerText, results = [], { keepSourcesSection = false, checked = false } = {}) {
  const chunks = Array.isArray(results) ? [...results] : [];
  let answer = normalizeAnswerStructure(plainMarkers(answerText), { keepSourcesSection });

  if (!answer.trim() || (isNoAnswer(answer) && answer.length < 400)) {
    return { answer: answer.trim() || NO_ANSWER_TEXT, sources: [], stats: { cited: 0, noAnswer: true } };
  }

  answer = stripAmendedTill(stripMetaCommentary(answer));
  answer = pruneAssumptions(answer);
  if (isHollowAnswer(answer)) {
    return { answer: NO_ANSWER_TEXT, sources: [], stats: { cited: 0, noAnswer: true, hollow: true } };
  }

  const passageTokenList = chunks.map((r) => supportTokens(`${displayTitle(r)} ${r.sections || ''} ${chunkBody(r)}`));
  const stats = { markers: 0, dropped: 0, reattributed: 0, cited: 0, noAnswer: false };

  // Pass 1: read every marker, verify it, and remember which chunks it ends up citing.
  const markerPlan = [];
  MARKER_RUN_RE.lastIndex = 0;
  let match;
  while ((match = MARKER_RUN_RE.exec(answer)) !== null) {
    const run = match[0];
    const numbers = numbersInMarkerRun(run);
    const cited = numbers.map((n) => n - 1).filter((idx) => idx >= 0 && idx < chunks.length);
    let verified = cited;
    if (cited.length) {
      stats.markers += 1;
      const sentence = sentenceBefore(answer, match.index);
      verified = dropOffProvision(sentence, verifyMarker(sentence, cited, passageTokenList), chunks);
      // The sentence-by-sentence check has read the passage and confirmed it (answerVerifier.js):
      // few words in common is then no reason to leave the sentence without its number.
      if (checked && !verified.length) verified = cited;
      const lost = cited.filter((idx) => !verified.includes(idx)).length;
      const gained = verified.filter((idx) => !cited.includes(idx)).length;
      stats.reattributed += gained;
      stats.dropped += Math.max(0, lost - gained);
    }
    markerPlan.push({ start: match.index, end: match.index + run.length, run, chunkIndices: verified });
  }

  pinpointFromSentences(chunks, markerPlan, answer);

  // Group the cited chunks into documents. Sources are numbered in the order the answer first
  // cites them: the first citation is [1], the next new source [2], and so on.
  const groups = new Map();
  markerPlan.forEach((marker, position) => {
    // Within one marker run ("[4][2]") the order is the run's own.
    for (const idx of marker.chunkIndices) {
      const key = documentKey(chunks[idx]);
      if (!groups.has(key)) groups.set(key, { key, chunkIndexSet: new Set(), citeCount: 0, firstCited: position });
      groups.get(key).chunkIndexSet.add(idx);
    }
    for (const key of new Set(marker.chunkIndices.map((idx) => documentKey(chunks[idx])))) {
      groups.get(key).citeCount += 1;
    }
  });

  let ranked = [...groups.values()].map((group) => {
    const groupChunks = [...group.chunkIndexSet].sort((a, b) => relevanceOf(chunks[b]) - relevanceOf(chunks[a])).map((idx) => chunks[idx]);
    return {
      ...group,
      chunks: groupChunks,
      relevance: Math.max(...groupChunks.map(relevanceOf)),
      ranking: Math.max(...groupChunks.map(rankingScoreOf)),
    };
  }).sort((a, b) => (a.firstCited - b.firstCited) || (b.ranking - a.ranking));

  // The model answered from the context but left out markers: list the top documents.
  if (ranked.length === 0 && chunks.length > 0) {
    const seen = new Set();
    for (const r of [...chunks].sort((a, b) => rankingScoreOf(b) - rankingScoreOf(a))) {
      const key = documentKey(r);
      if (seen.has(key)) continue;
      seen.add(key);
      ranked.push({ key, chunks: [r], relevance: relevanceOf(r), ranking: rankingScoreOf(r), citeCount: 0 });
      if (ranked.length >= UNCITED_FALLBACK_SOURCES) break;
    }
  }

  const numberByKey = new Map(ranked.map((group, i) => [group.key, i + 1]));
  const sources = ranked.map((group, i) => buildSource(group, i + 1));

  // Pass 2: rewrite the markers as [n] using the final numbering.
  let rebuilt = '';
  let cursor = 0;
  for (const marker of markerPlan) {
    rebuilt += answer.slice(cursor, marker.start);
    const numbers = [...new Set(marker.chunkIndices.map((idx) => numberByKey.get(documentKey(chunks[idx]))))]
      .filter(Boolean)
      .sort((a, b) => a - b);
    const trailingSpace = /\s$/.test(marker.run) ? marker.run.match(/\s+$/)[0] : '';
    rebuilt += numbers.length ? ` ${numbers.map((n) => `[${n}]`).join('')}${trailingSpace}` : trailingSpace;
    cursor = marker.end;
  }
  rebuilt += answer.slice(cursor);

  // Bracketed references and weight tags go; the source numbers stay (answerPresentation.js).
  answer = cleanReferences(rebuilt)
    // "[1]– [2]" (a range written across markers) reads as two markers.
    .replace(/\](?:[ \t]*[–—-][ \t]*)\[(?=\d{1,2}\])/g, '][')
    // "[2] [1] [2]": one cluster, in order, each source once.
    .replace(/\[\d{1,2}\](?:[ \t]*\[\d{1,2}\])+/g, (run) => [...new Set(run.match(/\d{1,2}/g).map(Number))].sort((a, b) => a - b).map((n) => `[${n}]`).join(''))
    .replace(/[ \t]+([.,;:])/g, '$1')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\(\s*\)/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (markerPlan.length) answer = nameAuthors(matchCreditedTitles(answer, sources, chunks), sources);
  answer = withCurrentDisclaimer(answer);

  stats.cited = sources.length;
  return { answer, sources, stats };
}

// An assumption that the facts are what the question says ("This is a genuine rights offer ...").
const NON_ASSUMPTION_RE = /^(?:that\s+)?(?:this|the|it)\s+(?:proposed\s+)?(?:\w+\s+){0,3}(?:is|are)\s+(?:a\s+|an\s+)?(?:genuine|bona fide|as described|as stated)\b/i;
// "This is a pro rata offer to existing shareholders, not a selective allotment": a
// characterisation the Analysis draws, not a fact the answer is waiting on.
const CHARACTERISATION_RE = /^(?:this|it|the\s+\w+(?:\s+\w+)?)\s+(?:is|are)\s+(?:a|an|the)?\b[^.;]{0,200}?(?:,|—|–|\s-)\s*(?:and\s+)?not\s+(?:a|an|merely|simply|just)?\b/i;
// An item that says what happens if the fact is otherwise is a real branch of the answer.
const BRANCH_RE = /\b(?:if|unless|whether|otherwise|depends?|depending)\b/i;
const CHARACTERISATION_REPEAT_SHARE = 0.6;
const ASSUMPTION_REPEAT_SHARE = 0.85;
const MIN_ASSUMPTION_TOKENS = 4;

/**
 * The client wants an Assumptions section only when the answer really depends on it. An item
 * that only says the facts are as stated, or whose words the Summary and Analysis already carry
 * (it repeats a distinction the Analysis draws), is removed; a section left empty goes with its
 * heading.
 */
function pruneAssumptions(answer) {
  const text = String(answer || '');
  const heading = text.match(/^##[ \t]+Assumptions?[ \t]*$/im);
  if (!heading) return text;
  const start = heading.index;
  const afterHeading = start + heading[0].length;
  const nextHeading = text.slice(afterHeading).search(/^##[ \t]+\S/m);
  const end = nextHeading === -1 ? text.length : afterHeading + nextHeading;
  const section = text.slice(afterHeading, end);
  // The disclaimer line can sit right after the section: it is not an assumption.
  const disclaimerAt = section.search(DISCLAIMER_LINE_RE);
  const body = disclaimerAt === -1 ? section : section.slice(0, disclaimerAt);
  const tail = disclaimerAt === -1 ? '' : section.slice(disclaimerAt);
  const rest = supportTokens(text.slice(0, start) + text.slice(end));

  const items = body.split(/\n(?=[ \t]*(?:[-*\u2022]|\d+[.)])\s)|\n\s*\n/).map((item) => item.trim()).filter(Boolean);
  const kept = items.filter((item) => {
    const plain = item.replace(/^(?:[-*\u2022]|\d+[.)])\s+/, '').replace(/\*\*|==|__/g, '').trim();
    if (NON_ASSUMPTION_RE.test(plain)) return false;
    const tokens = supportTokens(plain);
    if (tokens.size < MIN_ASSUMPTION_TOKENS) return true;
    const repeated = supportScore(tokens, rest);
    if (CHARACTERISATION_RE.test(plain) && repeated >= CHARACTERISATION_REPEAT_SHARE) return false;
    // "The borrower is a private company: section 185(2) applies ..." states a fact and its outcome.
    if (BRANCH_RE.test(plain) || /^[^:]{5,140}:\s+\S/.test(plain)) return true;
    return repeated < ASSUMPTION_REPEAT_SHARE;
  });
  if (kept.length === items.length) return text;
  const rebuilt = kept.length ? `${text.slice(0, afterHeading)}\n\n${kept.join('\n')}\n\n${tail.trim()}` : `${text.slice(0, start)}${tail.trim()}`;
  return `${rebuilt.trimEnd()}${end < text.length ? `\n\n${text.slice(end).trimStart()}` : ''}`.replace(/\n{3,}/g, '\n\n').trim();
}

/** The answer with its disclaimer line (whatever its wording) replaced by the current one, at the end. */
function withCurrentDisclaimer(answer) {
  const body = String(answer || '').replace(DISCLAIMER_LINE_RE, '').replace(/\n{3,}/g, '\n\n').trim();
  return body ? `${body}\n\n${DISCLAIMER_TEXT}` : body;
}

/**
 * Answers saved before Dec 2026 numbered their sources by relevance, so the first citation in the
 * text could be [3]. This renumbers them in the order the text first cites them; a source the
 * text never cites keeps its place after those. Returns { answer, sources } (unchanged if in order).
 */
function renumberByAppearance(answer, sources) {
  const list = Array.isArray(sources) ? sources.filter(Boolean) : [];
  const text = String(answer || '');
  if (!list.length || list.some((s) => s.number == null)) return { answer: text, sources: list };
  const known = new Set(list.map((s) => Number(s.number)));
  const order = [];
  for (const m of text.matchAll(/\[(\d{1,2})\](?!\()/g)) {
    const n = Number(m[1]);
    if (known.has(n) && !order.includes(n)) order.push(n);
  }
  for (const s of list) if (!order.includes(Number(s.number))) order.push(Number(s.number));
  if (order.every((n, i) => n === i + 1)) return { answer: text, sources: list };
  const map = new Map(order.map((n, i) => [n, i + 1]));
  const renumbered = text
    .replace(/\[(\d{1,2})\](?!\()/g, (all, d) => (map.has(Number(d)) ? `[${map.get(Number(d))}]` : all))
    .replace(/\[\d{1,2}\](?:[ \t]*\[\d{1,2}\])+/g, (run) => [...new Set(run.match(/\d{1,2}/g).map(Number))].sort((a, b) => a - b).map((n) => `[${n}]`).join(''));
  const out = list.map((s) => ({ ...s, number: map.get(Number(s.number)) })).sort((a, b) => a.number - b.number);
  return { answer: renumbered, sources: out };
}

module.exports = {
  NO_ANSWER_TEXT,
  DISCLAIMER_TEXT,
  withCurrentDisclaimer,
  stripAmendedTill,
  renumberByAppearance,
  pruneAssumptions,
  dropOffProvision,
  isNoAnswer,
  sourceTypeLabel,
  repairLostCharacters,
  cleanBookTitle,
  displayTitle,
  chunkBody,
  truncateAtSentence,
  buildContextBlock,
  formatContextPassage,
  isBookResult,
  provisionOf,
  chunksNeedingProvision,
  applyProvisionHints,
  bookSourceTitle,
  documentKey,
  normalizeAnswerStructure,
  stripMetaCommentary,
  isHollowAnswer,
  supportTokens,
  supportScore,
  splitSentences,
  locateCitedSentences,
  finalizeAnswer,
  nameAuthors,
  matchCreditedTitles,
  authorOf,
  namesAuthor,
};
