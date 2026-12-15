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
 *   GET    /api/chat/messages/:id/export?format=docx|pdf   one answer with its citations
 *   POST   /api/chat/messages/:id/feedback         { rating: 'up'|'down'|null, comment? }
 *   GET    /api/projects    POST /api/projects { name }
 *   PATCH  /api/projects/:id { name }   DELETE /api/projects/:id
 *   GET    /api/book-view?file=&page=&q=           the cited book page(s), highlighted, no download
 *   GET    /api/book-page.png?file=&page=&cited=&q=  one rendered book page
 */

const fs = require('fs');
const path = require('path');
const { answerToDocx, answerToPrintHtml, exportFileName } = require('./answerExport');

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

function bookViewHtml({ book, fileName, cited, label, total, query, embed }) {
  const title = book ? book.title : String(fileName || '').replace(/\.pdf$/i, '').replace(/_PRINT.*$/i, '').replace(/_/g, ' ');
  const byline = book ? `${book.author} · ${book.edition} edition · ${book.publisher}` : '';
  const pages = [];
  for (let p = Math.max(1, cited - BOOK_PAGE_WINDOW); p <= Math.min(total || cited, cited + BOOK_PAGE_WINDOW); p += 1) pages.push(p);
  const labelOf = (p) => (book && book.page_labels && book.page_labels[String(p)]) || String(p);
  const src = (p) => `/api/book-page.png?${new URLSearchParams({ file: fileName, page: String(p), cited: String(cited), q: p === cited ? query : '' }).toString()}`;
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} — p. ${escapeHtml(label)} | CLA Online</title>
<style>
  :root { --bg:#f5f2ea; --surface:#fffdf8; --ink:#1f1d1a; --muted:#6d675d; --line:#e4dccb; --accent:#8a6a2f; }
  * { box-sizing:border-box; }
  body { margin:0; background:var(--bg); color:var(--ink); font-family:"Times New Roman", Times, serif; }
  header { position:sticky; top:0; z-index:3; background:var(--surface); border-bottom:1px solid var(--line); padding:${embed ? '12px 18px' : '16px 28px'}; }
  .kicker { font-size:12px; letter-spacing:.08em; text-transform:uppercase; color:var(--accent); font-weight:700; }
  h1 { font-size:${embed ? '19px' : '22px'}; margin:4px 0 2px; line-height:1.3; }
  .byline { color:var(--muted); font-size:14px; }
  .bar { display:flex; gap:8px; align-items:center; margin-top:10px; flex-wrap:wrap; font-size:14px; color:var(--muted); }
  .bar button { font:inherit; border:1px solid var(--line); background:#fff; border-radius:8px; padding:4px 10px; cursor:pointer; color:var(--ink); }
  .bar button:disabled { opacity:.45; cursor:default; }
  .bar .hint { margin-left:auto; }
  main { max-width:${embed ? 'none' : '900px'}; margin:0 auto; padding:${embed ? '14px' : '24px'}; }
  .page { background:#fff; border:1px solid var(--line); border-radius:6px; box-shadow:0 1px 3px rgba(0,0,0,.06); margin:0 0 18px; position:relative; scroll-margin-top:120px; }
  .page.cited { outline:2px solid rgba(201,162,39,.55); outline-offset:2px; }
  .page .tag { position:absolute; top:8px; right:10px; background:rgba(255,253,248,.92); border:1px solid var(--line); border-radius:999px; font-size:12px; padding:2px 9px; color:var(--muted); }
  .page.cited .tag { color:var(--accent); font-weight:700; }
  .page img { display:block; width:100%; height:auto; border-radius:6px; user-select:none; -webkit-user-drag:none; pointer-events:none; }
  .page .loading { padding:60px 0; text-align:center; color:var(--muted); }
  .note { color:var(--muted); font-size:13px; text-align:center; padding:4px 0 18px; }
  @media print { body { display:none; } }
</style></head>
<body oncontextmenu="return false">
<header>
  <div class="kicker">Book</div>
  <h1>${escapeHtml(title)}</h1>
  <div class="byline">${escapeHtml(byline)}</div>
  <div class="bar"><button type="button" id="prev">◀ Previous page</button><button type="button" id="next">Next page ▶</button><button type="button" id="cited">Cited page (p. ${escapeHtml(label)})</button><span class="hint">Cited passage highlighted</span></div>
</header>
<main>
${pages.map((p) => `<section class="page${p === cited ? ' cited' : ''}" id="p${p}" data-page="${p}"><span class="tag">${p === cited ? 'Cited · ' : ''}p. ${escapeHtml(labelOf(p))}</span><img alt="Page ${escapeHtml(labelOf(p))}" loading="${p === cited ? 'eager' : 'lazy'}" src="${escapeHtml(src(p))}" draggable="false"></section>`).join('\n')}
<div class="note">Only the pages around the cited passage are shown.</div>
</main>
<script>
(function(){
  var pages=[].slice.call(document.querySelectorAll('.page')); var cited=${cited};
  var idx=pages.findIndex(function(el){return Number(el.dataset.page)===cited;});
  function go(i,smooth){ if(i<0||i>=pages.length) return; idx=i; pages[i].scrollIntoView({behavior:smooth?'smooth':'auto',block:'start'}); update(); }
  function update(){ document.getElementById('prev').disabled=idx<=0; document.getElementById('next').disabled=idx>=pages.length-1; }
  document.getElementById('prev').onclick=function(){go(idx-1,true)};
  document.getElementById('next').onclick=function(){go(idx+1,true)};
  document.getElementById('cited').onclick=function(){go(pages.findIndex(function(el){return Number(el.dataset.page)===cited;}),true)};
  var img=document.querySelector('.page.cited img');
  function land(){ var el=document.querySelector('.page.cited'); if(!el) return; var hit=Number(img && img.dataset.hit); window.scrollTo(0, el.offsetTop-110 + (hit>0 && img ? Math.max(0, hit*img.clientHeight-80) : 0)); update(); }
  if(img){ fetch(img.src.replace('/api/book-page.png','/api/book-page.json'),{cache:'force-cache'}).then(function(r){return r.json()}).then(function(m){ if(m && m.first_hit) img.dataset.hit=m.first_hit; if(img.complete) land(); }).catch(function(){});
    if(img.complete) land(); else img.addEventListener('load', land); }
  update();
})();
</script>
</body></html>`;
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

/**
 * @returns {Promise<boolean>} true when the request was handled here
 */
async function handleWorkspaceRoutes(req, res, pathname, { chatStore, runPythonAction }) {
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
      const md = [`# ${session.title || 'CLA Online chat'}`, ''];
      for (const msg of messages) {
        md.push(msg.role === 'user' ? `**You:** ${msg.content}` : msg.content, '');
        const sources = (msg.metadata && msg.metadata.sources) || [];
        if (msg.role === 'assistant' && sources.length) {
          md.push('Sources:', ...sources.map((s) => `[${s.number}] ${s.title}`), '');
        }
      }
      res.writeHead(200, {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Content-Disposition': `attachment; filename="${exportFileName(session.title, 'md')}"`,
      });
      res.end(md.join('\n'));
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
      const query = (params.get('q') || '').slice(0, 900);

      if (pathname === '/api/book-view') {
        let cited = Math.max(1, parseInt(params.get('page') || '1', 10) || 1);
        // The stored page of a chunk can be the page before the passage (a chunk runs on):
        // find the page that holds the passage before showing it.
        if (query) {
          try {
            const found = await runPythonAction({ action: 'locate_book_passage', file_name: fileName, page: cited, text: query }, { timeoutMs: 20000 });
            if (Number.isFinite(found)) cited = found;
            else if (found && Number.isFinite(found.page)) cited = found.page;
          } catch (error) {
            console.warn('[Book view] Passage not located:', error.message);
          }
        }
        const label = (book && book.page_labels && book.page_labels[String(cited)]) || String(cited);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'SAMEORIGIN' });
        res.end(bookViewHtml({ book, fileName, cited, label, total, query, embed: params.get('embed') === '1' }));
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
