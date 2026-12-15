/**
 * answerFormat.js
 *
 * The answer layout the client asked for (CLA Online Feedback, part A), enforced on every answer
 * whatever the model wrote:
 *
 *   1. no "Position: Settled / Settled, subject to facts" line;
 *   2. no "Route map" section;
 *   3. Summary first, then the analysis, and Assumptions after them;
 *   4. no point made twice (a sentence repeated in a later section is dropped);
 *   5. no Sources list inside the answer: the numbered, pinpoint sources are shown under it, so
 *      an Act-level list at the end ("Competition Act") only repeats them.
 *
 * Pure text in, text out, so it is unit-tested without a model.
 */

const POSITION_LINE_RE = /^\s*(?:[-*]\s*)?(?:\*\*|__)?\s*(?:legal\s+)?position\s*(?:\*\*|__)?\s*[:\-–—]\s*(?:\*\*|__)?.*$/i;
const SHORT_ANSWER_RE = /^\s*(?:\*\*|__)?\s*(?:short\s+answer|summary|answer|bottom\s+line)\s*:?\s*(?:\*\*|__)?\s*:?\s*(.*)$/i;
const HEADING_RE = /^\s*(#{1,6})\s+(.*?)\s*#*\s*$/;
const BOLD_HEADING_RE = /^\s*(?:\*\*|__)([^*_]{2,80})(?:\*\*|__)\s*:?\s*$/;

const DROP_SECTIONS = [/^route\s*map\b/i, /^sources?(?:\s+(?:used|relied\s+on|cited))?$/i, /^position$/i, /^authorities$/i];
const ASSUMPTION_SECTION = /^(?:key\s+)?assumptions?\b|^pivot\s+facts\b/i;
const CLOSING_LINES = /not legal advice|^please note\b|^\*\*please note/i;

function headingOf(line) {
  const md = line.match(HEADING_RE);
  if (md) return { level: md[1].length, text: md[2].replace(/^(?:\*\*|__)|(?:\*\*|__)$/g, '').replace(/:$/, '').trim() };
  const bold = line.match(BOLD_HEADING_RE);
  if (bold && !/[.;]$/.test(bold[1].trim())) return { level: 3, text: bold[1].replace(/:$/, '').trim() };
  return null;
}

/** Splits an answer into a preamble and sections ({ heading, level, lines }). */
function splitSections(text) {
  const sections = [{ heading: null, level: 0, lines: [] }];
  for (const line of text.split('\n')) {
    const h = headingOf(line);
    if (h) sections.push({ heading: h.text, level: h.level, lines: [] });
    else sections[sections.length - 1].lines.push(line);
  }
  return sections;
}

function sectionText(section) {
  const head = section.heading ? `${'#'.repeat(Math.max(2, section.level || 3))} ${section.heading}\n` : '';
  return `${head}${section.lines.join('\n')}`.trim();
}

function normalizeForCompare(sentence) {
  return String(sentence || '')
    .toLowerCase()
    .replace(/\[\d{1,2}\]/g, ' ')
    .replace(/[*_=`>#]/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenSet(sentence) {
  return new Set(normalizeForCompare(sentence).split(' ').filter((w) => w.length > 2));
}

function similarity(a, b) {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const w of a) if (b.has(w)) shared += 1;
  return shared / Math.min(a.size, b.size);
}

const SENTENCE_SPLIT_RE = /(?<=[.!?])(?:\s*\[\d{1,2}\])*\s+(?=[A-Z(“"*])/g;

/**
 * Drops sentences that restate one already made earlier in the answer (same content words,
 * 90%+ overlap, at least 8 words). The Summary may state the conclusion the analysis reaches;
 * what goes is the third and fourth restatement in later sections.
 */
function removeRepetition(text) {
  const seen = [];
  const out = [];
  let removed = 0;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || headingOf(line) || CLOSING_LINES.test(trimmed) || /^\|/.test(trimmed)) {
      out.push(line);
      continue;
    }
    const prefix = (line.match(/^\s*(?:[-*]\s+|\d+[.)]\s+|>\s*)/) || [''])[0];
    const body = line.slice(prefix.length);
    const sentences = body.split(SENTENCE_SPLIT_RE);
    const kept = [];
    for (const sentence of sentences) {
      const tokens = tokenSet(sentence);
      const isRepeat = tokens.size >= 8 && seen.some((prior) => similarity(tokens, prior) >= 0.9);
      if (isRepeat) {
        removed += 1;
        continue;
      }
      if (tokens.size >= 8) seen.push(tokens);
      kept.push(sentence);
    }
    const rebuilt = kept.join(' ').trim();
    if (rebuilt) out.push(prefix + rebuilt);
    else if (!prefix) out.push('');
  }
  return { text: out.join('\n'), removed };
}

/**
 * @param {string} answer  Draft answer (Markdown, [N] markers).
 * @returns {{ answer: string, stats: object }}
 */
function enforceAnswerFormat(answer) {
  const stats = { positionRemoved: 0, sectionsDropped: [], assumptionsMoved: false, repeatsRemoved: 0 };
  let text = String(answer || '').replace(/\r\n?/g, '\n');

  // 1. Position line(s), wherever they are.
  text = text.split('\n').filter((line) => {
    if (POSITION_LINE_RE.test(line) && line.length < 220) {
      stats.positionRemoved += 1;
      return false;
    }
    return true;
  }).join('\n');

  const sections = splitSections(text);

  // "**Short answer:** ..." in the preamble becomes the Summary section.
  const preamble = sections[0];
  const summaryLines = [];
  const restPreamble = [];
  let inShortAnswer = false;
  for (const line of preamble.lines) {
    const m = line.match(SHORT_ANSWER_RE);
    if (m && /short\s+answer|summary|bottom\s+line/i.test(line.slice(0, 40)) && /^\s*(?:\*\*|__)/.test(line)) {
      inShortAnswer = true;
      if (m[1].trim()) summaryLines.push(m[1].replace(/^(?:\*\*|__)\s*/, '').trim());
      continue;
    }
    if (inShortAnswer) summaryLines.push(line);
    else restPreamble.push(line);
  }
  preamble.lines = restPreamble;
  if (summaryLines.join('').trim()) {
    sections.splice(1, 0, { heading: 'Summary', level: 2, lines: summaryLines });
  } else if (restPreamble.join('').trim() && !sections.some((s) => s.heading && /^(summary|overview)$/i.test(s.heading))) {
    // An answer that opens with its conclusion but no heading: that opening is the Summary.
    const closing = restPreamble.filter((l) => CLOSING_LINES.test(l.trim()));
    const opening = restPreamble.filter((l) => !CLOSING_LINES.test(l.trim()));
    if (sections.length > 1 && opening.join('').trim()) {
      preamble.lines = closing;
      sections.splice(1, 0, { heading: 'Summary', level: 2, lines: opening });
    }
  }

  // 2 and 5. Route map, Sources and similar sections go, with any sub-sections inside them.
  const kept = [];
  let dropLevel = null;
  for (const section of sections) {
    if (dropLevel !== null) {
      if (section.heading && section.level <= dropLevel) dropLevel = null;
      else {
        // Keep the closing lines that followed a dropped Sources list.
        const closing = section.lines.filter((l) => CLOSING_LINES.test(l.trim()));
        if (closing.length) kept.push({ heading: null, level: 0, lines: closing });
        continue;
      }
    }
    if (section.heading && DROP_SECTIONS.some((re) => re.test(section.heading))) {
      stats.sectionsDropped.push(section.heading);
      dropLevel = section.level;
      const closing = section.lines.filter((l) => CLOSING_LINES.test(l.trim()));
      if (closing.length) kept.push({ heading: null, level: 0, lines: closing });
      continue;
    }
    kept.push(section);
  }

  // 3. Assumptions after the analysis: just before the closing notes.
  const assumptionIdx = kept.findIndex((s) => s.heading && ASSUMPTION_SECTION.test(s.heading));
  if (assumptionIdx !== -1) {
    const assumption = kept[assumptionIdx];
    const block = [assumption];
    let j = assumptionIdx + 1;
    while (j < kept.length && kept[j].heading && kept[j].level > assumption.level) block.push(kept[j++]);
    kept.splice(assumptionIdx, block.length);
    // Closing notes ("Please note", the disclaimer) stay last.
    let insertAt = kept.length;
    while (insertAt > 1) {
      const prev = kept[insertAt - 1];
      const onlyClosing = (!prev.heading || /^please note$/i.test(prev.heading))
        && prev.lines.filter((l) => l.trim()).every((l) => CLOSING_LINES.test(l.trim()) || /^please note/i.test(prev.heading || ''));
      if (!onlyClosing) break;
      insertAt -= 1;
    }
    // The disclaimer often trails the last section's lines rather than standing alone.
    const last = kept[insertAt - 1];
    let trailing = [];
    if (last && insertAt === kept.length) {
      const idx = last.lines.findIndex((l) => CLOSING_LINES.test(l.trim()));
      if (idx !== -1) {
        trailing = last.lines.splice(idx);
      }
    }
    kept.splice(insertAt, 0, ...block);
    if (trailing.length) kept.push({ heading: null, level: 0, lines: trailing });
    stats.assumptionsMoved = assumptionIdx !== insertAt;
  }

  // Main headings at "##", everything else at "###". The analysis section the reasoning
  // prompt calls "Step-by-step analysis" is the answer's Analysis.
  if (!kept.some((s) => s.heading && /^analysis$/i.test(s.heading))) {
    const analysis = kept.find((s) => s.heading && /\banalysis\b/i.test(s.heading));
    if (analysis) analysis.heading = 'Analysis';
  }
  for (const section of kept) {
    if (!section.heading) continue;
    section.level = /^(summary|overview|analysis|assumptions?(?:\s+and\s+pivot\s+facts)?|conclusion)$/i.test(section.heading) ? 2 : 3;
    if (/^assumptions?\s+and\s+pivot\s+facts$/i.test(section.heading)) section.heading = 'Assumptions';
  }

  text = kept.map(sectionText).filter(Boolean).join('\n\n');

  // 4. Repetition.
  const deduped = removeRepetition(text);
  stats.repeatsRemoved = deduped.removed;
  text = deduped.text;

  // An empty section left behind by the clean-up goes too.
  const finalSections = splitSections(text).filter((s, i, all) => {
    if (!s.heading) return true;
    const hasBody = s.lines.some((l) => l.trim());
    const next = all[i + 1];
    return hasBody || (next && next.level > s.level);
  });
  text = finalSections.map(sectionText).filter(Boolean).join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
  return { answer: text, stats };
}

module.exports = { enforceAnswerFormat, removeRepetition, splitSections };
