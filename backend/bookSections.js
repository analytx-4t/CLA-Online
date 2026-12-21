/**
 * bookSections.js
 *
 * The chapters and sections of the CLA books (embedding/book_sections.json, made by
 * embedding/build_book_sections.py from the PDFs' outlines), so that a cited passage opens
 * inside the whole section it comes from. Pages are PDF pages; pageLabel() gives the number
 * printed on the page ("4.12": chapter 4, page 12).
 */

const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, '..', 'embedding', 'book_sections.json');
// A chapter without sections is shown as a whole up to this many pages, else around the citation.
const MAX_SECTION_PAGES = 90;
let books = null;

function chaptersOf(fileName) {
  if (!books) {
    books = new Map();
    try {
      for (const [name, chapters] of Object.entries(JSON.parse(fs.readFileSync(FILE, 'utf8')))) books.set(name.toLowerCase(), chapters);
    } catch (error) {
      console.warn('[Books] book_sections.json not readable:', error.message);
    }
  }
  return books.get(String(fileName || '').toLowerCase()) || [];
}

const key = (text) => String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, '');

/** { chapter, section: { title, start, end }, index } for a page; index is -1 before the first section. */
function sectionAt(fileName, page, heading = '') {
  const chapter = chaptersOf(fileName).find((c) => page >= c.start && page <= c.end);
  if (!chapter) return null;
  const sections = chapter.sections || [];
  const holding = sections.map((s, index) => ({ s, index })).filter(({ s }) => page >= s.start && page <= s.end);
  if (holding.length) {
    const named = holding.find(({ s }) => key(heading).length > 8 && key(s.title).startsWith(key(heading).slice(0, 40)));
    const { s, index } = named || holding[holding.length - 1];
    return { chapter, section: s, index };
  }
  const before = sections.length ? sections[0].start - 1 : chapter.end;
  if (page > before || before - chapter.start >= MAX_SECTION_PAGES) return null;
  return { chapter, section: { title: chapter.title, start: chapter.start, end: before }, index: -1 };
}

function pageLabel(fileName, page) {
  const chapter = chaptersOf(fileName).find((c) => page >= c.start && page <= c.end);
  return chapter && /^\d+$/.test(String(chapter.no || '')) ? `${chapter.no}.${page - chapter.start + 1}` : String(page);
}

module.exports = { sectionAt, pageLabel, chaptersOf };
