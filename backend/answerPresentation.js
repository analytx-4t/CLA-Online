/**
 * answerPresentation.js
 *
 * How the references inside an answer read. The client's rule (Dec 2026): a sentence ends with
 * the number of its source and nothing else. "[Regulation 3(5), Source 18]", "[Companies Act,
 * 2013, s. 123(1)] [1]" and weight tags such as "[Statute]" are not shown; the number links to
 * the entry of the same number in the Sources list, which names the provision.
 *
 * Used on new answers (citations.js finalizeAnswer), on saved ones when they are read
 * (workspaceRoutes.js) and on exports (answerExport.js). Pure functions.
 */

const SOURCE_WORD = 'Sources?\\s*(?:no\\.?\\s*)?';
const NUMBER_LIST = `${SOURCE_WORD}\\d{1,2}(?:\\s*(?:,|;|&|and|-|\\u2013)\\s*(?:${SOURCE_WORD})?\\d{1,2})*`;
// "[Regulation 3(5), Source 18]": words, then the passage number(s).
const WORDED_MARKER_RE = new RegExp(`\\[[^\\[\\]\\n]{0,240}?\\b(${NUMBER_LIST})\\s*\\](?!\\()`, 'gi');
// "(Source 18)", "(see Source 18)".
const PAREN_MARKER_RE = new RegExp(`\\(\\s*(?:see\\s+|as\\s+per\\s+)?(${NUMBER_LIST})\\s*\\)`, 'gi');

// "[Regulation 3(5), SEBI (PIT) Regulations, 2015 [2]; section 15HB, SEBI Act, 1992 [1][3]]":
// a bracket of words that itself holds the marker(s).
const MARKER = `\\[\\s*(?:${SOURCE_WORD})?\\d{1,2}(?:\\s*(?:,|;|&|and|-|\\u2013)\\s*(?:${SOURCE_WORD})?\\d{1,2})*\\s*\\]`;
const NESTED_RE = new RegExp(`(^|[^\\d])\\[((?:[^\\[\\]\\n]|\\[\\d{4}\\]|${MARKER}){0,600}?)\\](?!\\()`, 'gim');
const MARKER_RE = new RegExp(MARKER, 'gi');

function flattenNested(text) {
  if (!/\[[^\]\n]*\[/.test(text)) return text;
  const flat = text.replace(NESTED_RE, (all, lead, inside) => {
    const markers = inside.match(MARKER_RE);
    return markers && inside.replace(MARKER_RE, '').trim() ? `${lead}${[...new Set(markers)].join('')}` : all;
  });
  if (flat === text) return text;
  // A line that was nothing but such a bracket says nothing now.
  return flat.split('\n').filter((line) => !line.trim() || line.replace(MARKER_RE, '').replace(/^[ \t]*(?:[-*•]|\d+[.)])?[ \t.;,]*$/, '')).join('\n').replace(/\n{3,}/g, '\n\n');
}

/** Every way of writing a passage number becomes the plain marker "[Source N]". */
function plainMarkers(text) {
  return flattenNested(String(text || ''))
    .replace(WORDED_MARKER_RE, (all, numbers) => `[${numbers}]`)
    .replace(PAREN_MARKER_RE, (all, numbers) => `[${numbers}]`);
}

// A bracket that opens with the kind of authority: "[Statute]", "[Judgment: Supreme Court]",
// "[Book: 2026 edition]".
const KIND = '(?:primary|binding|persuasive|secondary|editorial|notification|circular|notice|commentary|procedure(?:\\s+note)?|book|article|case\\s*law|judgments?|order|legislation|statut(?:e|ory)|acts?|regulations?|rules?|secretarial\\s+standards?|expert\\s+query|master\\s+(?:direction|circular)|press\\s+release|authoritative|guidance)';
const KIND_TAG_RE = new RegExp(`^${KIND}(?:\\s*[:;,/–—-].*|(?:\\s+[a-z]+){0,4})$`, 'i');
// A bracket that names a provision or an instrument: "[Companies Act, 2013, s. 123(1)–(4)]",
// "[SS-3, clauses 2.1–2.4 (recommendatory)]", "[Regulation 3(5)]".
const PROVISION_RE = /\b(?:ss?\.?|secs?\.|sections?|regs?\.?|regulations?|rr?\.|rules?|cls?\.|clauses?|paras?\.?|paragraphs?|arts?\.|articles?|schedules?|sch\.)\s*(?:\d|[IVX]+\b)|\bSS-\d\b/i;
const INSTRUMENT_RE = /\b(?:Act|Code|Rules|Regulations|Order|Scheme|Directions?|Circular|Notification)\b,?\s*(?:No\b.*|(?:19|20)\d{2}\b)/;

