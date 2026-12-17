/**
 * workspaceRoutes.js
 *
 * HTTP routes of the shared chat workspace and the reading tools around an answer:
 *
 *   GET    /api/app-config                         what the chat shows (examples, upload switch)
 *   GET    /api/workspace                          all chats and projects
 *   GET    /api/chat/sessions                      all chats
 *   POST   /api/chat/sessions                      { session_id?, title?, project_id? }
 *   GET    /api/chat/sessions/search?q=            chats whose title or messages match
 *   GET    /api/chat/sessions/:id/messages         one chat with its messages
 *   PATCH  /api/chat/sessions/:id                  { title?, project_id? }  (rename / move)
 *   DELETE /api/chat/sessions/:id
 *   POST   /api/chat/sessions/:id/truncate         { message_id }  (edit & resend, regenerate)
 *   GET    /api/chat/sessions/:id/export           the chat as Markdown
 *   GET    /api/chat/messages/:id/export?format=docx|pdf|html   one answer with its citations (Word, PDF file, print page)
 *   POST   /api/chat/messages/:id/feedback         { rating: 'up'|'down'|null, comment? }
 *   GET    /api/projects    POST /api/projects { name }
 *   PATCH  /api/projects/:id { name }   DELETE /api/projects/:id
 *   GET    /api/book-view?file=&page=&q=           the cited passage of a book only (cropped from the page), no download
 *   GET    /api/book-page.png?file=&page=&cited=&q=  one rendered book page
 */

const fs = require('fs');
const path = require('path');
const { answerToDocx, answerToPrintHtml, exportFileName, chatToPlainText } = require('./answerExport');
const { extractSupportSpans, rangesToPhrases, lexicalSpans, claimsFrom } = require('./highlightSpans');

const ATTACHMENTS_ENABLED = String(process.env.ATTACHMENTS_ENABLED || 'false').toLowerCase() === 'true';
// How far a reader may page away from the cited page in the book viewer.
const BOOK_PAGE_WINDOW = Number(process.env.BOOK_PAGE_WINDOW || 2);

// The viewer only ever shows a few pages around a citation; a visitor asking for far more
// distinct pages than reading answers needs is copying the book, and is refused for a while.
const BOOK_PAGE_LIMIT = Number(process.env.BOOK_PAGE_LIMIT || 80);
const BOOK_PAGE_PERIOD_MS = 60 * 60 * 1000;
const pageRequests = new Map();
function visitorOf(req) {
  const forwarded = String((req.headers && req.headers['x-forwarded-for']) || '').split(',')[0].trim();
  return forwarded || (req.socket && req.socket.remoteAddress) || 'unknown';
}
function allowBookPage(req, pageKey, now = Date.now()) {
  const visitor = visitorOf(req);
  let entry = pageRequests.get(visitor);
  if (!entry || now - entry.since > BOOK_PAGE_PERIOD_MS) {
    entry = { since: now, pages: new Set() };
    pageRequests.set(visitor, entry);
    if (pageRequests.size > 5000) pageRequests.delete(pageRequests.keys().next().value);
  }
  if (entry.pages.has(pageKey)) return true;
  if (entry.pages.size >= BOOK_PAGE_LIMIT) return false;
  entry.pages.add(pageKey);
  return true;
}
const BOOK_IMAGE_CACHE_SIZE = 60;

const EXAMPLE_QUESTIONS = [
  'Does a private company need shareholder approval for a rights issue of shares?',
  'What are the pricing guidelines when an Indian resident transfers shares of an Indian company to a non-resident?',
  "Who is an 'insider' under the SEBI (Prohibition of Insider Trading) Regulations, 2015?",
  'Can a foreign national be a director of an Indian private company?',
];

