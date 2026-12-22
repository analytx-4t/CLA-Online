/* CLA Online chat.
 *
 * One shared workspace (no sign-in): every chat is saved on the server and visible to everyone
 * with the link. Answers stream in as they are written; numbered citations open the source
 * beside the answer with the cited passage highlighted.
 */
(function () {
  'use strict';

  // ---------------------------------------------------------------------------
  // Basics
  // ---------------------------------------------------------------------------

  function apiBase() {
    const configured = String(window.__CLA_API_BASE_URL__ || '').trim();
    if (configured) return configured.replace(/\/$/, '');
    if (window.location.protocol === 'file:') return 'http://localhost:3000';
    if (window.location.port && !['3000', '80', '443'].includes(window.location.port)) {
      return `${window.location.protocol}//${window.location.hostname}:3000`;
    }
    return '';
  }
  const API = apiBase();

  const $ = (id) => document.getElementById(id);
  const el = {
    app: $('app'), sidebar: $('sidebar'), sidebarToggle: $('sidebarToggle'), sidebarScrim: $('sidebarScrim'),
    newChat: $('newChatButton'), newChatTop: $('newChatTop'), brandHome: $('brandHome'), search: $('sessionSearchInput'),
    projectList: $('projectList'), newProject: $('newProjectBtn'), chatList: $('chatList'),
    navbarChat: $('navbarChat'), chatTitleBtn: $('chatTitleBtn'), chatTitleText: $('chatTitleText'), chatProject: $('chatProject'), themeToggle: $('themeToggle'),
    conversation: $('conversation'), thread: $('thread'), welcome: $('welcome'),
    composer: $('composer'), input: $('composerInput'), send: $('sendBtn'), examples: $('examples'),
    uploadBtn: $('uploadBtn'), fileUpload: $('fileUpload'), attachmentPreview: $('attachmentPreview'),
    panel: $('sourcePanel'), panelNum: $('sourcePanelNum'), panelType: $('sourcePanelType'), panelTitle: $('sourcePanelTitle'),
    panelClaim: $('sourcePanelClaim'), panelFrame: $('sourceFrame'), panelLoading: $('sourcePanelLoading'),
    panelOpenTab: $('sourceOpenTab'), panelClose: $('sourceClose'), panelPrev: $('sourcePrev'), panelNext: $('sourceNext'),
    menu: $('menu'), dialog: $('dialog'), dialogTitle: $('dialogTitle'), dialogText: $('dialogText'), dialogInput: $('dialogInput'),
    dialogError: $('dialogError'), dialogOk: $('dialogOk'), dialogCancel: $('dialogCancel'), toast: $('toast'),
    main: $('main'), composerWrap: $('composerWrap'), qnav: $('qnav'), qnavBars: $('qnavBars'), qnavPop: $('qnavPop'),
  };

  const ICONS = {
    more: '<svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="19" cy="12" r="1.3"/></svg>',
    copy: '<svg viewBox="0 0 24 24"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a1 1 0 0 1 1-1h10"/></svg>',
    check: '<svg viewBox="0 0 24 24"><path d="m5 12 5 5 9-10"/></svg>',
    edit: '<svg viewBox="0 0 24 24"><path d="M4 20h4L19 9l-4-4L4 16v4Z"/><path d="m13.5 6.5 4 4"/></svg>',
    retry: '<svg viewBox="0 0 24 24"><path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/></svg>',
    up: '<svg viewBox="0 0 24 24"><path d="M7 11v9H4v-9h3Zm0 0 4-7a2 2 0 0 1 3 2l-1 4h5.5a2 2 0 0 1 2 2.4l-1.3 6A2 2 0 0 1 17.2 20H7"/></svg>',
    down: '<svg viewBox="0 0 24 24"><path d="M17 13V4h3v9h-3Zm0 0-4 7a2 2 0 0 1-3-2l1-4H5.5a2 2 0 0 1-2-2.4l1.3-6A2 2 0 0 1 6.8 4H17"/></svg>',
    download: '<svg viewBox="0 0 24 24"><path d="M12 4v11M7 10l5 5 5-5M5 20h14"/></svg>',
    word: '<svg viewBox="0 0 24 24"><path d="M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8l-5-5Z"/><path d="M14 3v5h5M8 12l1.5 6 2.5-5 2.5 5 1.5-6"/></svg>',
    pdf: '<svg viewBox="0 0 24 24"><path d="M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8l-5-5Z"/><path d="M14 3v5h5M8.5 17v-5h1.5a1.5 1.5 0 0 1 0 3H8.5"/></svg>',
    chevron: '<svg viewBox="0 0 24 24"><path d="m9 6 6 6-6 6"/></svg>',
    arrow: '<svg viewBox="0 0 24 24"><path d="M5 12h14M13 6l6 6-6 6"/></svg>',
    trash: '<svg viewBox="0 0 24 24"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/></svg>',
    pencil: '<svg viewBox="0 0 24 24"><path d="M4 20h4L19 9l-4-4L4 16v4Z"/></svg>',
    folder: '<svg viewBox="0 0 24 24"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z"/></svg>',
    folderOut: '<svg viewBox="0 0 24 24"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z"/><path d="M9 13h6"/></svg>',
    plus: '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>',
    link: '<svg viewBox="0 0 24 24"><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/></svg>',
    md: '<svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 15V9l2.5 3L12 9v6M17 9v6M15 13l2 2 2-2"/></svg>',
    feedback: '<svg viewBox="0 0 24 24"><path d="M4 5h16v11H9l-5 4V5Z"/><path d="M8 9h8M8 12h5"/></svg>',
  };

  const state = {
    config: null,
    sessions: [],
    projects: [],
    current: null,           // { session_id, title, project_id }
    messages: [],            // rendered messages of the open chat
    runs: new Map(),         // questions being answered, by chat: { session, messages, pending, ... }
    remoteRuns: new Set(),   // chats whose answer is being prepared, as the server reports them
    ready: new Set(),        // chats whose answer arrived while the reader was elsewhere
    drafts: new Map(),       // text typed but not sent, by chat
    searchQuery: '',
    searchResults: null,
    expandedProjects: new Set(JSON.parse(localStorage.getItem('cla-open-projects') || '[]')),
    pendingProjectId: null,  // project of a chat started from a project's "New chat"
    attachments: [],
    panel: null,             // { msgIndex, number }
    renameId: null,
  };

  function uuid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = Math.random() * 16 | 0;
      return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
    });
  }

  function escapeHtml(text) {
    return String(text == null ? '' : text)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  async function api(path, options = {}) {
    const init = { method: options.method || 'GET', headers: {} };
    if (options.body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(options.body);
    }
    const res = await fetch(`${API}${path}`, init);
    let data = null;
    try { data = await res.json(); } catch (_) { data = null; }
    if (!res.ok) {
      const error = new Error((data && data.error) || `Request failed (${res.status})`);
      error.status = res.status;
      throw error;
    }
    return data;
  }

  let toastTimer = null;
  function toast(message, action) {
    el.toast.textContent = message;
    if (action) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'toast-action';
      button.textContent = action.text;
      button.addEventListener('click', () => { el.toast.hidden = true; action.run(); });
      el.toast.appendChild(button);
    }
    el.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.toast.hidden = true; }, action ? 8000 : 2400);
  }

  function formatTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const today = new Date();
    const sameDay = d.toDateString() === today.toDateString();
    const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    if (sameDay) return time;
    return `${d.toLocaleDateString([], { day: 'numeric', month: 'short', year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric' })}, ${time}`;
  }

  // ---------------------------------------------------------------------------
  // Markdown (escaped first; only the markup below is produced)
  // ---------------------------------------------------------------------------

  const DISCLAIMER_RE = /not legal advice|does not constitute legal advice/i;
  const DISCLAIMER_TEXT = 'The information provided by CLAonline is for legal research purposes only and does not constitute legal advice. Users should verify all content against the relevant primary sources before relying on it.';
  const DISCLAIMER_LINE_RE = /^[ \t>*_]*[^\n]{0,80}\b(?:not legal advice|does not constitute legal advice)\b[^\n]*$/gim;

  // Answers saved earlier carry the old disclaimer wording: the current one replaces it.
  function withCurrentDisclaimer(text) {
    const original = String(text || '');
    if (!DISCLAIMER_RE.test(original)) return original;
    const body = original.replace(DISCLAIMER_LINE_RE, '').replace(/\n{3,}/g, '\n\n').trim();
    return body ? `${body}\n\n${DISCLAIMER_TEXT}` : original;
  }

  // Answers saved before Dec 2026 numbered their sources by relevance ([3] could come first):
  // number them in the order the text first cites them, as new answers are.
  function renumberByAppearance(content, sources) {
    const list = Array.isArray(sources) ? sources.filter(Boolean) : [];
    const text = String(content || '');
    if (!list.length || list.some((s) => s.number == null)) return { content: text, sources: list };
    const known = new Set(list.map((s) => Number(s.number)));
    const order = [];
    for (const m of text.matchAll(/\[(\d{1,2})\](?!\()/g)) {
      const n = Number(m[1]);
      if (known.has(n) && !order.includes(n)) order.push(n);
    }
    list.forEach((s) => { if (!order.includes(Number(s.number))) order.push(Number(s.number)); });
    if (order.every((n, i) => n === i + 1)) return { content: text, sources: list };
    const map = new Map(order.map((n, i) => [n, i + 1]));
    const renumbered = text
      .replace(/\[(\d{1,2})\](?!\()/g, (all, d) => (map.has(Number(d)) ? `[${map.get(Number(d))}]` : all))
      .replace(/\[\d{1,2}\](?:[ \t]*\[\d{1,2}\])+/g, (run) => [...new Set(run.match(/\d{1,2}/g).map(Number))].sort((a, b) => a - b).map((n) => `[${n}]`).join(''));
    return { content: renumbered, sources: list.map((s) => ({ ...s, number: map.get(Number(s.number)) })).sort((a, b) => a.number - b.number) };
  }

  // A suggested question is sent as the reader's own message, so it must be in the reader's
  // voice: "Would you like the titles ...?" becomes "Can you give me the titles ...?"; one that
  // asks the reader for a fact ("Is your company listed?") is left out. (Same rules as the server.)
  function toUserVoice(question) {
    const q = String(question || '').replace(/\s+/g, ' ').replace(/^["'“‘]+|["'”’]+$/g, '').trim();
    if (!q) return null;
    const mine = (t) => t.replace(/\byour\b/gi, 'my').replace(/\byours\b/gi, 'mine').replace(/\byourself\b/gi, 'myself');
    const ask = (t) => `${t.replace(/[?.!]+$/, '').trim()}?`;
    let m;
    if ((m = q.match(/^(?:would|do|did) you (?:like|want|wish) me to (.+)$/i)) || (m = q.match(/^(?:shall|should|can|may) I (.+)$/i))) return ask(`Can you ${mine(m[1])}`);
    if ((m = q.match(/^(?:would|do) you (?:like|want|wish) to (?:know|understand|learn|find out) (.+)$/i))) return ask(`Can you tell me ${mine(m[1])}`);
    if ((m = q.match(/^(?:would|do) you (?:like|want|wish) to (?:see|view|get|have|receive|look at|review) (.+)$/i))) return ask(`Can you show me ${mine(m[1])}`);
    if ((m = q.match(/^(?:would|do) you (?:like|want|wish) to (\w+) (.+)$/i))) return ask(`Can you help me ${m[1].toLowerCase()} ${mine(m[2])}`);
    if ((m = q.match(/^(?:would|do) you (?:like|want|need) (.+)$/i))) return ask(`Can you give me ${mine(m[1])}`);
    if (/^(?:is|are|was|were|does|do|did|has|have|had|will)\s+your\b/i.test(q) || /^(?:are|were|have|had|did|do)\s+you\b/i.test(q)) return null;
    if (/^(?:what|which|how|when|where|who)\b[^?]*\byour\b/i.test(q) && !/\b(?:can|could|would) you\b/i.test(q)) return null;
    return q;
  }

  function inline(text) {
    let s = escapeHtml(text);
    const tokens = [];
    const keep = (html) => `\u0000${tokens.push(html) - 1}\u0000`;
    // Clickable suggested question: [question](#ask)
    s = s.replace(/\[([^\]\n]{3,300})\]\(#ask\)/g, (_, q) => keep(`<button type="button" class="ask-link" data-ask="${q}">${q}</button>`));
    s = s.replace(/\[([^\]\n]{1,200})\]\((https?:\/\/[^)\s]+)\)/g, (_, label, url) => keep(`<a href="${url}" target="_blank" rel="noopener">${label}</a>`));
    s = s.replace(/`([^`\n]+)`/g, (_, code) => keep(`<code>${code}</code>`));
    s = s.replace(/==([^=\n]+)==/g, '<mark>$1</mark>');
    s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
    s = s.replace(/(^|[\s(])\*([^*\s][^*\n]*?)\*(?=[\s).,;:!?]|$)/g, '$1<em>$2</em>');
    // Citation markers [1] [2]: one or two digits, never a law-report year such as [2013].
    s = s.replace(/\[(\d{1,2})\]/g, (_, n) => `<button type="button" class="cite" data-n="${n}" aria-label="Source ${n}">${n}</button>`);
    s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => tokens[Number(i)]);
    return s;
  }

  function renderMarkdown(markdown) {
    // Answers saved before Dec 2026 can still carry research weight tags ("[Statute]", "[Rules]").
    const cleaned = String(markdown || '').replace(/[ \t]*\[(?:primary|binding|persuasive|secondary|notification|circular|commentary|book|article|case\s*law|legislation|statute|regulations?|rules?|expert\s+query|master\s+direction|press\s+release|authoritative|guidance)\b[^\]\d\n]{0,40}\](?!\()/gi, '');
    const lines = cleaned.replace(/\r\n?/g, '\n').split('\n');
    const out = [];
    let para = [];
    let list = null; // { type: 'ul'|'ol', items: [] }
    let quote = [];

    const flushPara = () => {
      if (!para.length) return;
      const text = para.join(' ');
      out.push(`<p${DISCLAIMER_RE.test(text) ? ' class="note"' : ''}>${inline(text)}</p>`);
      para = [];
    };
    const flushList = () => {
      if (!list) return;
      out.push(`<${list.type}${list.start > 1 ? ` start="${list.start}"` : ''}>${list.items.map((item) => `<li>${inline(item)}</li>`).join('')}</${list.type}>`);
      list = null;
    };
    const flushQuote = () => {
      if (!quote.length) return;
      out.push(`<blockquote>${inline(quote.join(' '))}</blockquote>`);
      quote = [];
    };
    const flushAll = () => { flushPara(); flushList(); flushQuote(); };

    for (let i = 0; i < lines.length; i += 1) {
      const raw = lines[i];
      const line = raw.trim();
      // A blank line between two points does not end the list, so its numbering runs on.
      if (!line) { flushPara(); flushQuote(); continue; }
      let m;
      if ((m = line.match(/^(#{1,6})\s+(.*?)\s*#*$/))) {
        flushAll();
        const level = m[1].length <= 2 ? 2 : 3;
        out.push(`<h${level}>${inline(m[2])}</h${level}>`);
        continue;
      }
      if (/^(-{3,}|\*{3,}|_{3,})$/.test(line)) { flushAll(); out.push('<hr>'); continue; }
      if (/^\|.*\|$/.test(line) && i + 1 < lines.length && /^\|?\s*:?-{2,}/.test(lines[i + 1].trim())) {
        flushAll();
        const cells = (row) => row.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
        const head = cells(line);
        i += 1;
        const rows = [];
        while (i + 1 < lines.length && /^\|.*\|$/.test(lines[i + 1].trim())) { i += 1; rows.push(cells(lines[i])); }
        out.push(`<table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`);
        continue;
      }
      if ((m = line.match(/^[-*•]\s+(.*)$/))) {
        flushPara(); flushQuote();
        if (!list || list.type !== 'ul') { flushList(); list = { type: 'ul', items: [] }; }
        list.items.push(m[1]);
        continue;
      }
      if ((m = line.match(/^(\d{1,3})[.)]\s+(.*)$/))) {
        flushPara(); flushQuote();
        if (!list || list.type !== 'ol') { flushList(); list = { type: 'ol', items: [], start: Number(m[1]) }; }
        list.items.push(m[2]);
        continue;
      }
      if ((m = line.match(/^>\s?(.*)$/))) { flushPara(); flushList(); quote.push(m[1]); continue; }
      if (list && /^\s{2,}\S/.test(raw)) { list.items[list.items.length - 1] += ` ${line}`; continue; }
      flushList(); flushQuote();
      para.push(line);
    }
    flushAll();
    return out.join('\n');
  }

  // While an answer is being written: hide the raw passage markers and the parts the final
  // answer drops (Position line, Route map, Sources list).
  function cleanDraft(text) {
    // Source numbers appear with the finished answer, where they match the Sources list; a
    // bracketed reference ("[Regulation 3(5), Source 18]") is never shown, nor one still being written.
    const lines = String(text || '')
      .replace(/[ \t]*\[\s*(?:Sources?\s*)?\d{1,2}(?:\s*(?:,|;|-|–|and)\s*(?:Sources?\s*)?\d{1,2})*\s*\](?!\()/gi, '')
      .replace(/[ \t]*\[[^\[\]\n]{0,240}?\bSources?\s*\d{1,2}[^\[\]\n]{0,40}\](?!\()/gi, '')
      .replace(/[ \t]*\[(?=[^\[\]\n]*\d)[^\[\]\n]{0,240}\b(?:sections?|s\.|ss\.|regulations?|reg\.|rules?|r\.|paras?|clauses?|act|sources?)\b[^\[\]\n]{0,240}\](?=\s*(?:[.;,]|$))/gim, '')
      .replace(/[ \t]*\[[^\]\n]*$/, '')
      .split('\n');
    const kept = [];
    let skipping = false;
    for (const line of lines) {
      const bare = line.trim().replace(/^#+\s*/, '').replace(/^\*\*|\*\*:?$/g, '').replace(/:$/, '').trim();
      if (/^(route\s*map|sources?(\s+used)?|authorities)$/i.test(bare)) { skipping = true; continue; }
      if (skipping && /^#{1,3}\s/.test(line.trim())) skipping = false;
      if (skipping) continue;
      if (/^\s*(?:[-*]\s*)?(?:\*\*)?\s*(?:legal\s+)?position\s*(?:\*\*)?\s*[:\-–—]/i.test(line)) continue;
      kept.push(line.replace(/^\s*\*\*short answer:?\*\*:?\s*/i, '## Summary\n'));
    }
    return kept.join('\n');
  }

  // ---------------------------------------------------------------------------
  // Theme, sidebar
  // ---------------------------------------------------------------------------

  function setTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    try { localStorage.setItem('cla-theme', theme); } catch (_) { /* private mode */ }
    if (state.panel) reloadPanelTheme();
  }
  el.themeToggle.addEventListener('click', () => {
    setTheme(document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark');
  });

  const isMobile = () => window.matchMedia('(max-width: 820px)').matches;
  function toggleSidebar(force) {
    if (isMobile()) {
      const open = force !== undefined ? force : !document.documentElement.classList.contains('sidebar-open');
      document.documentElement.classList.toggle('sidebar-open', open);
      el.sidebarScrim.hidden = !open;
      return;
    }
    const collapsed = force !== undefined ? !force : !document.documentElement.classList.contains('sidebar-collapsed');
    document.documentElement.classList.toggle('sidebar-collapsed', collapsed);
    try { localStorage.setItem('cla-sidebar', collapsed ? 'collapsed' : 'open'); } catch (_) { /* ignore */ }
  }
  el.sidebarToggle.addEventListener('click', () => toggleSidebar());
  el.sidebarScrim.addEventListener('click', () => toggleSidebar(false));

  // ---------------------------------------------------------------------------
  // Workspace: chats and projects
  // ---------------------------------------------------------------------------

  async function loadWorkspace() {
    try {
      const data = await api('/api/workspace');
      state.sessions = data.sessions || [];
      state.projects = data.projects || [];
      state.remoteRuns = new Set((data.running || []).map((r) => r.session_id));
      // A chat whose first question was sent a moment ago may not be in the server's list yet.
      state.runs.forEach((run) => listSession(run.session));
      renderSidebar();
      watchRemoteRuns();
      if (state.current) {
        const fresh = state.sessions.find((s) => s.session_id === state.current.session_id);
        if (fresh) {
          state.current = { ...state.current, ...fresh };
          renderChatTitle();
        }
      }
    } catch (error) {
      console.warn('Could not load chats', error);
    }
  }

  /** Puts a chat that has just been started at the top of the list. */
  function listSession(session) {
    if (state.sessions.some((s) => s.session_id === session.session_id)) return;
    state.sessions.unshift({ session_id: session.session_id, title: session.title, project_id: session.project_id || null, last_message_at: new Date().toISOString() });
  }

  // An answer being prepared for a chat this page is not following (asked in another tab, or
  // before a reload): look again soon, so its mark in the list goes when it is ready.
  let remoteTimer = null;
  function watchRemoteRuns() {
    clearTimeout(remoteTimer);
    if ([...state.remoteRuns].some((id) => !state.runs.has(id))) remoteTimer = setTimeout(loadWorkspace, 8000);
  }

  function dateGroup(iso) {
    const d = new Date(iso || 0);
    const start = new Date(); start.setHours(0, 0, 0, 0);
    const day = 86400000;
    if (d >= start) return 'Today';
    if (d >= new Date(start - day)) return 'Yesterday';
    if (d >= new Date(start - 7 * day)) return 'Previous 7 days';
    if (d >= new Date(start - 30 * day)) return 'Previous 30 days';
    return d.toLocaleDateString([], { month: 'long', year: 'numeric' });
  }

  function chatRow(session) {
    const active = state.current && state.current.session_id === session.session_id;
    if (state.renameId === session.session_id) {
      return `<div class="row active" data-id="${escapeHtml(session.session_id)}"><input class="row-rename" data-rename="${escapeHtml(session.session_id)}" value="${escapeHtml(session.title)}" maxlength="80" aria-label="Chat name"></div>`;
    }
    const id = session.session_id;
    const mark = state.runs.has(id) || state.remoteRuns.has(id)
      ? '<span class="row-run" role="img" aria-label="Preparing the answer" title="Preparing the answer"></span>'
      : state.ready.has(id) ? '<span class="row-ready" role="img" aria-label="New answer" title="New answer"></span>' : '';
    return `<div class="row${active ? ' active' : ''}${mark ? ' marked' : ''}" role="listitem" data-id="${escapeHtml(session.session_id)}">
      <button type="button" class="row-link" data-open="${escapeHtml(session.session_id)}" title="${escapeHtml(session.title)}${session.last_message_at ? ` · ${escapeHtml(formatTime(session.last_message_at))}` : ''}"><span class="row-text">${escapeHtml(session.title || 'New chat')}</span>${mark}</button>
      <button type="button" class="row-more" data-chat-menu="${escapeHtml(session.session_id)}" aria-label="Options for ${escapeHtml(session.title)}">${ICONS.more}</button>
    </div>`;
  }

  function renderSidebar() {
    // Projects
    el.projectList.innerHTML = state.projects.map((project) => {
      const open = state.expandedProjects.has(project.project_id);
      const chats = state.sessions.filter((s) => s.project_id === project.project_id);
      return `<div class="project" data-project="${escapeHtml(project.project_id)}">
        <div class="row">
          <button type="button" class="row-link" data-toggle-project="${escapeHtml(project.project_id)}" aria-expanded="${open}">
            ${ICONS.folder}<span class="row-text">${escapeHtml(project.name)}</span>
          </button>
          <button type="button" class="row-more" data-project-menu="${escapeHtml(project.project_id)}" aria-label="Options for project ${escapeHtml(project.name)}">${ICONS.more}</button>
        </div>
        ${open ? `<div class="project-chats">
          <div class="row"><button type="button" class="row-link" data-project-new="${escapeHtml(project.project_id)}">${ICONS.plus}<span class="row-text">New chat in this project</span></button></div>
          ${chats.map(chatRow).join('') || '<div class="project-empty">No chats yet</div>'}
          <div class="project-note">Chats in this project share their context.</div>
        </div>` : ''}
      </div>`;
    }).join('') || '<div class="project-empty">Group related chats in a project.</div>';

    // Chats (search results, or everything not in a project grouped by date)
    let html = '';
    if (state.searchResults) {
      html += '<div class="group-label">Search results</div>';
      html += state.searchResults.map(chatRow).join('') || '<div class="empty-list">No chats match your search.</div>';
    } else {
      const loose = state.sessions.filter((s) => !s.project_id || !state.projects.some((p) => p.project_id === s.project_id));
      let lastGroup = null;
      for (const session of loose) {
        const group = dateGroup(session.last_message_at || session.updated_at);
        if (group !== lastGroup) { html += `<div class="group-label">${escapeHtml(group)}</div>`; lastGroup = group; }
        html += chatRow(session);
      }
      if (!loose.length) html = '<div class="empty-list">Your chats will appear here.</div>';
    }
    el.chatList.innerHTML = html;
    const renameInput = document.querySelector('[data-rename]');
    if (renameInput) { renameInput.focus(); renameInput.select(); }
  }

  let searchTimer = null;
  el.search.addEventListener('input', () => {
    clearTimeout(searchTimer);
    const q = el.search.value.trim();
    state.searchQuery = q;
    if (!q) { state.searchResults = null; renderSidebar(); return; }
    searchTimer = setTimeout(async () => {
      try {
        const data = await api(`/api/chat/sessions/search?q=${encodeURIComponent(q)}`);
        if (state.searchQuery === q) { state.searchResults = data.sessions || []; renderSidebar(); }
      } catch (_) { /* keep the list */ }
    }, 220);
  });

  el.sidebar.addEventListener('click', (event) => {
    const t = event.target.closest('button');
    if (!t) return;
    if (t.dataset.open) { openChat(t.dataset.open); if (isMobile()) toggleSidebar(false); return; }
    if (t.dataset.chatMenu) { event.stopPropagation(); chatMenu(t.dataset.chatMenu, t); return; }
    if (t.dataset.projectMenu) { event.stopPropagation(); projectMenu(t.dataset.projectMenu, t); return; }
    if (t.dataset.toggleProject) {
      const id = t.dataset.toggleProject;
      if (state.expandedProjects.has(id)) state.expandedProjects.delete(id); else state.expandedProjects.add(id);
      localStorage.setItem('cla-open-projects', JSON.stringify([...state.expandedProjects]));
      renderSidebar();
      return;
    }
    if (t.dataset.projectNew) { newChat(t.dataset.projectNew); if (isMobile()) toggleSidebar(false); }
  });

  el.chatList.addEventListener('keydown', onRenameKey);
  el.projectList.addEventListener('keydown', onRenameKey);
  document.addEventListener('focusout', (event) => {
    if (event.target && event.target.dataset && event.target.dataset.rename) commitRename(event.target);
  });
  function onRenameKey(event) {
    if (!event.target.dataset.rename) return;
    if (event.key === 'Enter') { event.preventDefault(); commitRename(event.target); }
    if (event.key === 'Escape') { state.renameId = null; renderSidebar(); }
  }
  async function commitRename(input) {
    const id = input.dataset.rename;
    if (state.renameId !== id) return;
    state.renameId = null;
    const title = input.value.trim();
    const session = state.sessions.find((s) => s.session_id === id);
    if (!title || !session || title === session.title) { renderSidebar(); return; }
    session.title = title;
    renderSidebar();
    if (state.current && state.current.session_id === id) { state.current.title = title; renderChatTitle(); }
    try { await api(`/api/chat/sessions/${encodeURIComponent(id)}`, { method: 'PATCH', body: { title } }); }
    catch (error) { toast('Could not rename the chat.'); loadWorkspace(); }
  }

  el.newProject.addEventListener('click', async () => {
    const name = await promptDialog({ title: 'New project', text: 'Projects keep related chats together. A new chat in a project can use what the other chats in it have covered.', placeholder: 'Project name', ok: 'Create project' });
    if (!name) return;
    try {
      const { project } = await api('/api/projects', { method: 'POST', body: { name } });
      state.expandedProjects.add(project.project_id);
      localStorage.setItem('cla-open-projects', JSON.stringify([...state.expandedProjects]));
      await loadWorkspace();
      toast(`Project “${project.name}” created`);
    } catch (error) { toast(error.message); }
  });

  // ---- Menus ------------------------------------------------------------

  function openMenu(anchor, items, row) {
    closeMenu();
    el.menu.innerHTML = items.map((item, i) => {
      if (item === '-') return '<div class="menu-sep"></div>';
      if (item.label && !item.action) return `<div class="menu-label">${escapeHtml(item.label)}</div>`;
      return `<button type="button" class="menu-item${item.danger ? ' danger' : ''}" role="menuitem" data-i="${i}">${item.icon || ''}<span>${escapeHtml(item.text)}</span>${item.checked ? `<span class="check">${ICONS.check}</span>` : ''}</button>`;
    }).join('');
    el.menu.hidden = false;
    const rect = anchor.getBoundingClientRect();
    const mw = el.menu.offsetWidth;
    const mh = el.menu.offsetHeight;
    let left = Math.min(rect.left, window.innerWidth - mw - 8);
    let top = rect.bottom + 4;
    if (top + mh > window.innerHeight - 8) top = Math.max(8, rect.top - mh - 4);
    el.menu.style.left = `${Math.max(8, left)}px`;
    el.menu.style.top = `${top}px`;
    if (row) row.classList.add('menu-open');
    el.menu._row = row;
    el.menu._items = items;
    const first = el.menu.querySelector('.menu-item');
    if (first) first.focus();
  }
  function closeMenu() {
    if (el.menu.hidden) return;
    el.menu.hidden = true;
    if (el.menu._row) el.menu._row.classList.remove('menu-open');
    el.menu._row = null;
  }
  el.menu.addEventListener('click', (event) => {
    const btn = event.target.closest('.menu-item');
    if (!btn) return;
    const item = el.menu._items[Number(btn.dataset.i)];
    closeMenu();
    if (item && item.action) item.action();
  });
  document.addEventListener('click', (event) => {
    if (!el.menu.hidden && !el.menu.contains(event.target)) closeMenu();
  });
  window.addEventListener('resize', closeMenu);
  el.conversation.addEventListener('scroll', closeMenu, { passive: true });

  function moveItems(session) {
    const items = [{ label: 'Move to project' }];
    for (const project of state.projects) {
      items.push({ text: project.name, icon: ICONS.folder, checked: session.project_id === project.project_id, action: () => moveChat(session.session_id, project.project_id) });
    }
    if (session.project_id) items.push({ text: 'Remove from project', icon: ICONS.folderOut, action: () => moveChat(session.session_id, null) });
    items.push({ text: 'New project…', icon: ICONS.plus, action: async () => {
      const name = await promptDialog({ title: 'New project', text: 'The chat will be moved into it.', placeholder: 'Project name', ok: 'Create and move' });
      if (!name) return;
      try {
        const { project } = await api('/api/projects', { method: 'POST', body: { name } });
        state.expandedProjects.add(project.project_id);
        await moveChat(session.session_id, project.project_id);
      } catch (error) { toast(error.message); }
    } });
    return items;
  }

  function chatMenu(id, anchor) {
    const session = state.sessions.find((s) => s.session_id === id) || (state.current && state.current.session_id === id ? state.current : null);
    if (!session) return;
    openMenu(anchor, [
      { text: 'Rename', icon: ICONS.pencil, action: () => startRename(id) },
      { text: 'Copy link', icon: ICONS.link, action: () => copyText(`${location.origin}${location.pathname}#c=${encodeURIComponent(id)}`, 'Link copied') },
      { text: 'Download whole chat (text file)', icon: ICONS.md, action: () => downloadFile(`${API}/api/chat/sessions/${encodeURIComponent(id)}/export`) },
      '-',
      ...moveItems(session),
      '-',
      { text: 'Delete', icon: ICONS.trash, danger: true, action: () => deleteChat(id) },
    ], anchor.closest('.row'));
  }

  function projectMenu(id, anchor) {
    const project = state.projects.find((p) => p.project_id === id);
    if (!project) return;
    openMenu(anchor, [
      { text: 'New chat in project', icon: ICONS.plus, action: () => newChat(id) },
      { text: 'Rename project', icon: ICONS.pencil, action: async () => {
        const name = await promptDialog({ title: 'Rename project', value: project.name, ok: 'Rename' });
        if (!name || name === project.name) return;
        try { await api(`/api/projects/${encodeURIComponent(id)}`, { method: 'PATCH', body: { name } }); loadWorkspace(); }
        catch (error) { toast(error.message); }
      } },
      '-',
      { text: 'Delete project', icon: ICONS.trash, danger: true, action: async () => {
        const ok = await confirmDialog({ title: 'Delete project?', text: `“${project.name}” will be deleted. Its chats are kept and move back to the main list.`, ok: 'Delete project', danger: true });
        if (!ok) return;
        try { await api(`/api/projects/${encodeURIComponent(id)}`, { method: 'DELETE' }); loadWorkspace(); }
        catch (error) { toast(error.message); }
      } },
    ], anchor.closest('.row'));
  }

  function startRename(id) {
    if (!state.sessions.some((s) => s.session_id === id)) {
      // A chat not in the list yet (no answer saved): rename from the dialog.
      return renameViaDialog(id);
    }
    if (document.documentElement.classList.contains('sidebar-collapsed') && !isMobile()) return renameViaDialog(id);
    state.renameId = id;
    renderSidebar();
    return null;
  }

  async function renameViaDialog(id) {
    const current = state.sessions.find((s) => s.session_id === id) || state.current;
    const title = await promptDialog({ title: 'Rename chat', value: current ? current.title : '', ok: 'Rename' });
    if (!title) return;
    try {
      await api(`/api/chat/sessions/${encodeURIComponent(id)}`, { method: 'PATCH', body: { title } });
      if (state.current && state.current.session_id === id) { state.current.title = title; renderChatTitle(); }
      loadWorkspace();
    } catch (error) { toast('Could not rename the chat.'); }
  }

  async function moveChat(id, projectId) {
    try {
      await api(`/api/chat/sessions/${encodeURIComponent(id)}`, { method: 'PATCH', body: { project_id: projectId } });
      if (projectId) { state.expandedProjects.add(projectId); localStorage.setItem('cla-open-projects', JSON.stringify([...state.expandedProjects])); }
      if (state.current && state.current.session_id === id) state.current.project_id = projectId;
      await loadWorkspace();
      const project = state.projects.find((p) => p.project_id === projectId);
      toast(project ? `Moved to “${project.name}”` : 'Removed from the project');
    } catch (error) { toast(error.message); }
  }

  async function deleteChat(id) {
    const session = state.sessions.find((s) => s.session_id === id);
    const ok = await confirmDialog({ title: 'Delete chat?', text: `“${session ? session.title : 'This chat'}” will be deleted for everyone using CLA Online.`, ok: 'Delete', danger: true });
    if (!ok) return;
    try {
      await api(`/api/chat/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
      const run = state.runs.get(id);
      if (run) { run.dropped = true; state.runs.delete(id); }
      state.ready.delete(id);
      state.drafts.delete(id);
      if (state.current && state.current.session_id === id) newChat();
      await loadWorkspace();
      toast('Chat deleted');
    } catch (error) { toast('Could not delete the chat.'); }
  }

  // ---- Dialogs ------------------------------------------------------------

  function dialog({ title, text = '', input = false, value = '', placeholder = '', ok = 'OK', danger = false }) {
    return new Promise((resolve) => {
      el.dialogTitle.textContent = title;
      el.dialogText.textContent = text;
      el.dialogText.hidden = !text;
      el.dialogInput.hidden = !input;
      el.dialogInput.value = value;
      el.dialogInput.placeholder = placeholder;
      el.dialogError.textContent = '';
      el.dialogOk.textContent = ok;
      el.dialogOk.className = `btn ${danger ? 'danger' : 'primary'}`;
      el.dialog.hidden = false;
      (input ? el.dialogInput : el.dialogOk).focus();
      if (input) el.dialogInput.select();
      const done = (result) => {
        el.dialog.hidden = true;
        el.dialogOk.onclick = null; el.dialogCancel.onclick = null; el.dialog.onkeydown = null; el.dialog.onclick = null;
        resolve(result);
      };
      el.dialogOk.onclick = () => {
        if (input) {
          const v = el.dialogInput.value.trim();
          if (!v) { el.dialogError.textContent = 'Please enter a name.'; return; }
          done(v);
        } else done(true);
      };
      el.dialogCancel.onclick = () => done(input ? null : false);
      el.dialog.onclick = (event) => { if (event.target === el.dialog) done(input ? null : false); };
      el.dialog.onkeydown = (event) => {
        if (event.key === 'Escape') done(input ? null : false);
        if (event.key === 'Enter' && input) { event.preventDefault(); el.dialogOk.click(); }
      };
    });
  }
  const promptDialog = (options) => dialog({ ...options, input: true });
  const confirmDialog = (options) => dialog(options);

  async function copyText(text, message = 'Copied') {
    try {
      await navigator.clipboard.writeText(text);
    } catch (_) {
      const area = document.createElement('textarea');
      area.value = text; document.body.appendChild(area); area.select();
      try { document.execCommand('copy'); } catch (__) { /* nothing more to try */ }
      area.remove();
    }
    toast(message);
  }

  // ---------------------------------------------------------------------------
  // Chat view
  // ---------------------------------------------------------------------------

  function renderChatTitle() {
    const has = Boolean(state.current && state.messages.length);
    el.navbarChat.hidden = !has;
    el.chatTitleText.textContent = (state.current && state.current.title) || 'New chat';
    const project = state.current && state.projects.find((p) => p.project_id === state.current.project_id);
    el.chatProject.textContent = project ? project.name : '';
    el.chatProject.hidden = !project;
    document.title = has ? `${el.chatTitleText.textContent} · CLA Online` : 'CLA Online · Corporate Law Adviser';
  }
  el.chatTitleBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    if (state.current) chatMenu(state.current.session_id, el.chatTitleBtn);
  });

  function setHasChat(has) {
    el.app.classList.toggle('has-chat', has);
    renderChatTitle();
  }

  // Answers are prepared in the background: the reader can open another chat or start a new one
  // meanwhile, ask there too, and come back. What was typed in a chat stays with it.
  const draftKey = () => (state.current ? state.current.session_id : 'new');
  function keepDraft() {
    const text = el.input.value;
    if (text.trim()) state.drafts.set(draftKey(), text); else state.drafts.delete(draftKey());
  }
  function restoreDraft() {
    el.input.value = state.drafts.get(draftKey()) || '';
    autosize();
  }
  const runHere = () => (state.current ? state.runs.get(state.current.session_id) : null) || null;
  let openToken = 0;       // the last chat asked for wins when several are clicked quickly

  function newChat(projectId = null) {
    keepDraft();
    openToken += 1;
    el.thread.classList.remove('loading');
    state.current = null;
    state.messages = [];
    state.pendingProjectId = projectId;
    el.thread.innerHTML = '';
    closePanel();
    setHasChat(false);
    renderQnav();
    history.replaceState(null, '', location.pathname);
    renderSidebar();
    restoreDraft();
    el.input.placeholder = projectId
      ? `New chat in “${(state.projects.find((p) => p.project_id === projectId) || {}).name || 'project'}” — ask a question…`
      : 'Ask a corporate law question…';
    el.input.focus();
  }
  el.newChat.addEventListener('click', () => { newChat(); if (isMobile()) toggleSidebar(false); });
  el.newChatTop.addEventListener('click', () => newChat());
  el.brandHome.addEventListener('click', (event) => { event.preventDefault(); newChat(); });

  async function openChat(id, { scroll = 'bottom' } = {}) {
    const token = ++openToken;
    keepDraft();
    state.ready.delete(id);
    let run = state.runs.get(id);
    let data = null;
    try {
      if (!run) {
        // The click shows at once; the chat follows.
        document.querySelectorAll('.sidebar .row[data-id]').forEach((row) => row.classList.toggle('active', row.dataset.id === id));
        el.thread.classList.add('loading');
        data = await api(`/api/chat/sessions/${encodeURIComponent(id)}/messages`);
        if (token !== openToken) return;
        run = state.runs.get(id);
      }
      state.current = run ? run.session : (data.session || { session_id: id, title: 'Chat' });
      state.messages = run ? run.messages : (data.messages || []).map(fromServer);
      state.pendingProjectId = null;
      el.input.placeholder = 'Ask a corporate law question…';
      closePanel();
      renderThread();
      el.thread.classList.remove('loading');
      setHasChat(state.messages.length > 0);
      history.replaceState(null, '', `#c=${encodeURIComponent(id)}`);
      renderSidebar();
      restoreDraft();
      // An answer still being prepared (asked before a reload, or on another device).
      if (!run && data.running && data.running.length) followRun(data.running[data.running.length - 1]);
      // Opening a chat lands on its latest answer at once, not by scrolling through the whole chat.
      if (scroll === 'bottom') requestAnimationFrame(() => {
        el.conversation.style.scrollBehavior = 'auto';
        el.conversation.scrollTop = el.conversation.scrollHeight;
        el.conversation.style.scrollBehavior = '';
        updateQnavActive();
      });
    } catch (error) {
      if (token !== openToken) return;
      el.thread.classList.remove('loading');
      renderSidebar();
      toast(error.status === 404 ? 'That chat no longer exists.' : 'Could not open the chat.');
      if (error.status === 404) newChat();
    }
  }

  // Answers saved before sources were numbered carry no numbers (and repeat the same document):
  // list each document once and number it in order.
  function numberSources(list) {
    if (!Array.isArray(list)) return [];
    if (list.every((s) => s && s.number != null)) return list;
    const seen = new Set();
    const out = [];
    for (const s of list) {
      if (!s) continue;
      const key = s.number != null ? `n${s.number}` : [s.source_table, s.record_id, s.file_name, s.page_number, s.title].join('|');
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(s);
    }
    const used = new Set(out.filter((s) => s.number != null).map((s) => Number(s.number)));
    let next = 1;
    return out.map((s) => {
      if (s.number != null) return s;
      while (used.has(next)) next += 1;
      used.add(next);
      return { ...s, number: next };
    });
  }

  // A reply that found nothing shows only the suggested question and the tip: the client asked
  // that "I couldn't find authority ..." and the list of what was searched not be shown, also in
  // replies saved before (mirrors stripNoAnswerLead in backend/noAnswer.js).
  const NO_ANSWER_TIP = 'Tip: naming the statute, the regulation or the type of transaction usually helps.';
  function stripNoAnswerLead(text) {
    const t = String(text || '');
    if (!/could(?:n['’]t| not) find (?:any )?authority/i.test(t) || t.length > 1200) return t;
    const out = t
      .replace(/^[ \t]*I could(?:n['’]t| not) find (?:any )?authority[^\n]*\n?/gim, '')
      .replace(/^[ \t]*I searched [^\n]*\n?/gim, '')
      .replace(/^\s+/, '')
      .replace(/\n{3,}/g, '\n\n');
    return out.trim() || NO_ANSWER_TIP;
  }

  function fromServer(m) {
    const meta = m.metadata || {};
    const assistant = m.role === 'assistant';
    const shown = assistant ? renumberByAppearance(withCurrentDisclaimer(stripNoAnswerLead(m.content || '')), numberSources(meta.sources)) : { content: m.content || '', sources: [] };
    return {
      id: m.message_id,
      role: assistant ? 'assistant' : 'user',
      content: shown.content,
      created_at: m.created_at,
      sources: shown.sources,
      suggestions: (Array.isArray(meta.suggestions) ? meta.suggestions : (Array.isArray(meta.follow_up_questions) ? meta.follow_up_questions : [])).map(toUserVoice).filter(Boolean),
      noAnswer: meta.no_answer || null,
      feedback: meta.feedback ? meta.feedback.rating : null,
      feedbackSent: Boolean(meta.feedback && meta.feedback.detailed),
      error: Boolean(meta.error),
    };
  }

  function renderThread() {
    el.thread.innerHTML = state.messages.map((m, i) => messageHtml(m, i)).join('');
    markLatest();
    renderQnav();
  }

  function markLatest() {
    const nodes = el.thread.querySelectorAll('.msg-assistant');
    nodes.forEach((n, i) => n.classList.toggle('latest', i === nodes.length - 1));
  }

  function sourceMeta(s) {
    const parts = [];
    if (s.is_book) {
      if (s.edition) parts.push(`${s.edition} edition`);
      if (s.page_label || s.page_number) parts.push(`p. ${s.page_label || s.page_number}`);
    } else {
      if (s.author) parts.push(`by ${s.author}`);
      if (s.type_label) parts.push(s.type_label);
      if (s.doc_date && formatDate(s.doc_date)) parts.push(formatDate(s.doc_date));
    }
    return parts.join(' · ');
  }
  function formatDate(value) {
    const d = new Date(value);
    // 1 Jan 1900 is the database's placeholder for an unknown date.
    if (!Number.isNaN(d.getTime()) && d.getFullYear() <= 1900) return '';
    return Number.isNaN(d.getTime()) ? String(value).slice(0, 10) : d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
  }

  function messageHtml(m, index) {
    if (m.role === 'user') {
      return `<div class="msg msg-user" data-index="${index}">
        <div class="bubble">${escapeHtml(m.content)}</div>
        <div class="msg-tools">
          <span class="msg-time">${escapeHtml(formatTime(m.created_at))}</span>
          <button type="button" class="tool-btn" data-act="copy-q" aria-label="Copy question" title="Copy">${ICONS.copy}</button>
          <button type="button" class="tool-btn" data-act="edit" aria-label="Edit question" title="Edit and resend">${ICONS.edit}</button>
        </div>
      </div>`;
    }
    if (m.pending) {
      return `<div class="msg msg-assistant" data-index="${index}">
        <div class="status"><span class="status-dot"></span><span class="status-text">${escapeHtml(m.status || 'Researching your question')}</span>
        <span class="status-steps" aria-hidden="true">${[1, 2, 3, 4].map((n) => `<i class="${(m.stage || 0) >= n ? 'done' : ''}"></i>`).join('')}</span></div>
        ${m.draft ? `<div class="answer draft">${renderMarkdown(cleanDraft(m.draft))}</div>` : ''}
      </div>`;
    }
    if (m.error) {
      return `<div class="msg msg-assistant" data-index="${index}">
        <div class="error-box">${escapeHtml(m.content || 'Something went wrong. Please try again.')}</div>
        <div class="msg-tools"><button type="button" class="tool-btn" data-act="regenerate">${ICONS.retry}<span>Try again</span></button></div>
      </div>`;
    }
    const sources = m.sources || [];
    const suggestions = (m.suggestions || []).filter((q) => typeof q === 'string' && q.trim()).map(toUserVoice).filter(Boolean).slice(0, 3);
    const sourcesHtml = sources.length ? `<div class="sources open">
        <button type="button" class="sources-toggle" data-act="toggle-sources">${ICONS.chevron}<span>Sources (${sources.length})</span></button>
        <ol class="source-list">${sources.map((s) => `<li><button type="button" class="source-item" data-source="${s.number}">
          <span class="source-num">${s.number}</span>
          <span class="source-text"><span class="source-title">${escapeHtml(s.title)}</span><span class="source-meta">${escapeHtml(sourceMeta(s))}</span></span>
        </button><button type="button" class="back-to-text" data-act="back-to-text" data-n="${s.number}">Back to the text</button></li>`).join('')}</ol>
      </div>` : '';
    const followHtml = suggestions.length && !m.noAnswer ? `<div class="followups"><div class="followups-label">Related questions</div>${suggestions.map((q) => `<button type="button" class="followup" data-ask="${escapeHtml(q)}">${ICONS.arrow}<span>${escapeHtml(q)}</span></button>`).join('')}</div>` : '';
    return `<div class="msg msg-assistant" data-index="${index}">
      <div class="answer${m.noAnswer ? ' no-answer' : ''}${m.justArrived ? ' swap' : ''}">${nameCitations(renderMarkdown(m.content), sources)}</div>
      ${sourcesHtml}
      ${followHtml}
      <div class="msg-tools">
        <button type="button" class="tool-btn" data-act="copy" aria-label="Copy answer" title="Copy">${ICONS.copy}</button>
        ${m.id ? `<button type="button" class="tool-btn" data-act="export" aria-label="Export answer" title="Export to Word or PDF">${ICONS.download}</button>` : ''}
        <button type="button" class="tool-btn" data-act="regenerate" aria-label="Regenerate answer" title="Regenerate">${ICONS.retry}</button>
        ${m.id ? `<button type="button" class="tool-btn${m.feedback === 'up' ? ' on' : ''}" data-act="up" aria-label="Good answer" title="Good answer" aria-pressed="${m.feedback === 'up'}">${ICONS.up}</button>
        <button type="button" class="tool-btn${m.feedback === 'down' ? ' on' : ''}" data-act="down" aria-label="Poor answer" title="Poor answer" aria-pressed="${m.feedback === 'down'}">${ICONS.down}</button>
        <button type="button" class="tool-btn${m.feedbackSent ? ' on' : ''}" data-act="feedback" aria-label="Give feedback on this answer" title="Give feedback">${ICONS.feedback}</button>` : ''}
        <span class="msg-time">${escapeHtml(formatTime(m.created_at))}</span>
      </div>
    </div>`;
  }

  /** Each source number in the text says, on hover, which entry of the Sources list it leads to. */
  function nameCitations(html, sources) {
    const titles = new Map(sources.map((s) => [String(s.number), s.title]));
    return html.replace(/data-n="(\d{1,2})" aria-label="[^"]*"/g, (all, n) => (titles.has(n)
      ? `data-n="${n}" aria-label="Source ${n}: ${escapeHtml(titles.get(n))}" title="${escapeHtml(titles.get(n))}"` : all));
  }

  /**
   * A click on a source number opens that source beside the answer, scrolled to the words the
   * sentence it was clicked from relies on, and marks the entry with the same number in the
   * Sources list. Closing the source, or "Back to the text", returns to the sentence.
   */
  function goToSource(index, number, cite) {
    const msgNode = el.thread.querySelector(`.msg[data-index="${index}"]`);
    const item = msgNode && msgNode.querySelector(`.source-item[data-source="${number}"]`);
    if (!item) return;
    state.citedFrom = { index, number, claim: claimFor(cite), cite };
    msgNode.querySelector('.sources').classList.add('open');
    el.thread.querySelectorAll('.source-list li.from-text').forEach((li) => li.classList.remove('from-text'));
    const li = item.closest('li');
    void li.offsetWidth; // restart the highlight
    li.classList.add('from-text');
    // Beside the answer the reader keeps their place; on a phone the source covers the screen.
    openPanel(index, number, state.citedFrom.claim, cite);
  }
  function backToText() {
    const from = state.citedFrom;
    if (!from || !document.body.contains(from.cite)) return;
    from.cite.scrollIntoView({ behavior: 'smooth', block: 'center' });
    from.cite.focus({ preventScroll: true });
    from.cite.classList.remove('flash');
    void from.cite.offsetWidth;
    from.cite.classList.add('flash');
    from.cite.closest('.msg').querySelectorAll('.from-text').forEach((li) => li.classList.remove('from-text'));
    state.citedFrom = null;
  }

  function updateMessage(index) {
    const node = el.thread.querySelector(`.msg[data-index="${index}"]`);
    const html = messageHtml(state.messages[index], index);
    if (node) node.outerHTML = html; else el.thread.insertAdjacentHTML('beforeend', html);
    markLatest();
    if (state.messages[index] && state.messages[index].role === 'user') renderQnav();
  }

  function nearBottom() {
    return el.conversation.scrollHeight - el.conversation.scrollTop - el.conversation.clientHeight < 140;
  }
  function scrollToBottom(force) {
    if (force || nearBottom()) el.conversation.scrollTop = el.conversation.scrollHeight;
  }

  // ---- Thread interactions ----------------------------------------------

  el.thread.addEventListener('click', (event) => {
    const target = event.target.closest('button');
    if (!target) return;
    const msgNode = target.closest('.msg');
    const index = msgNode ? Number(msgNode.dataset.index) : -1;
    const m = state.messages[index];

    if (target.classList.contains('cite')) {
      const number = Number(target.dataset.n);
      if (m && m.sources && m.sources.some((s) => s.number === number)) goToSource(index, number, target);
      return;
    }
    if (target.dataset.source) {
      const number = Number(target.dataset.source);
      const from = state.citedFrom;
      openPanel(index, number, from && from.index === index && from.number === number ? from.claim : '', target);
      return;
    }
    if (target.dataset.ask) { fillInput(target.dataset.ask); return; }
    const act = target.dataset.act;
    if (!act || !m) return;
    if (act === 'back-to-text') { backToText(); return; }
    if (act === 'toggle-sources') { target.closest('.sources').classList.toggle('open'); return; }
    if (act === 'copy') { copyText(plainAnswer(m), 'Answer copied'); flashCheck(target); return; }
    if (act === 'copy-q') { copyText(m.content, 'Question copied'); return; }
    // The menu opens on this click: it must not reach the page's "click outside closes menus".
    if (act === 'export') { event.stopPropagation(); exportMenu(m, target); return; }
    if (act === 'regenerate') { regenerate(index); return; }
    if (act === 'edit') { startEdit(index); return; }
    if (act === 'up' || act === 'down') { rate(index, act, target); return; }
    if (act === 'feedback') { openFeedback(index, target); }
  });

  function flashCheck(button) {
    const original = button.innerHTML;
    button.innerHTML = ICONS.check;
    setTimeout(() => { button.innerHTML = original; }, 1200);
  }

  function plainAnswer(m) {
    let text = String(m.content || '')
      .replace(/\[([^\]]+)\]\(#ask\)/g, '$1')
      .replace(/==([^=]+)==/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/^#{1,6}\s+/gm, '');
    if (m.sources && m.sources.length) {
      text += `\n\nSources\n${m.sources.map((s) => `[${s.number}] ${s.title}${sourceMeta(s) ? ` (${sourceMeta(s)})` : ''}`).join('\n')}`;
    }
    return text.trim();
  }

  // The sentence a citation marker closes, shown above the source and used to find the
  // matching passage.
  // The end of a long sentence, starting at a whole word.
  function tailWords(text, max) {
    if (text.length <= max) return text;
    return `…${text.slice(-max).replace(/^\S*\s+/, '')}`;
  }

  function claimFor(button) {
    const block = button.closest('p, li, blockquote, td');
    if (!block) return '';
    try {
      const range = document.createRange();
      range.setStart(block, 0);
      range.setEndBefore(button);
      // The text up to this marker, without the citation markers (their numbers are not words).
      const fragment = range.cloneContents();
      fragment.querySelectorAll('.cite').forEach((cite) => cite.remove());
      const text = fragment.textContent.replace(/\s+/g, ' ').replace(/\s+([.,;:])/g, '$1').trim();
      const sentences = text.split(/(?<=[.?!])(?<!\b(?:Dr|Mr|Ms|Mrs|v|vs|No|Ltd|Co|Pvt|[A-Z])\.)\s+(?=[A-Z(“"])/).map((x) => x.trim()).filter(Boolean);
      let claim = tailWords(sentences[sentences.length - 1] || text, 320).trim();
      // "It does not require ..." leans on the sentence before it: send both, so the source page
      // can find the words the point rests on.
      const previous = sentences[sentences.length - 2];
      if (previous && (claim.length < 70 || /^(?:it|its|this|that|these|those|such|they|their|the (?:provision|rule|section|same))\b/i.test(claim))) {
        claim = `${tailWords(previous, 240)} ${claim}`;
      }
      return claim;
    } catch (_) {
      return '';
    }
  }

  function exportMenu(m, anchor) {
    const base = `${API}/api/chat/messages/${encodeURIComponent(m.id)}/export`;
    openMenu(anchor, [
      { label: 'Download this answer' },
      { text: 'Word document (.docx)', icon: ICONS.word, action: () => downloadFile(`${base}?format=docx`, 'Downloading the Word document…') },
      { text: 'PDF document (.pdf)', icon: ICONS.pdf, action: () => downloadFile(`${base}?format=pdf`, 'Downloading the PDF…') },
    ], null);
  }

  // A file download that never navigates away from the chat.
  function downloadFile(url, message) {
    const link = document.createElement('a');
    link.href = url;
    link.download = '';
    link.rel = 'noopener';
    document.body.appendChild(link);
    link.click();
    link.remove();
    if (message) toast(message);
  }

  async function rate(index, rating, button) {
    const m = state.messages[index];
    const value = m.feedback === rating ? null : rating;
    m.feedback = value;
    updateMessage(index);
    try {
      await api(`/api/chat/messages/${encodeURIComponent(m.id)}/feedback`, { method: 'POST', body: { rating: value } });
      if (value === 'down') openFeedback(index, button, 'down');
      else if (value === 'up') toast('Thanks for the feedback');
    } catch (_) { toast('Could not save your feedback.'); }
    void button;
  }

  // Detailed feedback on one answer: a rating, the kinds of problem and the reader's words. It is
  // stored for the CLA team (admin Feedback Logs) with how the answer was made.
  const fb = {
    overlay: $('feedbackDialog'), form: $('feedbackForm'), text: $('feedbackText'), error: $('feedbackError'),
    cancel: $('feedbackCancel'), send: $('feedbackSend'), index: -1, rating: null, trigger: null,
  };
  function setFeedbackRating(value) {
    fb.rating = value;
    fb.form.querySelectorAll('.fb-rate').forEach((b) => {
      const on = b.dataset.rating === value;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', String(on));
    });
  }
  function openFeedback(index, trigger, rating) {
    const m = state.messages[index];
    if (!m || !m.id) return;
    fb.index = index;
    fb.trigger = trigger || null;
    fb.form.reset();
    fb.error.textContent = '';
    fb.send.disabled = false;
    setFeedbackRating(rating || m.feedback || null);
    fb.overlay.hidden = false;
    fb.text.focus();
  }
  function closeFeedback() {
    if (fb.overlay.hidden) return;
    fb.overlay.hidden = true;
    if (fb.trigger && document.body.contains(fb.trigger)) fb.trigger.focus();
  }
  fb.form.addEventListener('click', (event) => {
    const b = event.target.closest('.fb-rate');
    if (b) setFeedbackRating(fb.rating === b.dataset.rating ? null : b.dataset.rating);
  });
  fb.cancel.addEventListener('click', closeFeedback);
  fb.overlay.addEventListener('click', (event) => { if (event.target === fb.overlay) closeFeedback(); });
  fb.overlay.addEventListener('keydown', (event) => { if (event.key === 'Escape') { event.stopPropagation(); closeFeedback(); } });
  fb.form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const m = state.messages[fb.index];
    if (!m || !m.id) { closeFeedback(); return; }
    const comment = fb.text.value.trim();
    const categories = [...fb.form.querySelectorAll('.fb-cats input:checked')].map((c) => c.value);
    if (!comment && !categories.length) {
      fb.error.textContent = 'Please tick what was wrong or write a few words.';
      fb.text.focus();
      return;
    }
    fb.send.disabled = true;
    try {
      await api(`/api/chat/messages/${encodeURIComponent(m.id)}/feedback`, { method: 'POST', body: { rating: fb.rating, comment, categories } });
      m.feedback = fb.rating;
      m.feedbackSent = true;
      closeFeedback();
      updateMessage(fb.index);
      toast('Thanks — your feedback was sent to the CLA team');
    } catch (_) {
      fb.error.textContent = 'Your feedback could not be sent. Please try again.';
      fb.send.disabled = false;
    }
  });

  function startEdit(index) {
    if (runHere()) { toast('Please wait for the answer in this chat.'); return; }
    const m = state.messages[index];
    const node = el.thread.querySelector(`.msg[data-index="${index}"]`);
    if (!node) return;
    node.innerHTML = `<form class="edit-box"><textarea aria-label="Edit your question">${escapeHtml(m.content)}</textarea>
      <div class="edit-actions"><button type="button" class="btn secondary" data-cancel>Cancel</button><button type="submit" class="btn primary">Send</button></div></form>`;
    const form = node.querySelector('form');
    const area = form.querySelector('textarea');
    area.style.height = `${Math.min(area.scrollHeight + 4, 300)}px`;
    area.focus();
    area.setSelectionRange(area.value.length, area.value.length);
    form.querySelector('[data-cancel]').addEventListener('click', () => updateMessage(index));
    area.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); form.requestSubmit(); }
      if (event.key === 'Escape') updateMessage(index);
    });
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const text = area.value.trim();
      if (!text) return;
      await resendFrom(index, text);
    });
  }

  // Edit & resend / regenerate: everything from the question on is replaced.
  async function resendFrom(userIndex, question) {
    const m = state.messages[userIndex];
    const chat = state.messages;
    if (state.current && m && m.id) {
      try {
        await api(`/api/chat/sessions/${encodeURIComponent(state.current.session_id)}/truncate`, { method: 'POST', body: { message_id: m.id } });
      } catch (error) {
        if (error.status !== 404) { toast('Could not update the chat.'); return; }
      }
    }
    if (state.messages !== chat) return; // another chat was opened meanwhile
    state.messages = state.messages.slice(0, userIndex);
    renderThread();
    closePanel();
    ask(question);
  }

  function regenerate(index) {
    if (runHere()) { toast('Please wait for the answer in this chat.'); return; }
    let userIndex = index - 1;
    while (userIndex >= 0 && state.messages[userIndex].role !== 'user') userIndex -= 1;
    if (userIndex < 0) return;
    resendFrom(userIndex, state.messages[userIndex].content);
  }

  // ---------------------------------------------------------------------------
  // Asking
  // ---------------------------------------------------------------------------

  function autosize() {
    el.input.style.height = 'auto';
    el.input.style.height = `${Math.min(el.input.scrollHeight, 240)}px`;
    const waiting = Boolean(runHere());
    el.send.disabled = waiting || !el.input.value.trim();
    el.send.title = waiting ? 'The answer in this chat is being prepared. You can ask in another chat meanwhile.' : 'Send';
  }
  el.input.addEventListener('input', autosize);
  el.input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      el.composer.requestSubmit();
    }
  });
  el.composer.addEventListener('submit', (event) => {
    event.preventDefault();
    const question = el.input.value.trim();
    if (!question) return;
    if (runHere()) { toast('The answer in this chat is still being prepared. You can ask in another chat meanwhile.'); return; }
    if (state.runs.size >= MAX_RUNS) { toast(`${MAX_RUNS} answers are being prepared. Please wait for one of them.`); return; }
    el.input.value = '';
    state.drafts.delete(draftKey());
    autosize();
    ask(question);
  });

  function fillInput(text) {
    el.input.value = text;
    autosize();
    el.input.focus();
    el.input.setSelectionRange(text.length, text.length);
  }

  function renderExamples() {
    const examples = (state.config && state.config.example_questions) || [];
    el.examples.innerHTML = examples.map((q) => `<button type="button" class="example" data-ask="${escapeHtml(q)}">${escapeHtml(q)}</button>`).join('');
  }
  el.examples.addEventListener('click', (event) => {
    const b = event.target.closest('[data-ask]');
    if (b) fillInput(b.dataset.ask);
  });

  const STAGE_TEXT = {
    queued: 'Getting started',
    understanding: 'Understanding your question',
    retrieving: 'Searching statutes, notifications, circulars, case law, commentaries, procedures, articles and books',
    reviewing: 'Researching the law',
    preparing: 'Checking citations',
    completed: 'Finishing up',
  };

  const MAX_RUNS = 5;

  /** The answer being prepared in a chat, from the moment the question is sent. */
  function startRun(session, messages, pending) {
    const run = { session, messages, pending, dropped: false };
    state.runs.set(session.session_id, run);
    listSession(session);
    autosize();
    renderSidebar();
    return run;
  }
  const showing = (run) => state.messages === run.messages;

  /** The answer has arrived (or failed): in the open chat it is shown, elsewhere it is announced. */
  function finishRun(run, message) {
    const id = run.session.session_id;
    const index = run.messages.indexOf(run.pending);
    if (index >= 0) run.messages[index] = message;
    state.remoteRuns.delete(id);
    if (state.runs.get(id) === run) state.runs.delete(id);
    if (run.dropped) return;
    if (showing(run)) {
      if (index > 0) updateMessage(index - 1);
      updateMessage(index);
      message.justArrived = false;
      autosize();
      scrollToBottom(false);
    } else {
      message.justArrived = false;
      state.ready.add(id);
      const listed = state.sessions.find((s) => s.session_id === id);
      const title = (listed && listed.title) || run.session.title || 'your question';
      toast(message.error ? `The answer in “${title}” could not be completed.` : `Answer ready: ${title}`, { text: 'Open', run: () => openChat(id) });
    }
    renderSidebar();
    loadWorkspace();
  }

  const failedMessage = () => ({ role: 'assistant', error: true, content: 'Sorry, something went wrong while researching this question. Please try again.' });
  function answerMessage(body) {
    return {
      id: body.message_id || null,
      role: 'assistant',
      content: stripNoAnswerLead(body.answer),
      sources: body.sources || [],
      suggestions: body.follow_up_questions || body.suggestions || [],
      noAnswer: body.no_answer || null,
      created_at: new Date().toISOString(),
      justArrived: true,
    };
  }

  /** Follows an answer this page did not ask for itself (after a reload, or from another device). */
  async function followRun(remote) {
    const session = state.current;
    const messages = state.messages;
    if (!session || session.session_id !== remote.session_id || state.runs.has(session.session_id)) return;
    if (!messages.length || messages[messages.length - 1].role !== 'user') return;
    const pending = { role: 'assistant', pending: true, status: 'Preparing the answer…', stage: 2, draft: '', notes: [], noteAt: -1 };
    messages.push(pending);
    const run = startRun(session, messages, pending);
    updateMessage(messages.length - 1);
    scrollToBottom(true);
    const body = await waitForSavedAnswer(session.session_id, messages[messages.length - 2].id, remote.request_id, run);
    finishRun(run, body ? answerMessage(body) : failedMessage());
  }

  async function ask(question) {
    if (runHere()) return;

    if (!state.current) {
      state.current = { session_id: `c-${uuid()}`, title: question.length > 60 ? `${question.slice(0, 57)}…` : question, project_id: state.pendingProjectId };
      history.replaceState(null, '', `#c=${encodeURIComponent(state.current.session_id)}`);
    }
    const session = state.current;
    const userMsg = { role: 'user', content: question, created_at: new Date().toISOString() };
    const pending = { role: 'assistant', pending: true, status: STAGE_TEXT.queued, stage: 0, draft: '', notes: [], noteAt: -1 };
    const messages = state.messages;
    messages.push(userMsg, pending);
    const userIndex = messages.length - 2;
    const index = messages.length - 1;
    const run = startRun(session, messages, pending);
    setHasChat(true);
    updateMessage(userIndex);
    updateMessage(index);
    scrollToBottom(true);

    const requestId = `req-${uuid()}`;
    let finalBody = null;
    let streamError = null;
    let draftFrame = 0;
    const renderDraft = () => {
      draftFrame = 0;
      if (!showing(run) || messages[index] !== pending) return;
      updateMessage(index);
      scrollToBottom(false);
    };
    // The loading line names what is being researched for this question ("Looking at Section 62
    // of the Companies Act 2013…"), moving on every few seconds as the research reads more.
    const showStatus = (text) => {
      pending.status = text;
      if (!showing(run)) return;
      const node = el.thread.querySelector(`.msg[data-index="${index}"] .status-text`);
      if (node && node.textContent !== text) {
        node.textContent = text;
        node.classList.remove('turn');
        void node.offsetWidth; // restart the fade-in
        node.classList.add('turn');
      }
    };
    const nextNote = () => {
      if (pending.draft || !pending.notes.length) return;
      if (pending.noteAt < pending.notes.length - 1) pending.noteAt += 1;
      // Round again through the latest lines only, not back to the first ones.
      else if (pending.notes.length > 1) pending.noteAt = Math.max(0, pending.notes.length - 3);
      else return;
      const note = String(pending.notes[pending.noteAt] || '').trim();
      showStatus(/[…”"]$/.test(note) ? note : `${note.replace(/\.+$/, '')}…`);
    };
    const ticker = setInterval(() => { if (messages[index] === pending) nextNote(); }, 2600);

    try {
      const res = await fetch(`${API}/api/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify({
          question,
          session_id: session.session_id,
          project_id: session.project_id || null,
          requestId,
          stream: true,
          attachments: state.attachments.length ? state.attachments : undefined,
        }),
      });
      state.attachments = [];
      renderAttachments();
      if (!res.ok || !res.body) throw new Error(`The server answered ${res.status}.`);
      const contentType = res.headers.get('Content-Type') || '';
      if (!contentType.includes('text/event-stream')) {
        finalBody = await res.json();
      } else {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let cut;
          while ((cut = buffer.indexOf('\n\n')) !== -1) {
            const chunk = buffer.slice(0, cut);
            buffer = buffer.slice(cut + 2);
            let event = 'message';
            let data = '';
            for (const line of chunk.split('\n')) {
              if (line.startsWith('event:')) event = line.slice(6).trim();
              else if (line.startsWith('data:')) data += line.slice(5).trim();
            }
            if (!data) continue;
            let payload;
            try { payload = JSON.parse(data); } catch (_) { continue; }
            if (event === 'meta') {
              if (payload.user_message) { userMsg.id = payload.user_message.message_id; userMsg.created_at = payload.user_message.created_at; }
              if (!run.dropped) { listSession(session); renderSidebar(); }
            } else if (event === 'progress') {
              pending.stage = Math.max(pending.stage, Math.min(4, Number(payload.stageIndex) || 0));
              const fresh = (Array.isArray(payload.notes) ? payload.notes : []).filter((n) => typeof n === 'string' && n && !pending.notes.includes(n));
              if (fresh.length) {
                const firstFresh = pending.notes.length;
                pending.notes.push(...fresh);
                // A new line about what is being read now is shown at once.
                if (!pending.draft) { pending.noteAt = firstFresh - 1; nextNote(); }
              } else if (!pending.notes.length && !pending.draft) {
                pending.status = STAGE_TEXT[payload.stage] || payload.message || pending.status;
              }
              if (!draftFrame) draftFrame = requestAnimationFrame(renderDraft);
            } else if (event === 'delta') {
              if (payload.reset) pending.draft = '';
              else pending.draft += payload.text || '';
              if (pending.draft) pending.status = 'Writing the answer';
              if (!draftFrame) draftFrame = requestAnimationFrame(renderDraft);
            } else if (event === 'final') {
              finalBody = payload;
            } else if (event === 'error') {
              streamError = new Error(payload.error || 'The answer could not be completed.');
              finalBody = null;
            } else if (event === 'title') {
              applyTitle(payload.session_id, payload.title);
            }
          }
        }
      }
    } catch (error) {
      streamError = error;
    }
    if (draftFrame) cancelAnimationFrame(draftFrame);
    clearInterval(ticker);

    // The connection dropped before the answer arrived: the server still saves it, so wait
    // for it to appear in the chat.
    if (!finalBody && !streamError) streamError = new Error('The connection was interrupted.');
    if (!finalBody && streamError && streamError.message !== 'The answer could not be completed.') {
      pending.status = 'Still working — reconnecting…';
      if (showing(run)) updateMessage(index);
      finalBody = await waitForSavedAnswer(session.session_id, userMsg.id, requestId, run);
    }

    const answered = finalBody && typeof finalBody.answer === 'string';
    if (answered && finalBody.user_message_id) userMsg.id = finalBody.user_message_id;
    finishRun(run, answered ? answerMessage(finalBody) : failedMessage());
  }

  async function waitForSavedAnswer(sessionId, userMessageId, requestId, run) {
    const deadline = Date.now() + 4 * 60 * 1000;
    while (Date.now() < deadline && !(run && run.dropped)) {
      await new Promise((r) => setTimeout(r, 5000));
      try {
        const data = await api(`/api/chat/sessions/${encodeURIComponent(sessionId)}/messages`);
        const messages = data.messages || [];
        const answer = messages.find((m) => m.role === 'assistant' && m.metadata && m.metadata.request_id === requestId);
        if (answer) {
          if (answer.metadata.error) return null;
          return {
            answer: answer.content,
            message_id: answer.message_id,
            sources: answer.metadata.sources || [],
            follow_up_questions: answer.metadata.suggestions || [],
            no_answer: answer.metadata.no_answer || null,
            user_message_id: userMessageId,
          };
        }
      } catch (_) { /* keep waiting */ }
    }
    return null;
  }

  function applyTitle(sessionId, title) {
    if (!title) return;
    const s = state.sessions.find((x) => x.session_id === sessionId);
    if (s) s.title = title;
    const run = state.runs.get(sessionId);
    if (run) run.session.title = title;
    if (state.current && state.current.session_id === sessionId) state.current.title = title;
    renderSidebar();
    renderChatTitle();
  }

  // ---------------------------------------------------------------------------
  // Source panel (beside the answer)
  // ---------------------------------------------------------------------------

  function bestPassage(source, claim) {
    const passages = Array.isArray(source.passages) ? source.passages : [];
    if (!passages.length) return { text: source.excerpt || '' };
    if (!claim) return passages[0];
    const words = new Set(claim.toLowerCase().match(/[a-z0-9]{4,}/g) || []);
    let best = passages[0];
    let bestScore = -1;
    for (const p of passages) {
      const tokens = new Set(String(p.text || p.excerpt || '').toLowerCase().match(/[a-z0-9]{4,}/g) || []);
      let score = 0;
      words.forEach((w) => { if (tokens.has(w)) score += 1; });
      if (score > bestScore) { best = p; bestScore = score; }
    }
    return best;
  }

  // Every sentence of an answer that cites source `number`: what the source page highlights when
  // the source is opened from the list rather than from one citation.
  function claimsCiting(msgIndex, number) {
    const msgNode = el.thread.querySelector(`.msg[data-index="${msgIndex}"]`);
    if (!msgNode) return [];
    const seen = new Set();
    return [...msgNode.querySelectorAll(`.answer .cite[data-n="${number}"]`)]
      .map(claimFor)
      .filter((c) => c && !seen.has(c) && seen.add(c))
      .slice(0, 8);
  }

  function sourceUrl(source, claim, embed, claims) {
    const theme = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
    const all = claim ? [claim] : (claims || []);
    const passage = bestPassage(source, all.join(' '));
    const passageText = String(passage.text || passage.excerpt || source.excerpt || '');
    // One sentence per line: the source page highlights the words each one relies on.
    const claimParam = all.map((c) => c.replace(/\s+/g, ' ').slice(0, 400)).join('\n').slice(0, 2400);
    if (source.is_book) {
      const params = new URLSearchParams({ file: source.file_name || source.filename || '', page: String(source.page_number || source.page_no || 1) });
      if (passageText) params.set('q', passageText.slice(0, 1600));
      if (claimParam) params.set('claim', claimParam);
      params.set('theme', theme);
      if (embed) params.set('embed', '1');
      return `${API}/api/book-view?${params.toString()}`;
    }
    const params = new URLSearchParams();
    params.set('sourceTable', source.source_table || '');
    params.set('recordId', source.record_id == null ? '' : String(source.record_id));
    const ids = (source.passages || []).map((p) => p.embedding_id).filter(Boolean);
    if (ids.length) params.set('ids', ids.join(','));
    if (passageText) params.set('highlight', passageText.slice(0, 600));
    if (claimParam) params.set('claim', claimParam);
    if (source.title) params.set('title', String(source.title).slice(0, 200));
    if (source.author) params.set('author', String(source.author).slice(0, 120));
    params.set('theme', theme);
    if (embed) params.set('embed', '1');
    return `${API}/api/citation?${params.toString()}`;
  }

  function openPanel(msgIndex, number, claim, trigger) {
    const m = state.messages[msgIndex];
    if (!m || !m.sources) return;
    const source = m.sources.find((s) => s.number === number);
    if (!source) return;
    state.panel = { msgIndex, number, claim };
    el.thread.querySelectorAll('.cite.active, .source-item.active').forEach((b) => b.classList.remove('active'));
    const msgNode = el.thread.querySelector(`.msg[data-index="${msgIndex}"]`);
    if (msgNode) {
      msgNode.querySelectorAll(`.cite[data-n="${number}"], .source-item[data-source="${number}"]`).forEach((b) => b.classList.add('active'));
    }
    el.panelNum.textContent = String(number);
    el.panelType.textContent = source.is_book ? `Book${source.page_label || source.page_number ? ` · p. ${source.page_label || source.page_number}` : ''}` : (source.type_label || 'Source');
    el.panelTitle.textContent = source.title || 'Source';
    el.panelClaim.hidden = !claim;
    el.panelClaim.innerHTML = claim ? `<b>Cited for</b>${escapeHtml(claim)}` : '';
    const claims = claim ? [] : claimsCiting(msgIndex, number);
    el.panelOpenTab.href = sourceUrl(source, claim, false, claims);
    el.panelLoading.hidden = false;
    el.panelFrame.src = sourceUrl(source, claim, true, claims);
    el.panel.hidden = false;
    document.documentElement.classList.add('panel-open');
    requestAnimationFrame(layoutQnav);
    const ordered = m.sources.map((s) => s.number);
    const pos = ordered.indexOf(number);
    el.panelPrev.disabled = pos <= 0;
    el.panelNext.disabled = pos >= ordered.length - 1;
    el.panel._trigger = trigger || null;
  }
  el.panelFrame.addEventListener('load', () => { el.panelLoading.hidden = true; });
  function closePanel() {
    if (el.panel.hidden) return;
    el.panel.hidden = true;
    el.panelFrame.src = 'about:blank';
    document.documentElement.classList.remove('panel-open');
    requestAnimationFrame(layoutQnav);
    el.thread.querySelectorAll('.cite.active, .source-item.active').forEach((b) => b.classList.remove('active'));
    const trigger = el.panel._trigger;
    state.panel = null;
    if (trigger && document.body.contains(trigger)) trigger.focus();
  }
  function stepPanel(delta) {
    if (!state.panel) return;
    const m = state.messages[state.panel.msgIndex];
    const ordered = m.sources.map((s) => s.number);
    const next = ordered[ordered.indexOf(state.panel.number) + delta];
    if (next) openPanel(state.panel.msgIndex, next, '', el.panel._trigger);
  }
  function reloadPanelTheme() {
    if (!state.panel) return;
    openPanel(state.panel.msgIndex, state.panel.number, state.panel.claim, el.panel._trigger);
  }
  el.panelClose.addEventListener('click', closePanel);
  el.panelPrev.addEventListener('click', () => stepPanel(-1));
  el.panelNext.addEventListener('click', () => stepPanel(1));

  // ---------------------------------------------------------------------------
  // Question navigator: a bar per question at the right edge. Hovering shows the
  // questions; clicking one scrolls to it. The bar of the question in view is marked.
  // ---------------------------------------------------------------------------

  const qnav = { items: [], active: -1, hideTimer: null, frame: 0 };

  function questionNodes() {
    return [...el.thread.querySelectorAll('.msg-user')];
  }

  function renderQnav() {
    const questions = [];
    state.messages.forEach((m, i) => { if (m.role === 'user') questions.push({ index: i, text: String(m.content || '').replace(/\s+/g, ' ').trim() }); });
    qnav.items = questions;
    el.qnav.hidden = questions.length === 0;
    if (!questions.length) { el.qnavBars.innerHTML = ''; el.qnavPop.innerHTML = ''; return; }
    el.qnavBars.innerHTML = questions.map((q, n) => `<button type="button" class="qnav-bar" data-q="${n}" aria-label="Question ${n + 1}: ${escapeHtml(q.text.slice(0, 120))}"></button>`).join('');
    el.qnavPop.innerHTML = questions.map((q, n) => `<button type="button" class="qnav-item" role="listitem" data-q="${n}" title="${escapeHtml(q.text.slice(0, 400))}"><span class="qn">${n + 1}</span><span class="qt">${escapeHtml(q.text)}</span></button>`).join('');
    layoutQnav();
    updateQnavActive();
  }

  // Bars close up when there are many, and scroll (centred on the current one) beyond that.
  function layoutQnav() {
    if (el.qnav.hidden) return;
    el.qnav.style.bottom = `${(el.composerWrap ? el.composerWrap.offsetHeight : 120) + 8}px`;
    const room = el.qnav.clientHeight - 16;
    const count = qnav.items.length;
    const gap = count > 1 ? Math.max(1, Math.min(7, Math.floor((room - count * 14) / (count - 1)))) : 7;
    el.qnavBars.style.setProperty('--qgap', `${gap}px`);
    // Keep the answer text clear of the bars when the column reaches the edge.
    const thread = el.thread.getBoundingClientRect();
    const main = el.main.getBoundingClientRect();
    el.main.classList.toggle('qnav-tight', main.right - thread.right < 46);
  }

  function updateQnavActive() {
    qnav.frame = 0;
    if (el.qnav.hidden) return;
    const nodes = questionNodes();
    if (!nodes.length) return;
    const top = el.conversation.getBoundingClientRect().top;
    const line = top + el.conversation.clientHeight * 0.3;
    let active = 0;
    nodes.forEach((node, n) => { if (node.getBoundingClientRect().top <= line) active = n; });
    if (el.conversation.scrollTop + el.conversation.clientHeight >= el.conversation.scrollHeight - 4) {
      // At the very end the last question is the one being read, even if it starts higher up.
      const last = nodes[nodes.length - 1].getBoundingClientRect().top;
      if (last < top + el.conversation.clientHeight) active = nodes.length - 1;
    }
    if (active === qnav.active && el.qnavBars.querySelector('.qnav-bar.active')) return;
    qnav.active = active;
    el.qnavBars.querySelectorAll('.qnav-bar').forEach((b, n) => { b.classList.toggle('active', n === active); b.setAttribute('aria-current', n === active ? 'true' : 'false'); });
    el.qnavPop.querySelectorAll('.qnav-item').forEach((b, n) => b.classList.toggle('active', n === active));
    const bar = el.qnavBars.querySelector('.qnav-bar.active');
    if (bar && el.qnavBars.scrollHeight > el.qnavBars.clientHeight) {
      el.qnavBars.scrollTop = bar.offsetTop - el.qnavBars.clientHeight / 2;
    }
  }

  function goToQuestion(n) {
    const node = questionNodes()[n];
    if (!node) return;
    const top = el.conversation.scrollTop + node.getBoundingClientRect().top - el.conversation.getBoundingClientRect().top - 16;
    el.conversation.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
    qnav.active = -1;
    setTimeout(updateQnavActive, 450);
  }

  function openQnav(hoverIndex) {
    clearTimeout(qnav.hideTimer);
    el.qnav.classList.add('open');
    el.qnavPop.querySelectorAll('.qnav-item').forEach((b, n) => b.classList.toggle('hover', n === hoverIndex));
    if (hoverIndex != null) {
      const item = el.qnavPop.querySelector(`.qnav-item[data-q="${hoverIndex}"]`);
      if (item) {
        const pop = el.qnavPop;
        if (item.offsetTop < pop.scrollTop || item.offsetTop + item.offsetHeight > pop.scrollTop + pop.clientHeight) pop.scrollTop = item.offsetTop - pop.clientHeight / 2;
      }
    }
  }
  function closeQnav(delay = 160) {
    clearTimeout(qnav.hideTimer);
    qnav.hideTimer = setTimeout(() => el.qnav.classList.remove('open'), delay);
  }

  el.qnavBars.addEventListener('mouseover', (event) => {
    const bar = event.target.closest('.qnav-bar');
    openQnav(bar ? Number(bar.dataset.q) : null);
  });
  el.qnavBars.addEventListener('mouseleave', () => closeQnav());
  el.qnavPop.addEventListener('mouseenter', () => openQnav(null));
  el.qnavPop.addEventListener('mouseleave', () => closeQnav());
  el.qnavBars.addEventListener('focusin', (event) => {
    const bar = event.target.closest('.qnav-bar');
    if (bar) openQnav(Number(bar.dataset.q));
  });
  el.qnav.addEventListener('focusout', (event) => { if (!el.qnav.contains(event.relatedTarget)) closeQnav(0); });
  el.qnav.addEventListener('click', (event) => {
    const target = event.target.closest('[data-q]');
    if (!target) return;
    goToQuestion(Number(target.dataset.q));
    if (target.classList.contains('qnav-item')) closeQnav(0);
  });
  el.qnav.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') { closeQnav(0); return; }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const bars = [...el.qnavBars.querySelectorAll('.qnav-bar')];
    const at = bars.indexOf(document.activeElement);
    if (at < 0) return;
    event.preventDefault();
    const next = bars[Math.max(0, Math.min(bars.length - 1, at + (event.key === 'ArrowDown' ? 1 : -1)))];
    next.focus();
  });
  el.conversation.addEventListener('scroll', () => { if (!qnav.frame) qnav.frame = requestAnimationFrame(updateQnavActive); }, { passive: true });
  window.addEventListener('resize', () => { layoutQnav(); updateQnavActive(); });
  if (window.ResizeObserver && el.composerWrap) new ResizeObserver(() => layoutQnav()).observe(el.composerWrap);

  // ---------------------------------------------------------------------------
  // Attachments (off unless the server enables them)
  // ---------------------------------------------------------------------------

  function renderAttachments() {
    el.attachmentPreview.hidden = !state.attachments.length;
    el.attachmentPreview.innerHTML = state.attachments.map((a, i) => `<span class="attachment-chip">${escapeHtml(a.name || a.fileName || 'File')}<button type="button" data-remove="${i}" aria-label="Remove">×</button></span>`).join('');
  }
  el.attachmentPreview.addEventListener('click', (event) => {
    const b = event.target.closest('[data-remove]');
    if (!b) return;
    state.attachments.splice(Number(b.dataset.remove), 1);
    renderAttachments();
  });
  el.uploadBtn.addEventListener('click', () => el.fileUpload.click());
  el.fileUpload.addEventListener('change', async () => {
    const files = [...el.fileUpload.files];
    el.fileUpload.value = '';
    if (!files.length) return;
    const form = new FormData();
    files.forEach((f) => form.append('files', f));
    try {
      toast('Reading the file…');
      const res = await fetch(`${API}/api/attachments/upload`, { method: 'POST', body: form });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Upload failed');
      state.attachments.push(...(data.attachments || data.files || []));
      renderAttachments();
    } catch (error) { toast(error.message); }
  });

  // ---------------------------------------------------------------------------
  // Keyboard, routing, start-up
  // ---------------------------------------------------------------------------

  document.addEventListener('keydown', (event) => {
    const mod = event.ctrlKey || event.metaKey;
    if (event.key === 'Escape') {
      if (!el.menu.hidden) { closeMenu(); return; }
      if (!el.panel.hidden) { closePanel(); return; }
      if (isMobile() && document.documentElement.classList.contains('sidebar-open')) toggleSidebar(false);
    }
    if (mod && event.shiftKey && (event.key === 'O' || event.key === 'o')) { event.preventDefault(); newChat(); }
    if (mod && !event.shiftKey && (event.key === 'b' || event.key === 'B')) { event.preventDefault(); toggleSidebar(); }
  });

  function chatIdFromHash() {
    const m = location.hash.match(/^#c=([^&]+)/);
    return m ? decodeURIComponent(m[1]) : null;
  }
  window.addEventListener('hashchange', () => {
    const id = chatIdFromHash();
    if (id && (!state.current || state.current.session_id !== id)) openChat(id);
  });

  // Other people's chats appear without a reload.
  document.addEventListener('visibilitychange', () => { if (!document.hidden) loadWorkspace(); });
  setInterval(() => { if (!document.hidden) loadWorkspace(); }, 60000);

  async function start() {
    try {
      state.config = await api('/api/app-config');
    } catch (_) {
      state.config = { attachments_enabled: false, example_questions: [] };
    }
    el.uploadBtn.hidden = !state.config.attachments_enabled;
    renderExamples();
    await loadWorkspace();
    const id = chatIdFromHash();
    if (id) await openChat(id);
    else setHasChat(false);
    autosize();
    if (!isMobile()) el.input.focus();
  }
  start();
})();