function isReferenceBracket(inside) {
  const body = inside.replace(/[*_=]/g, '').trim();
  if (!body || /^\d+$/.test(body)) return false;
  if (KIND_TAG_RE.test(body)) return true;
  // Words added to a quotation or a name ("[now known as ...]", "[the company]") are the text's own.
  if (/^(?:now|formerly|earlier|previously|since|sic|emphasis|the|a|an|as|and|or|if|not)\b/i.test(body)) return false;
  return PROVISION_RE.test(body) || INSTRUMENT_RE.test(body);
}

/**
 * Removes bracketed references: those that close a sentence or clause, i.e. are followed by
 * a source number, punctuation that ends it, or the end of the line. A bracket in the middle of
 * a sentence ("the Takeover Code [regulation 2(1)(e)], who are presumed ...") is part of a
 * quotation and stays, as do amendment marks of the law ("86[...]") and links.
 */
function stripReferenceBrackets(text) {
  return String(text || '').replace(/([ \t]*)\[([^\[\]\n]{2,240})\](?!\()/g, (all, space, inside, offset, whole) => {
    if (!isReferenceBracket(inside)) return all;
    const before = whole.slice(0, offset);
    if (!space && /[\d“"]$/.test(before)) return all;
    const after = whole.slice(offset + all.length);
    const kindTag = KIND_TAG_RE.test(inside.replace(/[*_=]/g, '').trim());
    const closes = /^\s*(?:\[\d{1,2}\]|\[\s*Source|[.;|]|$)/i.test(after.split('\n')[0]) || /[.;:!?]["”)]*(?:\s*\[\d{1,2}\])*\s*$/.test(before);
    return kindTag || closes ? '' : all;
  });
}

/** Punctuation and spacing left behind by a removed reference: " ; [1]", "..", "( )". */
function tidyAfterRemoval(text) {
  return text
    // "... approval. [1]; [1]" -> one marker.
    .replace(/(\[\d{1,2}\])(?:[ \t]*;[ \t]*(\[\d{1,2}\]))+/g, (run) => [...new Set(run.match(/\[\d{1,2}\]/g))].join(''))
    .replace(/[ \t]+([.,;:])(?=\s|$)/gm, '$1')
    .replace(/([.;])\.(?=\s|$)/gm, '$1')
    .replace(/(\S)[ \t]{2,}/g, '$1 ')
    .replace(/\(\s*\)/g, '')
    .replace(/[ \t]+$/gm, '');
}

// "... is declared. **Statute** [2]": the same weight tag without its bracket, after the sentence.
const BARE_TAG_RE = new RegExp(`([.;:!?)\\]])[ \\t]*(\\*{1,2}|_)${KIND}(?:[ \\t]+[a-z]+){0,2}[.:]?\\2(?=[ \\t]*(?:\\[\\s*(?:Source|\\d)|$))`, 'gim');

function cleanReferences(text) {
  const original = String(text || '');
  const cleaned = stripReferenceBrackets(flattenNested(original)).replace(BARE_TAG_RE, '$1');
  return cleaned === original ? original : tidyAfterRemoval(cleaned);
}

// ---------------------------------------------------------------------------
// Answers saved earlier
// ---------------------------------------------------------------------------

function sourceKey(s) {
  return [s.source_table, s.record_id, s.file_name || s.filename, s.page_number, s.title].map((v) => (v == null ? '' : String(v))).join('|');
}

/**
 * Answers saved before Nov 2026 carry the raw passage markers ("[Source 3, 4]"), where N is the
 * position in a source list that has no numbers and repeats documents. Markers become the plain
 * numbers of a list naming each document once.
 */
function mapPositionalMarkers(text, sources) {
  const list = Array.isArray(sources) ? sources : [];
  const answer = plainMarkers(text);
  const re = new RegExp(`\\[\\s*(${NUMBER_LIST})\\s*\\](?!\\()`, 'gi');
  if (!re.test(answer)) return { answer, sources: list, mapped: false };
  re.lastIndex = 0;
  // Numbered sources: the answer's own numbers are the plain ones; a leftover "Source N" is noise.
  if (list.some((s) => s && s.number != null)) return { answer: tidyAfterRemoval(answer.replace(re, '')), sources: list, mapped: false };

  const numberOf = new Map();
  const unique = [];
  const byPosition = list.map((s) => {
    if (!s) return null;
    const key = sourceKey(s);
    if (!numberOf.has(key)) { unique.push({ ...s, number: unique.length + 1 }); numberOf.set(key, unique.length); }
    return numberOf.get(key);
  });
  const mapped = answer.replace(re, (all, body) => {
    const numbers = [];
    for (const part of body.matchAll(/(\d{1,2})(?:\s*[-\u2013]\s*(?:Sources?\s*)?(\d{1,2}))?/gi)) {
      const from = Number(part[1]);
      const to = part[2] ? Number(part[2]) : from;
      for (let n = from; n <= Math.min(to, from + 9); n += 1) if (byPosition[n - 1]) numbers.push(byPosition[n - 1]);
    }
    return [...new Set(numbers)].sort((a, b) => a - b).map((n) => `[${n}]`).join('');
  });
  const cited = new Set([...mapped.matchAll(/\[(\d{1,2})\](?!\()/g)].map((m) => Number(m[1])));
  return { answer: tidyAfterRemoval(mapped), sources: cited.size ? unique.filter((s) => cited.has(s.number)) : unique, mapped: true };
}

const SOURCES_HEADING_RE = /^\s*(?:#{1,6}\s*)?(?:\*\*|__)?\s*sources?(?:\s+(?:used|relied\s+on|cited))?\s*:?\s*(?:\*\*|__)?\s*:?\s*$/i;

/** A "Sources" list the model wrote into the answer: the numbered list under the answer replaces it. */
function dropWrittenSources(text) {
  const lines = String(text || '').split('\n');
  const start = lines.findIndex((line) => SOURCES_HEADING_RE.test(line));
  if (start === -1) return String(text || '');
  let end = start + 1;
  while (end < lines.length && !/^\s*#{1,6}\s/.test(lines[end]) && !/legal advice/i.test(lines[end])) end += 1;
  // Only a list of references is dropped, never prose that happens to follow.
  const body = lines.slice(start + 1, end).filter((l) => l.trim());
  if (body.some((l) => !/^\s*(?:[-*•|]|\d+[.)]|\[\d)/.test(l))) return String(text || '');
  return [...lines.slice(0, start), ...lines.slice(end)].join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** The note on up to when a text is amended is no longer shown (client, 21 Dec 2026). */
function withoutAmendedNote(source) {
  if (!source || !Object.prototype.hasOwnProperty.call(source, 'last_amended_note')) return source;
  const { last_amended_note: _dropped, ...rest } = source;
  return rest;
}

/** An answer as the reader sees it: { answer, sources }. New answers pass through unchanged. */
function presentAnswer(savedAnswer, savedSources) {
  const raw = Array.isArray(savedSources) ? savedSources.filter(Boolean) : [];
  const { answer, sources } = mapPositionalMarkers(savedAnswer, raw.map(withoutAmendedNote));
  return { answer: cleanReferences(sources.length ? dropWrittenSources(answer) : answer), sources };
}

module.exports = { plainMarkers, stripReferenceBrackets, cleanReferences, mapPositionalMarkers, dropWrittenSources, withoutAmendedNote, presentAnswer };