function sendJson(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  if (req._parsedBody !== undefined) return Promise.resolve(req._parsedBody);
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 1e6) {
        reject(Object.assign(new Error('Request too large.'), { statusCode: 413 }));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        req._parsedBody = body ? JSON.parse(body) : {};
        resolve(req._parsedBody);
      } catch (error) {
        reject(Object.assign(new Error('The request body is not valid JSON.'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function escapeHtml(text) {
  return String(text == null ? '' : text)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// ---------------------------------------------------------------------------
// Books
// ---------------------------------------------------------------------------

let bookCatalogue = null;
function bookEntry(fileName) {
  if (!bookCatalogue) {
    bookCatalogue = new Map();
    try {
      const file = path.join(__dirname, '..', 'embedding', 'book_catalogue.json');
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      for (const book of data.books || []) bookCatalogue.set(String(book.file_name).toLowerCase(), book);
    } catch (error) {
      console.warn('[Books] book_catalogue.json not readable:', error.message);
    }
  }
  return bookCatalogue.get(String(fileName || '').toLowerCase()) || null;
}

const imageCache = new Map();
function cacheImage(key, value) {
  imageCache.set(key, value);
  if (imageCache.size > BOOK_IMAGE_CACHE_SIZE) imageCache.delete(imageCache.keys().next().value);
}

function clampPage(page, cited, total) {
  const n = Math.round(Number(page)) || cited || 1;
  const lo = Math.max(1, (cited || n) - BOOK_PAGE_WINDOW);
  const hi = Math.min(total || Infinity, (cited || n) + BOOK_PAGE_WINDOW);
  return Math.min(Math.max(n, lo), hi);
}

/**
 * The cited passage of a book and nothing else: the book's name, author and edition, the
 * chapter and heading the passage sits under, then the highlighted lines cropped from the
 * printed page. When the printed lines cannot be matched, the cited text is shown instead.
 */
function bookViewHtml({ book, fileName, excerpt, query, embed, theme }) {
  const title = book ? book.title : String(fileName || '').replace(/\.pdf$/i, '').replace(/_PRINT.*$/i, '').replace(/_/g, ' ');
  const author = book && book.author ? book.author : '';
  const details = book ? [book.edition ? `${book.edition} edition` : '', book.publisher || ''].filter(Boolean).join(' · ') : '';
  const ex = { ...(excerpt || {}) };
  const same = (a, b) => String(a || '').toLowerCase().replace(/[^a-z0-9]+/g, '') === String(b || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  // On front-matter pages the running head is only the book's own title.
  if (same(ex.chapter, title) || same(ex.chapter, author)) ex.chapter = '';
  const crops = Array.isArray(ex.crops) ? ex.crops : [];
  const pageLabels = [...new Set(crops.map((c) => c.label))];
  const pageText = pageLabels.length ? `Page${pageLabels.length > 1 ? 's' : ''} ${pageLabels.join('–')}` : (ex.label ? `Page ${ex.label}` : '');
  const dark = theme === 'dark';
  const passage = crops.length
    ? crops.map((c) => `<img class="crop" alt="Cited passage, page ${escapeHtml(c.label)}" src="data:image/png;base64,${c.png}" width="${c.width}" height="${c.height}" draggable="false">`).join('')
    : `<blockquote class="text">${escapeHtml(String(query || '').replace(/\s+/g, ' ').trim()) || 'The cited passage could not be shown.'}</blockquote>`;
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}${pageText ? ` — ${escapeHtml(pageText)}` : ''} | CLA Online</title>
<style>
  :root { --bg:${dark ? '#171717' : '#ffffff'}; --card:${dark ? '#1f1f1f' : '#fffdf8'}; --ink:${dark ? '#f4f4f4' : '#1f1d1a'}; --muted:${dark ? '#a3a3a3' : '#6d675d'}; --line:${dark ? 'rgba(255,255,255,.1)' : '#e8e1d2'}; --accent:${dark ? '#27b36a' : '#0C8742'}; --mark:#e0b400; }
  * { box-sizing:border-box; }
  body { margin:0; background:var(--bg); color:var(--ink); font-family:"Times New Roman", Times, serif; }
  main { max-width:${embed ? 'none' : '820px'}; margin:0 auto; padding:${embed ? '16px 20px 24px' : '32px 24px'}; }
  .kicker { font:700 11px/1 Inter, system-ui, sans-serif; letter-spacing:.08em; text-transform:uppercase; color:var(--accent); background:${dark ? 'rgba(39,179,106,.12)' : 'rgba(12,135,66,.08)'}; display:inline-block; padding:4px 9px; border-radius:6px; }
  h1 { font-size:${embed ? '20px' : '26px'}; margin:10px 0 4px; line-height:1.25; }
  .author { font:600 15px/1.4 Inter, system-ui, sans-serif; }
  .details { color:var(--muted); font:500 13px/1.5 Inter, system-ui, sans-serif; margin-top:2px; }
  .where { margin:18px 0 10px; padding-top:14px; border-top:1px solid var(--line); font-family:Inter, system-ui, sans-serif; }
  .where .label { font:700 11px/1.4 Inter, system-ui, sans-serif; letter-spacing:.08em; text-transform:uppercase; color:var(--muted); }
  .where .chapter { font:italic 15px/1.45 "Times New Roman", Times, serif; color:var(--muted); margin:3px 0 8px; }
  .where .heading { font:700 15px/1.4 Inter, system-ui, sans-serif; margin:2px 0 0; }
  .passage { background:var(--card); border-left:3px solid var(--line); border-radius:0 10px 10px 0; padding:12px 14px; margin-top:12px; }
  .passage .page { font:700 11px/1 Inter, system-ui, sans-serif; letter-spacing:.08em; text-transform:uppercase; color:var(--muted); margin-bottom:10px; }
  .crop { display:block; width:100%; height:auto; border-radius:4px; background:#fff; user-select:none; -webkit-user-drag:none; pointer-events:none; ${dark ? 'filter:brightness(.92);' : ''} }
  .crop + .crop { margin-top:10px; border-top:1px dashed var(--line); padding-top:10px; }
  .text { margin:0; font-size:17px; line-height:1.7; }
  .note { color:var(--muted); font:500 12px/1.5 Inter, system-ui, sans-serif; margin-top:14px; }
  @media print { body { display:none; } }
</style></head>
<body oncontextmenu="return false">
<main>
  <span class="kicker">Book</span>
  <h1>${escapeHtml(title)}</h1>
  ${author ? `<div class="author">${escapeHtml(author)}</div>` : ''}
  ${details ? `<div class="details">${escapeHtml(details)}</div>` : ''}
  ${ex.chapter || ex.heading ? `<div class="where">
    ${ex.chapter ? `<div class="label">Chapter</div><div class="chapter">${escapeHtml(ex.chapter)}</div>` : ''}
    ${ex.heading ? `<div class="label">Heading</div><div class="heading">${escapeHtml(ex.heading)}</div>` : ''}
  </div>` : ''}
  <section class="passage">
    ${pageText ? `<div class="page">${escapeHtml(pageText)}</div>` : ''}
    ${passage}
  </section>
  <p class="note">${ex.precise ? 'Only the paragraphs the answer draws on are shown; the words it relies on are highlighted.' : 'Only the passage cited in the answer is shown.'}</p>
</main>
</body></html>`;
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

/**
 * @returns {Promise<boolean>} true when the request was handled here
 */
async function handleWorkspaceRoutes(req, res, pathname, { chatStore, runPythonAction, highlightModels = () => [] }) {
  const method = req.method;
  try {
    if (pathname === '/api/app-config' && method === 'GET') {
      sendJson(res, 200, {
        attachments_enabled: ATTACHMENTS_ENABLED,
        example_questions: EXAMPLE_QUESTIONS,
        greeting: 'What would you like to research today?',
        tagline: 'Corporate law research, made simple.',
        coverage: 'Corporate law, from the Companies Act to FEMA and SEBI regulations, with pinpoint citations.',
      });
      return true;
    }

    if (pathname === '/api/workspace' && method === 'GET') {
      const [sessions, projects] = await Promise.all([chatStore.listSessions(), chatStore.listProjects()]);
      sendJson(res, 200, { sessions, projects });
      return true;
    }

    if (pathname === '/api/chat/sessions' && method === 'GET') {
      sendJson(res, 200, { sessions: await chatStore.listSessions() });
      return true;
    }

    if (pathname === '/api/chat/sessions' && method === 'POST') {
      const body = await readBody(req);
      const session = await chatStore.createSession({ sessionId: body.session_id, title: body.title, projectId: body.project_id || null });
      sendJson(res, 200, { session });
      return true;
    }

    if (pathname === '/api/chat/sessions/search' && method === 'GET') {
      const url = new URL(req.url, 'http://localhost');
      sendJson(res, 200, { sessions: await chatStore.search(url.searchParams.get('q') || url.searchParams.get('query') || '') });
      return true;
    }

    let m = pathname.match(/^\/api\/chat\/sessions\/([^/]+)\/messages$/);
    if (m && method === 'GET') {
      const session = await chatStore.getSession(decodeURIComponent(m[1]));
      if (!session) { sendJson(res, 404, { error: 'Chat not found.' }); return true; }
      sendJson(res, 200, { session: chatStore.sessionView(session), session_id: session.session_id, messages: await chatStore.getMessages(session.session_id) });
      return true;
    }

    m = pathname.match(/^\/api\/chat\/sessions\/([^/]+)\/truncate$/);
    if (m && method === 'POST') {
      const body = await readBody(req);
      const result = await chatStore.truncateFrom(decodeURIComponent(m[1]), String(body.message_id || ''));
      if (!result) { sendJson(res, 404, { error: 'Message not found.' }); return true; }
      sendJson(res, 200, result);
      return true;
    }

    m = pathname.match(/^\/api\/chat\/sessions\/([^/]+)\/export$/);
    if (m && method === 'GET') {
      const session = await chatStore.getSession(decodeURIComponent(m[1]));
      if (!session) { sendJson(res, 404, { error: 'Chat not found.' }); return true; }
      const messages = await chatStore.getMessages(session.session_id);
      const text = chatToPlainText({ title: session.title, messages });
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': `attachment; filename="${exportFileName(session.title, 'txt')}"`,
        'Cache-Control': 'no-store',
      });
      // The byte-order mark makes older Windows editors read the text as UTF-8 (₹, §, –).
      res.end(`\ufeff${text.replace(/\n/g, '\r\n')}`);
      return true;
    }

    m = pathname.match(/^\/api\/chat\/sessions\/([^/]+)$/);
    if (m && (method === 'PATCH' || method === 'PUT')) {
      const body = await readBody(req);
      const session = await chatStore.updateSession(decodeURIComponent(m[1]), {
        title: body.title,
        projectId: Object.prototype.hasOwnProperty.call(body, 'project_id') ? (body.project_id || null) : undefined,
      });
      if (!session) { sendJson(res, 404, { error: 'Chat not found.' }); return true; }
      sendJson(res, 200, { session });
      return true;
    }
    if (m && method === 'DELETE') {
      const deleted = await chatStore.deleteSession(decodeURIComponent(m[1]));
      sendJson(res, deleted ? 200 : 404, deleted ? { deleted: true } : { error: 'Chat not found.' });
      return true;
    }

    m = pathname.match(/^\/api\/chat\/messages\/([^/]+)\/export$/);
    if (m && method === 'GET') {
      const message = await chatStore.getMessage(decodeURIComponent(m[1]));
      if (!message || message.role !== 'assistant') { sendJson(res, 404, { error: 'Answer not found.' }); return true; }
      const question = await chatStore.questionBefore(message);
      const sources = (message.metadata && message.metadata.sources) || [];
      const format = new URL(req.url, 'http://localhost').searchParams.get('format') || 'docx';
      if (format === 'pdf') {
        // A real PDF file; if it cannot be made, the print-ready page (Save as PDF) instead.
        try {
          const html = answerToPrintHtml({ question, answer: message.content, sources, autoPrint: false });
          const made = await runPythonAction({ action: 'html_to_pdf', html, title: `CLA Online — ${String(question || 'Research note').slice(0, 80)}` }, { timeoutMs: 30000 });
          if (made && made.pdf) {
            const buffer = Buffer.from(made.pdf, 'base64');
            res.writeHead(200, {
              'Content-Type': 'application/pdf',
              'Content-Disposition': `attachment; filename="${exportFileName(question, 'pdf')}"`,
              'Content-Length': buffer.length,
              'Cache-Control': 'no-store',
            });
            res.end(buffer);
            return true;
          }
        } catch (error) {
          console.warn('[Export] PDF not made, sending the print page:', error.message);
        }
      }
      if (format === 'pdf' || format === 'html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(answerToPrintHtml({ question, answer: message.content, sources, autoPrint: format === 'pdf' }));
        return true;
      }
      const buffer = await answerToDocx({ question, answer: message.content, sources });
      res.writeHead(200, {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'Content-Disposition': `attachment; filename="${exportFileName(question, 'docx')}"`,
        'Content-Length': buffer.length,
      });
      res.end(buffer);
      return true;
    }

    m = pathname.match(/^\/api\/chat\/messages\/([^/]+)\/feedback$/);
    if (m && method === 'POST') {
      const body = await readBody(req);
      const ok = await chatStore.setFeedback(decodeURIComponent(m[1]), { rating: body.rating, comment: body.comment });
      sendJson(res, ok ? 200 : 404, ok ? { saved: true } : { error: 'Answer not found.' });
      return true;
    }

    if (pathname === '/api/projects' && method === 'GET') {
      sendJson(res, 200, { projects: await chatStore.listProjects() });
      return true;
    }
    if (pathname === '/api/projects' && method === 'POST') {
      const body = await readBody(req);
      sendJson(res, 200, { project: await chatStore.createProject(body.name) });
      return true;
    }
    m = pathname.match(/^\/api\/projects\/([^/]+)$/);
    if (m && (method === 'PATCH' || method === 'PUT')) {
      const body = await readBody(req);
      const project = await chatStore.renameProject(decodeURIComponent(m[1]), body.name);
      sendJson(res, project ? 200 : 404, project ? { project } : { error: 'Project not found.' });
      return true;
    }
    if (m && method === 'DELETE') {
      const deleted = await chatStore.deleteProject(decodeURIComponent(m[1]));
      sendJson(res, deleted ? 200 : 404, deleted ? { deleted: true } : { error: 'Project not found.' });
      return true;
    }

    if ((pathname === '/api/book-view' || pathname === '/api/book-page.png' || pathname === '/api/book-page.json') && method === 'GET') {
      const params = new URL(req.url, 'http://localhost').searchParams;
      const fileName = params.get('file') || '';
      const book = bookEntry(fileName);
      const total = book ? book.pages : null;
      const query = (params.get('q') || '').slice(0, 1600);

      if (pathname === '/api/book-view') {
        const page = Math.max(1, parseInt(params.get('page') || '1', 10) || 1);
        if (!allowBookPage(req, `${fileName}|${page}|excerpt`)) {
          res.writeHead(429, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Too many book passages opened. Please try again later.');
          return true;
        }
        // The words of the passage the answer relies on: the page then shows the paragraph(s)
        // holding them, with only those words highlighted.
        const claim = (params.get('claim') || '').slice(0, 4000);
        let marks = [];
        let fallbackMarks = [];
        if (claim && query) {
          const spans = await extractSupportSpans({ claims: claim, paragraphs: [query], models: highlightModels() });
          marks = rangesToPhrases(query, spans.ranges[0]);
          // If the model's words are only a heading or the running head, the closest clauses.
          fallbackMarks = rangesToPhrases(query, lexicalSpans(query, claimsFrom(claim), { minShared: 2, minPrecision: 0.2, max: 2 }));
        }
        const key = `excerpt|${fileName}|${page}|${query}|${marks.join('|')}|${fallbackMarks.join('|')}`;
        let excerpt = imageCache.get(key);
        if (!excerpt) {
          try {
            excerpt = await runPythonAction({ action: 'book_excerpt', file_name: fileName, page, highlight: query, zoom: 2.0, marks, fallback_marks: fallbackMarks }, { timeoutMs: 30000 });
            if (excerpt && !excerpt.error) cacheImage(key, excerpt);
          } catch (error) {
            console.warn('[Book view] Passage not rendered:', error.message);
            excerpt = null;
          }
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'SAMEORIGIN' });
        res.end(bookViewHtml({ book, fileName, excerpt: excerpt && !excerpt.error ? excerpt : null, query, embed: params.get('embed') === '1', theme: params.get('theme') }));
        return true;
      }

      const cited = Math.max(1, parseInt(params.get('cited') || params.get('page') || '1', 10) || 1);
      const page = clampPage(params.get('page'), cited, total);
      if (!allowBookPage(req, `${fileName}|${page}`)) {
        sendJson(res, 429, { error: 'Too many book pages requested. Please try again later.' });
        return true;
      }
      const key = `${fileName}|${page}|${query}`;
      let rendered = imageCache.get(key);
      if (!rendered) {
        rendered = await runPythonAction({ action: 'book_page', file_name: fileName, page, highlight: query, zoom: 2.0 }, { timeoutMs: 30000 });
        if (!rendered || rendered.error || !rendered.png) {
          sendJson(res, 404, { error: (rendered && rendered.error) || 'Page not available.' });
          return true;
        }
        cacheImage(key, rendered);
      }
      if (pathname === '/api/book-page.json') {
        const { png, ...meta } = rendered;
        sendJson(res, 200, meta);
        return true;
      }
      const buffer = Buffer.from(rendered.png, 'base64');
      res.writeHead(200, {
        'Content-Type': 'image/png',
        'Content-Length': buffer.length,
        'Cache-Control': 'private, max-age=3600',
        'Content-Disposition': 'inline',
      });
      res.end(buffer);
      return true;
    }
  } catch (error) {
    console.error(`[Workspace] ${method} ${pathname} failed:`, error?.message || error);
    if (!res.headersSent) sendJson(res, error.statusCode || 500, { error: error.statusCode ? error.message : 'Something went wrong. Please try again.' });
    return true;
  }
  return false;
}

module.exports = { handleWorkspaceRoutes, EXAMPLE_QUESTIONS, bookViewHtml };
