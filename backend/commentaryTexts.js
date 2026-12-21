/**
 * commentaryTexts.js
 *
 * The commentary as it is printed: whole sections, in chapters, with their footnotes.
 *
 * The search index holds a commentary in slices without its footnote links. The complete
 * sections are kept in embedding/commentary_texts.json (made by embedding/build_commentary.py
 * from the commentary supplied by CLA): one line per paragraph, "## " before a heading, a
 * footnote reference as the character U+E000 + number, and U+E400 + number at the start of the
 * footnote itself. A reader who opens a cited passage sees the whole section it comes from and
 * can go on to any other section of the same chapter.
 */

const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, '..', 'embedding', 'commentary_texts.json');
let data = null;

function load() {
  if (data) return data;
  try {
    data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch (err) {
    console.warn('[Commentary] Section texts not read:', err.message);
    data = { records: {}, chapters: [] };
  }
  return data;
}

const lettersOnly = (text) => String(text || '').toLowerCase().replace(/[^a-z]+/g, '');

/** One commentary section: { id, no, title, complete, text, chapter: { no, title, sections: [{id, no, title}] } } */
function commentarySection(id) {
  const { records, chapters } = load();
  const key = String(id || '');
  const record = Object.prototype.hasOwnProperty.call(records, key) ? records[key] : null;
  if (!record) return null;
  const chapter = chapters.find((c) => c.ids.map(String).includes(key)) || null;
  return {
    id: key,
    ...record,
    chapter: chapter && {
      no: chapter.no,
      title: chapter.title,
      sections: chapter.ids.map((i) => ({ id: String(i), no: records[i] && records[i].no, title: records[i] && records[i].title })),
    },
  };
}

/**
 * The record with the whole section as printed in place of its indexed slices; the cited slices
 * are found in it by their words.
 * @returns {{ details: Object, citedIds: string[] }}
 */
function withCommentaryText(details, section, citedIds = []) {
  if (!section || !section.text) return { details, citedIds };
  const lines = section.text.split('\n').filter((line) => line.trim());
  const chunks = lines.map((line, k) => ({ id: `line|${section.id}|${k}`, index: k, text: `${line}\n`, full_text: `${line}\n` }));
  const wanted = new Set(citedIds.map(String));
  const slices = ((details && details.chunks) || [])
    .filter((c) => wanted.has(String(c.id)))
    .map((c) => lettersOnly(c.full_text || c.text));
  const mapped = [];
  lines.forEach((line, k) => {
    const letters = lettersOnly(line);
    if (letters.length < 12) return;
    // A slice can start or end inside a paragraph: its first or last words are enough.
    const probes = letters.length <= 60 ? [letters] : [letters.slice(0, 60), letters.slice(-60)];
    if (slices.some((slice) => probes.some((probe) => slice.includes(probe)) || (slice.length > 80 && letters.includes(slice.slice(0, 80))))) mapped.push(chunks[k].id);
  });
  return {
    details: { ...details, document: { ...(details && details.document) }, chunks, complete: section.complete !== false, commentary: section },
    citedIds: mapped.length ? mapped : citedIds,
  };
}

/**
 * For a question that asks for the commentary: the whole section in place of the slice that was
 * found, so the answer is not written from a fragment. One passage per section.
 */
function withWholeCommentary(passages, { maxSections = 2, maxChars = 9000 } = {}) {
  const done = new Set();
  const out = [];
  for (const p of passages || []) {
    if (!p || !/commentary/i.test(String(p.source_table || ''))) { out.push(p); continue; }
    const section = commentarySection(p.record_id);
    if (!section) { out.push(p); continue; }
    if (done.has(section.id)) continue;
    if (done.size >= maxSections) { out.push(p); continue; }
    done.add(section.id);
    const text = section.text.replace(/[\uE000-\uE7FF]/g, '').replace(/^## /gm, '').slice(0, maxChars);
    out.push({ ...p, chunk_text: text, chunk_body: text });
  }
  return out;
}

module.exports = { commentarySection, withCommentaryText, withWholeCommentary };
