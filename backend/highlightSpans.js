/**
 * highlightSpans.js
 *
 * Which words of a cited passage an answer actually relies on.
 *
 * When a reader opens a source, the page shows only the paragraphs that hold those words, and
 * marks just the words: a phrase, a clause, at most a sentence, never a whole passage.
 *
 *   extractSupportSpans()  a fast model copies, verbatim, the words each claim rests on
 *   lexicalSpans()         no model: the clauses that share the most words with the claims
 *   locateSpan()           where a copied span sits in the paragraph (exact, then word by word)
 *
 * Everything except extractSupportSpans() is pure, so it can be unit-tested.
 */

const crypto = require('crypto');
const { supportTokens } = require('./citations');

const MAX_PARAGRAPH_CHARS = 2400;
const MAX_TOTAL_CHARS = 12000;
const MAX_CLAIMS = 12;
const MAX_CLAIM_CHARS = 400;
const EXTRACT_TIMEOUT_MS = 9000;
const CACHE_MAX = 600;

const SYSTEM_PROMPT = `You mark, in a legal source, the exact words that an answer relies on.

You receive CLAIMS (sentences from an answer that cite this source) and PARAGRAPHS of the source, each labelled [P1], [P2] ...

For each claim, find the words in the paragraphs that state what the claim takes from the source, and copy them.

Rules:
1. Copy verbatim: the same words, in the same order, with the same spelling. Never paraphrase, never join words from different places into one span, never add "...".
2. Be precise. Mark the operative words only: the condition, the requirement, the threshold, the period, the exception, the holding. A span is usually 3 to 15 words and never more than one sentence. Never mark a whole paragraph. Where the point is spread over a long sentence, give two or three short spans rather than one long one.
3. Leave out what the claim does not use: lead-in words ("For the purposes of ...", "a company shall"), cross-references, lists of items the claim does not mention, and provisos the claim does not rely on.

Example. Claim: "The offer must stay open for at least fifteen days and at most thirty days." Paragraph: "(i) the offer shall be made by notice specifying the number of shares offered and limiting a time not being less than fifteen days and not exceeding thirty days from the date of the offer within which the offer, if not accepted, shall be deemed to have been declined;" Spans: "limiting a time not being less than fifteen days and not exceeding thirty days from the date of the offer".
4. A claim that describes a provision or draws a conclusion from it (for example that a route needs no resolution, or that an exception does not apply) relies on the words that set out that route, rule or exception: mark those. Give no span only when the claim takes nothing at all from the paragraphs.
5. At most 4 spans per claim.

Reply with JSON only, no prose and no code fence:
{"spans":[{"p":1,"text":"exact words copied from P1"}]}`;

// ---------------------------------------------------------------------------
// Text normalisation with a map back to the original positions
// ---------------------------------------------------------------------------

const FOLD = { '’': "'", '‘': "'", '`': "'", '“': '"', '”': '"', '–': '-', '—': '-', '‐': '-', '‑': '-', ' ': ' ' };

/** Lower-cased, quotes and dashes folded, white space collapsed; map[i] = index in `text`. */
function normalizeWithMap(text) {
  const source = String(text || '');
  let out = '';
  const map = [];
  let lastSpace = true;
  for (let i = 0; i < source.length; i += 1) {
    let ch = FOLD[source[i]] || source[i];
    if (/\s/.test(ch)) {
      if (lastSpace) continue;
      ch = ' ';
      lastSpace = true;
    } else {
      lastSpace = false;
    }
    out += ch.toLowerCase();
    map.push(i);
  }
  if (out.endsWith(' ')) { out = out.slice(0, -1); map.pop(); }
  return { text: out, map };
}

function normalize(text) {
  return normalizeWithMap(text).text;
}

/** Word tokens of `text` with their [start, end) in the original string. */
function wordTokens(text) {
  const tokens = [];
  const re = /[\p{L}\p{N}]+/gu;
  let m;
  while ((m = re.exec(String(text || ''))) !== null) tokens.push({ word: m[0].toLowerCase(), start: m.index, end: m.index + m[0].length });
  return tokens;
}

// ---------------------------------------------------------------------------
// Locating a span in a paragraph
// ---------------------------------------------------------------------------

const MIN_FUZZY_WORDS = 4;
const MIN_FUZZY_SHARE = 0.6;

/**
 * Where `span` sits in `text`: [{ start, end }] in `text` positions, or [] when it is not there.
 * An exact match (ignoring case, quotes, dashes and white space) is tried first. Otherwise the
 * longest run of the span's words found together in the text is taken, if it holds most of the
 * span (the model may have dropped a footnote marker or mended a hyphenated word).
 */
