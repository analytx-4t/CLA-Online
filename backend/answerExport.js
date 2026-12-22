/**
 * answerExport.js
 *
 * Exports one answer, with its numbered citations and source list, as a Word document
 * (.docx) or as a print-ready page the browser saves as PDF. Both use Times New Roman, the
 * typeface of the chat.
 */

const JSZip = require('jszip');
const { withCurrentDisclaimer, renumberByAppearance, stripAmendedTill } = require('./citations');
const { stripNoAnswerLead } = require('./noAnswer');
const { presentAnswer } = require('./answerPresentation');

const FONT = 'Times New Roman';
const DISCLAIMER_RE = /not legal advice|does not constitute legal advice/i;

// An answer saved earlier: sources numbered in the order the text cites them, current disclaimer.
function current(savedAnswer, savedSources) {
  const { answer, sources } = presentAnswer(savedAnswer, savedSources);
  // A suggested question is a link in the chat ([question](#ask)); on paper it is plain text.
  const text = stripAmendedTill(stripNoAnswerLead(answer)).replace(/\[([^\]\n]{3,300})\]\(#ask\)/g, '$1');
  return renumberByAppearance(withCurrentDisclaimer(text), numbered(sources));
}

function escapeXml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function escapeHtml(text) {
  return escapeXml(text).replace(/'/g, '&#39;');
}

// Splits "plain **bold** ==highlight== [1]" into runs.
function inlineRuns(text) {
  const runs = [];
  const re = /(\*\*[^*]+\*\*|==[^=]+==|\*[^*\s][^*]*\*|\[\d{1,2}\])/g;
  let last = 0;
  let match;
  const source = String(text || '');
  while ((match = re.exec(source)) !== null) {
    if (match.index > last) runs.push({ text: source.slice(last, match.index) });
    const token = match[0];
    if (token.startsWith('**')) runs.push({ text: token.slice(2, -2), bold: true });
    else if (token.startsWith('==')) runs.push({ text: token.slice(2, -2), bold: true });
    else if (token.startsWith('[')) runs.push({ text: token, superscript: true });
    else runs.push({ text: token.slice(1, -1), italic: true });
    last = match.index + token.length;
  }
  if (last < source.length) runs.push({ text: source.slice(last) });
  return runs;
}

// Markdown answer -> blocks: { kind: 'h2'|'h3'|'p'|'li'|'oli'|'quote', text, n }
function answerBlocks(markdown) {
  const blocks = [];
  let paragraph = [];
  const flush = () => {
    if (paragraph.length) blocks.push({ kind: 'p', text: paragraph.join(' ') });
    paragraph = [];
  };
  for (const raw of String(markdown || '').replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim();
    if (!line) { flush(); continue; }
    let m;
    if ((m = line.match(/^#{1,2}\s+(.*)$/))) { flush(); blocks.push({ kind: 'h2', text: m[1] }); continue; }
    if ((m = line.match(/^#{3,6}\s+(.*)$/))) { flush(); blocks.push({ kind: 'h3', text: m[1] }); continue; }
    if ((m = line.match(/^[-*•]\s+(.*)$/))) { flush(); blocks.push({ kind: 'li', text: m[1] }); continue; }
    if ((m = line.match(/^(\d+)[.)]\s+(.*)$/))) { flush(); blocks.push({ kind: 'oli', text: m[2], n: m[1] }); continue; }
    if ((m = line.match(/^>\s?(.*)$/))) { flush(); blocks.push({ kind: 'quote', text: m[1] }); continue; }
    paragraph.push(line);
  }
  flush();
  return blocks;
}

// Answers saved before sources were numbered: number them in order so no "[undefined]" is printed.
function numbered(sources) {
  return (Array.isArray(sources) ? sources : []).filter(Boolean).map((s, i) => (s.number != null ? s : { ...s, number: i + 1 }));
}

function sourceLine(source) {
  const parts = [source.title || 'Source'];
  if (source.is_book) {
    if (source.edition) parts.push(`${source.edition} edition`);
    if (source.page_label || source.page_number) parts.push(`p. ${source.page_label || source.page_number}`);
  } else {
    if (source.author) parts.push(`by ${source.author}`);
    if (source.type_label) parts.push(source.type_label);
    if (source.doc_date) parts.push(String(source.doc_date).slice(0, 10));
  }
  return parts.join(', ');
}

// ---------------------------------------------------------------------------
// Word
// ---------------------------------------------------------------------------

function runXml({ text, bold, italic, superscript, color }, size = 24) {
  const props = [
    `<w:rFonts w:ascii="${FONT}" w:hAnsi="${FONT}" w:cs="${FONT}"/>`,
    bold ? '<w:b/>' : '',
    italic ? '<w:i/>' : '',
    color ? `<w:color w:val="${color}"/>` : '',
    superscript ? '<w:vertAlign w:val="superscript"/>' : '',
    `<w:sz w:val="${size}"/>`,
  ].join('');
  const run = `<w:r><w:rPr>${props}</w:rPr><w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r>`;
  // A citation number links to its entry in the Sources list.
  const n = superscript && (String(text).match(/^\[(\d+)\]$/) || [])[1];
  return n ? `<w:hyperlink w:anchor="src_${n}" w:history="1">${run}</w:hyperlink>` : run;
}

function paragraphXml(runs, { size = 24, spacingAfter = 160, indent = 0, keepBold = false, italic = false, color = null } = {}) {
  const ind = indent ? `<w:ind w:left="${indent}" w:hanging="280"/>` : '';
  const body = runs.map((r) => runXml({ ...r, bold: r.bold || keepBold, italic: r.italic || italic, color }, size)).join('');
  return `<w:p><w:pPr><w:spacing w:after="${spacingAfter}" w:line="300" w:lineRule="auto"/>${ind}</w:pPr>${body}</w:p>`;
}

function documentXml({ question, answer: savedAnswer, sources: savedSources, exportedAt }) {
  const { answer, sources } = current(savedAnswer, savedSources);
  const parts = [];
  parts.push(paragraphXml([{ text: 'CLA Online — Research note' }], { size: 32, keepBold: true, spacingAfter: 80 }));
  parts.push(paragraphXml([{ text: `Exported ${exportedAt}` }], { size: 20, italic: true, spacingAfter: 240 }));
  if (question) {
    parts.push(paragraphXml([{ text: 'Question' }], { size: 26, keepBold: true, spacingAfter: 80 }));
    parts.push(paragraphXml([{ text: question }], { spacingAfter: 240 }));
  }
  for (const block of answerBlocks(answer)) {
    if (block.kind === 'h2') parts.push(paragraphXml(inlineRuns(block.text), { size: 28, keepBold: true, spacingAfter: 100 }));
    else if (block.kind === 'h3') parts.push(paragraphXml(inlineRuns(block.text), { size: 25, keepBold: true, spacingAfter: 80 }));
    else if (block.kind === 'li') parts.push(paragraphXml([{ text: '•  ' }, ...inlineRuns(block.text)], { indent: 560 }));
    else if (block.kind === 'oli') parts.push(paragraphXml([{ text: `${block.n}.  ` }, ...inlineRuns(block.text)], { indent: 560 }));
    else if (block.kind === 'quote') parts.push(paragraphXml(inlineRuns(block.text), { indent: 560, italic: true }));
    // The disclaimer: smaller, grey type.
    else if (DISCLAIMER_RE.test(block.text)) parts.push(paragraphXml(inlineRuns(block.text), { size: 18, color: '7A7A7A' }));
    else parts.push(paragraphXml(inlineRuns(block.text)));
  }
  if (sources && sources.length) {
    parts.push(paragraphXml([{ text: 'Sources' }], { size: 28, keepBold: true, spacingAfter: 100 }));
    for (const source of numbered(sources)) {
      const mark = `<w:bookmarkStart w:id="${source.number}" w:name="src_${source.number}"/><w:bookmarkEnd w:id="${source.number}"/>`;
      parts.push(paragraphXml([{ text: `[${source.number}]  ` , bold: true }, { text: sourceLine(source) }], { indent: 560, size: 22 }).replace('</w:pPr>', `</w:pPr>${mark}`));
    }
  }
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${parts.join('')}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body></w:document>`;
}

async function answerToDocx({ question, answer, sources, exportedAt = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) }) {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  zip.file('_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  zip.file('word/_rels/document.xml.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>');
  zip.file('word/document.xml', documentXml({ question, answer, sources, exportedAt }));
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

// ---------------------------------------------------------------------------
// Print view (saved as PDF from the browser's print dialog)
// ---------------------------------------------------------------------------

function inlineHtml(text) {
  return inlineRuns(text).map((r) => {
    const t = escapeHtml(r.text);
    if (r.superscript) {
      const n = (r.text.match(/\d+/) || [])[0];
      return n ? `<sup><a href="#src-${n}">${t}</a></sup>` : `<sup>${t}</sup>`;
    }
    if (r.bold) return `<strong>${t}</strong>`;
    if (r.italic) return `<em>${t}</em>`;
    return t;
  }).join('');
}

function answerToPrintHtml({ question, answer: savedAnswer, sources: savedSources, exportedAt = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }), autoPrint = true }) {
  const { answer, sources } = current(savedAnswer, savedSources);
  const body = [];
  let list = null;
  const closeList = () => { if (list) { body.push(`</${list}>`); list = null; } };
  for (const block of answerBlocks(answer)) {
    if (block.kind === 'li' || block.kind === 'oli') {
      const tag = block.kind === 'li' ? 'ul' : 'ol';
      if (list !== tag) { closeList(); body.push(tag === 'ol' && Number(block.n) > 1 ? `<ol start="${Number(block.n)}">` : `<${tag}>`); list = tag; }
      body.push(`<li>${inlineHtml(block.text)}</li>`);
      continue;
    }
    closeList();
    if (block.kind === 'h2') body.push(`<h2>${inlineHtml(block.text)}</h2>`);
    else if (block.kind === 'h3') body.push(`<h3>${inlineHtml(block.text)}</h3>`);
    else if (block.kind === 'quote') body.push(`<blockquote>${inlineHtml(block.text)}</blockquote>`);
    else body.push(`<p${DISCLAIMER_RE.test(block.text) ? ' class="note"' : ''}>${inlineHtml(block.text)}</p>`);
  }
  closeList();
  const sourceItems = numbered(sources).map((s) => `<li id="src-${s.number}"><span class="n">[${s.number}]</span> ${escapeHtml(sourceLine(s))}</li>`).join('');
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>CLA Online — Research note</title>
<style>
@page { size: A4; margin: 22mm 20mm; }
body { font-family: "Times New Roman", Times, serif; color: #1d1d1b; font-size: 12pt; line-height: 1.55; max-width: 720px; margin: 32px auto; padding: 0 16px; }
header { border-bottom: 1px solid #d9d4c7; margin-bottom: 18px; padding-bottom: 10px; }
header h1 { font-size: 18pt; margin: 0 0 4px; } header p { margin: 0; color: #6b665c; font-size: 10pt; font-style: italic; }
.q { background: #f6f3ec; border-radius: 6px; padding: 10px 14px; margin: 0 0 18px; }
h2 { font-size: 14pt; margin: 20px 0 6px; } h3 { font-size: 12.5pt; margin: 14px 0 4px; }
sup { font-size: 8pt; color: #7a5c1e; } sup a { color: inherit; text-decoration: none; } .sources li:target { background: #fff3c4; } p.note { color: #7a7a7a; font-size: 9pt; margin-top: 18px; }
blockquote { border-left: 3px solid #d9d4c7; margin: 8px 0; padding: 2px 12px; font-style: italic; }
.sources { border-top: 1px solid #d9d4c7; margin-top: 22px; padding-top: 8px; font-size: 10.5pt; }
.sources ol { list-style: none; padding: 0; } .sources li { margin: 0 0 4px; } .n { font-weight: bold; }
@media print { body { margin: 0; } }
</style></head><body>
<header><h1>CLA Online — Research note</h1><p>Exported ${escapeHtml(exportedAt)}</p></header>
${question ? `<div class="q"><strong>Question.</strong> ${escapeHtml(question)}</div>` : ''}
${body.join('\n')}
${sourceItems ? `<section class="sources"><h2>Sources</h2><ol>${sourceItems}</ol></section>` : ''}
${autoPrint ? '<script>window.addEventListener("load",function(){setTimeout(function(){window.print();},250);});</script>' : ''}
</body></html>`;
}

// ---------------------------------------------------------------------------
// Whole chat as plain text (opens in any editor; no markdown symbols)
// ---------------------------------------------------------------------------

function plainInline(text) {
  return inlineRuns(text).map((run) => run.text).join('').replace(/\s+/g, ' ').trim();
}

function answerToPlainText(markdown) {
  const lines = [];
  for (const block of answerBlocks(markdown)) {
    const text = plainInline(block.text);
    if (!text) continue;
    if (block.kind === 'h2') lines.push('', text.toUpperCase());
    else if (block.kind === 'h3') lines.push('', text);
    else if (block.kind === 'li') lines.push(`  • ${text}`);
    else if (block.kind === 'oli') lines.push(`  ${block.n}. ${text}`);
    else if (block.kind === 'quote') lines.push(`  "${text}"`);
    else lines.push('', text);
  }
  return lines.join('\n').replace(/^\n+/, '');
}

function chatToPlainText({ title, messages, exportedAt = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) }) {
  const rule = '-'.repeat(60);
  const out = [title || 'CLA Online chat', `CLA Online — exported ${exportedAt}`, ''];
  let q = 0;
  for (const msg of messages || []) {
    if (msg.role === 'user') {
      q += 1;
      out.push(rule, `QUESTION ${q}`, String(msg.content || '').trim(), '');
      continue;
    }
    if (msg.role !== 'assistant' || !String(msg.content || '').trim()) continue;
    const { answer, sources } = current(msg.content, (msg.metadata && msg.metadata.sources) || []);
    out.push('ANSWER', answerToPlainText(answer), '');
    if (sources.length) {
      out.push('Sources');
      sources.forEach((source) => out.push(`  [${source.number}] ${sourceLine(source)}`));
      out.push('');
    }
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n');
}

function exportFileName(question, extension) {
  const base = String(question || 'CLA answer').replace(/[^A-Za-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || 'CLA answer';
  return `${base}.${extension}`;
}

module.exports = { sourceLine, answerToDocx, answerToPrintHtml, answerBlocks, inlineRuns, exportFileName, chatToPlainText };