function locateSpan(text, span) {
  const clean = String(span || '').replace(/^[\s"'“”‘’.,;:…]+|[\s"'“”‘’,;:…]+$/g, '').replace(/\s*(?:\.\.\.|…)\s*/g, ' ');
  if (clean.length < 3) return [];
  const hay = normalizeWithMap(text);
  const needle = normalize(clean);
  if (needle.length >= 3) {
    const at = hay.text.indexOf(needle);
    if (at !== -1) return [{ start: hay.map[at], end: hay.map[at + needle.length - 1] + 1 }];
  }

  // Longest common run of words.
  const textWords = wordTokens(text);
  const spanWords = wordTokens(clean).map((t) => t.word);
  if (spanWords.length < MIN_FUZZY_WORDS || !textWords.length) return [];
  let best = { length: 0, end: -1 };
  let previous = new Array(spanWords.length + 1).fill(0);
  for (let i = 1; i <= textWords.length; i += 1) {
    const current = new Array(spanWords.length + 1).fill(0);
    for (let j = 1; j <= spanWords.length; j += 1) {
      if (textWords[i - 1].word === spanWords[j - 1]) {
        current[j] = previous[j - 1] + 1;
        if (current[j] > best.length) best = { length: current[j], end: i - 1 };
      }
    }
    previous = current;
  }
  if (best.length < MIN_FUZZY_WORDS || best.length < spanWords.length * MIN_FUZZY_SHARE) return [];
  return [{ start: textWords[best.end - best.length + 1].start, end: textWords[best.end].end }];
}

/** Sorted, merged ranges; ranges a few characters apart (", " or " and ") become one. */
function mergeRanges(ranges, text = '') {
  const sorted = ranges.filter((r) => r && r.end > r.start).sort((a, b) => a.start - b.start);
  const out = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && (r.start <= last.end || /^[\s,;:]*(?:and|or)?[\s,;:]*$/i.test(String(text).slice(last.end, r.start)))) {
      last.end = Math.max(last.end, r.end);
    } else {
      out.push({ start: r.start, end: r.end });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Without a model: the clauses that share the most words with the claims
// ---------------------------------------------------------------------------

// Clause boundaries: after , ; : and sentence ends, and before "(a)" / "(2)" sub-clause labels.
const CLAUSE_BREAK_RE = /(?<=[,;:])\s+|(?<=[.?!]["”’)]?)\s+(?=[A-Z(“"\d])|\s+(?=\((?:[a-z]{1,4}|\d{1,3}[A-Z]?)\)\s)|\s+(?=(?:provided(?: further)? that|unless|except|subject to)\b)/gi;
const LEAD_WORDS_RE = /^(?:and|or|but|that|which|provided(?: further)? that|namely|viz\.?)\s+/i;
const MIN_CLAUSE_SHARED = 2;
const MIN_CLAUSE_PRECISION = 0.34;
const MAX_LEXICAL_SPANS = 3;

function clausesOf(text) {
  const source = String(text || '');
  const clauses = [];
  let start = 0;
  const push = (end) => {
    const raw = source.slice(start, end);
    const lead = raw.length - raw.trimStart().length;
    const body = raw.trim();
    if (body) clauses.push({ start: start + lead, end: start + lead + body.length, text: body });
  };
  CLAUSE_BREAK_RE.lastIndex = 0;
  let m;
  while ((m = CLAUSE_BREAK_RE.exec(source)) !== null) {
    push(m.index);
    start = m.index + m[0].length;
    if (m[0] === '') CLAUSE_BREAK_RE.lastIndex += 1;
  }
  push(source.length);
  return clauses;
}

/**
 * Ranges in `text` of the clauses that share the most words with the claims: [{ start, end }].
 * Used when no model is available, and for answers whose spans could not be found.
 */
function lexicalSpans(text, claims, { minShared = MIN_CLAUSE_SHARED, minPrecision = MIN_CLAUSE_PRECISION, max = MAX_LEXICAL_SPANS } = {}) {
  const claimTokens = new Map();
  for (const claim of claims || []) for (const [t, w] of supportTokens(claim)) claimTokens.set(t, Math.max(w, claimTokens.get(t) || 0));
  if (claimTokens.size < 2) return [];
  const scored = clausesOf(text).map((clause) => {
    // A bare sub-clause number ("(1)") is a label, not a word the claim shares.
    const tokens = supportTokens(clause.text.replace(/^\(?\d{1,3}[A-Z]?[.)]\s*/, ''));
    let shared = 0;
    let distinct = 0;
    let total = 0;
    for (const [t, w] of tokens) {
      total += w;
      if (claimTokens.has(t)) { shared += w; distinct += 1; }
    }
    return { ...clause, shared, precision: total ? shared / total : 0, distinct };
  }).filter((c) => c.distinct >= minShared && c.precision >= minPrecision);
  scored.sort((a, b) => (b.shared * b.precision) - (a.shared * a.precision));
  return mergeRanges(scored.slice(0, max).map((c) => {
    const lead = (c.text.match(LEAD_WORDS_RE) || [''])[0].length;
    let end = c.end;
    while (end > c.start && /[,;:\s]/.test(String(text)[end - 1])) end -= 1;
    return { start: c.start + lead, end };
  }), text);
}

// ---------------------------------------------------------------------------
// With a model
// ---------------------------------------------------------------------------

const cache = new Map();

function cacheKey(claims, paragraphs) {
  return crypto.createHash('sha1').update(JSON.stringify([claims, paragraphs])).digest('hex');
}

/** The claims of a request: one per line, de-duplicated, trimmed. */
function claimsFrom(value) {
  const list = Array.isArray(value) ? value : String(value || '').split(/\n+/);
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const claim = String(raw || '').replace(/\[\d{1,2}\]/g, '').replace(/\s+/g, ' ').trim().slice(0, MAX_CLAIM_CHARS);
    if (claim.length < 12 || seen.has(claim.toLowerCase())) continue;
    seen.add(claim.toLowerCase());
    out.push(claim);
    if (out.length >= MAX_CLAIMS) break;
  }
  return out;
}

function parseSpans(content, paragraphCount) {
  const raw = String(content || '');
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end <= start) throw new Error('no JSON in the reply');
  const parsed = JSON.parse(raw.slice(start, end + 1));
  const list = Array.isArray(parsed && parsed.spans) ? parsed.spans : [];
  return list
    .map((item) => ({ p: Number(item && item.p), text: String((item && item.text) || '').trim() }))
    .filter((item) => Number.isInteger(item.p) && item.p >= 1 && item.p <= paragraphCount && item.text.length >= 3);
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * The words of each paragraph that the claims rely on.
 *
 * @param {Object}   input
 * @param {string[]} input.claims      sentences of the answer that cite this source
 * @param {string[]} input.paragraphs  the candidate paragraphs of the source
 * @param {Function[]} input.models    async ({ systemPrompt, messages, temperature, maxTokens }) => { content },
 *                                     tried in order until one answers
 * @returns {Promise<{ ranges: Array<Array<{start,end}>>, method: string }>}
 *          ranges[i] are the marked ranges of paragraphs[i]
 */
async function extractSupportSpans({ claims, paragraphs, models = [] }) {
  const texts = [];
  let total = 0;
  for (const p of paragraphs || []) {
    const text = String(p || '').slice(0, MAX_PARAGRAPH_CHARS);
    if (total + text.length > MAX_TOTAL_CHARS) break;
    texts.push(text);
    total += text.length;
  }
  const empty = { ranges: (paragraphs || []).map(() => []), method: 'none' };
  const claimList = claimsFrom(claims);
  if (!texts.length || !claimList.length) return empty;

  const key = cacheKey(claimList, texts);
  if (cache.has(key)) return cache.get(key);

  let result = null;
  const userMessage = `CLAIMS\n${claimList.map((c, i) => `${i + 1}. ${c}`).join('\n')}\n\nPARAGRAPHS\n${texts.map((t, i) => `[P${i + 1}] ${t}`).join('\n\n')}`;
  for (const model of models) {
    try {
      const response = await withTimeout(model({
        systemPrompt: SYSTEM_PROMPT,
        messages: [{ role: 'user', content: userMessage }],
        temperature: 0,
        maxTokens: 900,
      }), EXTRACT_TIMEOUT_MS);
      const spans = parseSpans(response && response.content, texts.length);
      const ranges = (paragraphs || []).map((text, i) => mergeRanges(
        spans.filter((s) => s.p === i + 1).flatMap((s) => locateSpan(text, s.text)), text,
      ));
      result = { ranges, method: 'model' };
      break;
    } catch (error) {
      console.warn(`[Highlight] Span extraction failed: ${error.message}`);
    }
  }
  if (!result) return { ranges: (paragraphs || []).map((text) => lexicalSpans(text, claimList)), method: 'lexical' };

  // The model found nothing it could copy: mark the closest clauses rather than nothing.
  if (!result.ranges.some((r) => r.length)) {
    result = { ranges: (paragraphs || []).map((text) => lexicalSpans(text, claimList)), method: 'lexical-after-model' };
  }
  cache.set(key, result);
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  return result;
}

/** Phrases (not ranges) for a book passage: the marked words of `text` as strings. */
function rangesToPhrases(text, ranges) {
  return (ranges || []).map((r) => String(text).slice(r.start, r.end).replace(/\s+/g, ' ').trim()).filter((s) => s.length >= 3);
}

module.exports = {
  SYSTEM_PROMPT,
  extractSupportSpans,
  lexicalSpans,
  locateSpan,
  mergeRanges,
  claimsFrom,
  rangesToPhrases,
  normalize,
};
