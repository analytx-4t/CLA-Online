/**
 * chatStore.js
 *
 * The chat workspace. CLA Online has no sign-in, so every visitor works in one shared
 * workspace: every chat is saved in MongoDB on the server and anyone with the link can open,
 * continue, rename, file or delete any chat. Nothing about a chat lives only in the browser,
 * so redeploying the app or clearing a browser loses nothing.
 *
 * Collections
 *   chat_sessions  { session_id, title, title_source, project_id, created_at, updated_at,
 *                    last_message_at, message_count, preview }
 *   chat_messages  { message_id, session_id, role, content, metadata, created_at, sequence_number }
 *   chat_projects  { project_id, name, created_at, updated_at }
 */

const { randomUUID } = require('crypto');

const WORKSPACE_USER = 'shared-workspace';
const MAX_TITLE_LENGTH = 80;
const MAX_PROJECT_NAME = 60;
const HISTORY_MESSAGES = 12;

function nowIso() {
  return new Date().toISOString();
}

function cleanText(value, max) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

const COMMON_WORDS = new Set('the and for are was were with that this from have has had not but can could may shall will would should what when where which who whom how why under into upon any all also about does did been being its their there then than such company companies act section law legal india indian please tell explain'.split(' '));
/** The words of a text that say what it is about. */
function contentWords(text) {
  return new Set((String(text || '').toLowerCase().match(/[a-z]{3,}|\d{2,4}/g) || []).filter((w) => !COMMON_WORDS.has(w)).map((w) => w.replace(/(?:ies|es|s)$/, '')));
}

function newSessionId() {
  return `c-${randomUUID()}`;
}

function isValidId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_.:-]{3,80}$/.test(id);
}

// A placeholder title from the question itself, used until the model's title arrives.
function provisionalTitle(question) {
  const text = cleanText(question, 200).replace(/[?.!]+$/, '');
  if (text.length <= 60) return text || 'New chat';
  const cut = text.slice(0, 60);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), 40))}…`;
}

function sessionView(s) {
  if (!s) return null;
  return {
    session_id: s.session_id,
    title: s.title || 'New chat',
    title_source: s.title_source || 'auto',
    project_id: s.project_id || null,
    created_at: s.created_at,
    updated_at: s.updated_at,
    last_message_at: s.last_message_at || s.updated_at || s.created_at,
    message_count: s.message_count || 0,
    preview: s.preview || '',
  };
}

function messageView(m) {
  return {
    message_id: m.message_id || String(m._id),
    session_id: m.session_id,
    role: m.role,
    content: m.content || '',
    metadata: m.metadata || {},
    created_at: m.created_at,
    sequence_number: m.sequence_number || 0,
  };
}

function createChatStore(db, { generateTitle = null } = {}) {
  const sessions = db.collection('chat_sessions');
  const messages = db.collection('chat_messages');
  const projects = db.collection('chat_projects');

  async function ensureIndexes() {
    await Promise.allSettled([
      sessions.createIndex({ session_id: 1 }, { name: 'session_id_lookup' }),
      sessions.createIndex({ last_message_at: -1 }, { name: 'workspace_recent' }),
      sessions.createIndex({ project_id: 1, last_message_at: -1 }, { name: 'project_recent' }),
      messages.createIndex({ session_id: 1, sequence_number: 1, created_at: 1 }, { name: 'session_messages' }),
      messages.createIndex({ message_id: 1 }, { name: 'message_id_lookup' }),
      projects.createIndex({ project_id: 1 }, { unique: true, name: 'project_id_unique' }),
    ]);
  }

  async function getSession(sessionId) {
    if (!isValidId(sessionId)) return null;
    return sessions.findOne({ session_id: sessionId });
  }

  async function listSessions({ limit = 500 } = {}) {
    const docs = await sessions
      .find({ $or: [{ message_count: { $gt: 0 } }, { title_source: 'user' }] })
      .sort({ last_message_at: -1, updated_at: -1 })
      .limit(Math.min(Math.max(Number(limit) || 500, 1), 1000))
      .toArray();
    return docs.map(sessionView);
  }

  async function createSession({ sessionId, title, projectId } = {}) {
    const id = isValidId(sessionId) ? sessionId : newSessionId();
    const now = nowIso();
    await sessions.updateOne(
      { session_id: id },
      {
        $setOnInsert: {
          session_id: id,
          user_id: WORKSPACE_USER,
          title: cleanText(title, MAX_TITLE_LENGTH) || 'New chat',
          title_source: title ? 'user' : 'auto',
          project_id: projectId || null,
          mode: 'chat',
          status: 'active',
          created_at: now,
          updated_at: now,
          last_message_at: now,
          message_count: 0,
          preview: '',
        },
      },
      { upsert: true }
    );
    return sessionView(await sessions.findOne({ session_id: id }));
  }

  async function updateSession(sessionId, { title, projectId } = {}) {
    const session = await getSession(sessionId);
    if (!session) return null;
    const set = { updated_at: nowIso() };
    if (typeof title === 'string' && cleanText(title, MAX_TITLE_LENGTH)) {
      set.title = cleanText(title, MAX_TITLE_LENGTH);
      set.title_source = 'user';
    }
    if (projectId !== undefined) {
      if (projectId && !(await projects.findOne({ project_id: projectId }))) {
        const error = new Error('Project not found.');
        error.statusCode = 404;
        throw error;
      }
      set.project_id = projectId || null;
    }
    await sessions.updateOne({ _id: session._id }, { $set: set });
    return sessionView(await sessions.findOne({ _id: session._id }));
  }

  async function deleteSession(sessionId) {
    const session = await getSession(sessionId);
    if (!session) return false;
    await messages.deleteMany({ session_id: session.session_id });
    await sessions.deleteOne({ _id: session._id });
    return true;
  }

  async function getMessages(sessionId) {
    const docs = await messages
      .find({ session_id: sessionId })
      .sort({ sequence_number: 1, created_at: 1 })
      .toArray();
    return docs.map(messageView);
  }

  // The last few turns before a new question, for the follow-up contextualizer.
  /**
   * The conversation an answer is written in: the first exchange of the chat (readers go back
   * to it) and the most recent turns.
   */
  async function recentHistory(sessionId) {
    if (!isValidId(sessionId)) return [];
    const usable = (m) => m.content && !(m.metadata && m.metadata.pending);
    const view = (m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.content).slice(0, 2500) });
    const recent = (await messages
      .find({ session_id: sessionId })
      .sort({ sequence_number: -1, created_at: -1 })
      .limit(HISTORY_MESSAGES)
      .toArray()).reverse().filter(usable);
    const first = (await messages
      .find({ session_id: sessionId })
      .sort({ sequence_number: 1, created_at: 1 })
      .limit(2)
      .toArray()).filter(usable);
    const key = (m) => m.message_id || String(m._id);
    const seen = new Set(recent.map(key));
    const opening = first.filter((m) => !seen.has(key(m)));
    return [...opening, ...recent].map(view);
  }

  /** Every question asked in the chat, oldest first (for reading a follow-up). */
  async function questionsOf(sessionId) {
    if (!isValidId(sessionId)) return [];
    const docs = await messages
      .find({ session_id: sessionId, role: 'user' })
      .sort({ sequence_number: 1, created_at: 1 })
      .project({ content: 1 })
      .limit(60)
      .toArray();
    return docs.map((m) => String(m.content || '').trim()).filter(Boolean);
  }

  /**
   * What the other chats of the same project hold, for a new question in one of them: the
   * questions asked there (newest chats first) and the exchanges closest to this question.
   */
  // What an earlier answer came to, in a few lines: the opening of its Summary.
  function gistOf(answer) {
    const text = String(answer || '');
    const summary = text.match(/^##\s*(?:Summary|Overview)\s*\n([\s\S]*?)(?=\n##\s|$(?![\s\S]))/m);
    return (summary ? summary[1] : text).replace(/\[\d{1,2}\]/g, '').replace(/[*_=#]+/g, '').replace(/\s+/g, ' ').trim().slice(0, 450);
  }

  async function projectContext(projectId, { exceptSession = null, question = '', maxChats = 25, maxExchanges = 4 } = {}) {
    if (!isValidId(projectId)) return null;
    const project = await projects.findOne({ project_id: projectId });
    if (!project) return null;
    const chats = (await sessions.find({ project_id: projectId }).sort({ last_message_at: -1 }).limit(maxChats + 1).toArray())
      .filter((s) => s.session_id !== exceptSession)
      .slice(0, maxChats);
    if (!chats.length) return null;
    const titles = new Map(chats.map((s, i) => [s.session_id, { title: s.title || 'Chat', order: i }]));
    const docs = await messages
      .find({ session_id: { $in: [...titles.keys()] } })
      .sort({ session_id: 1, sequence_number: 1, created_at: 1 })
      .project({ session_id: 1, role: 1, content: 1, 'metadata.error': 1, 'metadata.no_answer': 1 })
      .limit(600)
      .toArray();
    const exchanges = [];
    docs.forEach((m, i) => {
      if (m.role !== 'user' || !String(m.content || '').trim()) return;
      const next = docs[i + 1];
      const answered = next && next.session_id === m.session_id && next.role === 'assistant' && !(next.metadata && (next.metadata.error || next.metadata.no_answer));
      exchanges.push({ ...titles.get(m.session_id), at: i, question: String(m.content).trim(), answer: answered ? String(next.content || '') : '' });
    });
    if (!exchanges.length) return null;
    const wanted = contentWords(question);
    const shared = (text) => { let n = 0; for (const w of contentWords(text)) if (wanted.has(w)) n += 1; return n; };
    const ranked = exchanges
      .filter((e) => e.answer)
      .map((e) => ({ ...e, score: shared(`${e.question} ${e.title}`) * 2 + Math.min(shared(e.answer.slice(0, 2500)), 6) }))
      .sort((a, b) => b.score - a.score || a.order - b.order || b.at - a.at);
    return {
      name: project.name,
      questions: [...exchanges].sort((a, b) => a.order - b.order || a.at - b.at).slice(0, 40).map(({ title, question: q, answer }) => ({ chat: title, question: q.slice(0, 300), gist: gistOf(answer) })),
      exchanges: ranked.slice(0, maxExchanges).map(({ title, question: q, answer }) => ({ chat: title, question: q.slice(0, 600), answer: answer.slice(0, 2500) })),
    };
  }

  async function nextSequence(sessionId) {
    const last = await messages.find({ session_id: sessionId }).sort({ sequence_number: -1 }).limit(1).toArray();
    return (last[0] && Number(last[0].sequence_number)) ? Number(last[0].sequence_number) + 1 : 1;
  }

  async function refreshSessionStats(sessionId, { preview } = {}) {
    const count = await messages.countDocuments({ session_id: sessionId });
    const set = { message_count: count, updated_at: nowIso(), last_message_at: nowIso() };
    if (preview !== undefined) set.preview = cleanText(preview, 160);
    await sessions.updateOne({ session_id: sessionId }, { $set: set });
  }

  /**
   * Saves the question as soon as it is asked, so it is in the chat even if the reader
   * reloads before the answer arrives. Creates the chat on its first question.
   */
  async function saveQuestion({ sessionId, question, projectId = null, requestId = null }) {
    const id = isValidId(sessionId) ? sessionId : newSessionId();
    const existing = await sessions.findOne({ session_id: id });
    if (!existing) {
      await createSession({ sessionId: id, projectId });
      await sessions.updateOne({ session_id: id }, { $set: { title: provisionalTitle(question) } });
    }
    const message = {
      message_id: randomUUID(),
      session_id: id,
      user_id: WORKSPACE_USER,
      role: 'user',
      content: String(question || ''),
      metadata: { request_id: requestId },
      created_at: nowIso(),
      sequence_number: await nextSequence(id),
    };
    await messages.insertOne(message);
    await refreshSessionStats(id, { preview: question });
    return { sessionId: id, message: messageView(message), isFirstQuestion: !existing || !existing.message_count };
  }

  async function saveAnswer({ sessionId, content, metadata = {} }) {
    // A chat deleted while its answer was being prepared keeps nothing.
    if (!(await getSession(sessionId))) return null;
    const message = {
      message_id: randomUUID(),
      session_id: sessionId,
      user_id: WORKSPACE_USER,
      role: 'assistant',
      content: String(content || ''),
      metadata,
      created_at: nowIso(),
      sequence_number: await nextSequence(sessionId),
    };
    await messages.insertOne(message);
    await refreshSessionStats(sessionId);
    return messageView(message);
  }

  // Gives the chat a descriptive title after its first answer, unless someone renamed it.
  async function titleAfterFirstAnswer(sessionId, question, answer) {
    if (!generateTitle) return null;
    const session = await getSession(sessionId);
    if (!session || session.title_source === 'user') return null;
    const title = cleanText(await generateTitle(question, answer), MAX_TITLE_LENGTH);
    if (!title) return null;
    await sessions.updateOne({ _id: session._id, title_source: { $ne: 'user' } }, { $set: { title, title_source: 'auto' } });
    return title;
  }

  /**
   * Removes a message and everything after it, for "edit and resend" (from a question) and
   * "regenerate" (from an answer).
   */
  async function truncateFrom(sessionId, messageId) {
    const session = await getSession(sessionId);
    if (!session) return null;
    const target = await messages.findOne({ session_id: sessionId, message_id: messageId });
    if (!target) return null;
    const result = await messages.deleteMany({
      session_id: sessionId,
      $or: [
        { sequence_number: { $gt: target.sequence_number } },
        { _id: target._id },
      ],
    });
    await refreshSessionStats(sessionId);
    return { removed: result.deletedCount };
  }

  async function getMessage(messageId) {
    if (!isValidId(messageId)) return null;
    const doc = await messages.findOne({ message_id: messageId });
    return doc ? messageView(doc) : null;
  }

  async function questionBefore(message) {
    const docs = await messages
      .find({ session_id: message.session_id, role: 'user', sequence_number: { $lt: message.sequence_number } })
      .sort({ sequence_number: -1 })
      .limit(1)
      .toArray();
    return docs[0] ? docs[0].content : '';
  }

  async function setFeedback(messageId, { rating = null, comment = '', categories = [] } = {}) {
    if (!isValidId(messageId)) return false;
    const value = rating === 'up' || rating === 'down' ? rating : null;
    const text = cleanText(comment, 4000);
    const cats = Array.isArray(categories) ? categories.map((c) => cleanText(c, 40)).filter(Boolean).slice(0, 8) : [];
    // A detailed comment is kept even without a thumbs rating.
    const keep = value || text || cats.length;
    const result = await messages.updateOne(
      { message_id: messageId, role: 'assistant' },
      { $set: { 'metadata.feedback': keep ? { rating: value, comment: text, categories: cats, detailed: Boolean(text || cats.length), at: nowIso() } : null } }
    );
    return result.matchedCount > 0;
  }

  async function search(query) {
    const text = cleanText(query, 100);
    if (!text) return [];
    const regex = new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const [byTitle, byContent] = await Promise.all([
      sessions.find({ title: regex }).limit(50).toArray(),
      messages.find({ content: regex }).project({ session_id: 1 }).limit(200).toArray(),
    ]);
    const ids = new Set([...byTitle.map((s) => s.session_id), ...byContent.map((m) => m.session_id)]);
    const docs = await sessions.find({ session_id: { $in: [...ids] } }).sort({ last_message_at: -1 }).limit(50).toArray();
    return docs.map(sessionView);
  }

  // ---- Projects ----------------------------------------------------------

  async function listProjects() {
    const docs = await projects.find({}).sort({ name: 1 }).toArray();
    return docs.map((p) => ({ project_id: p.project_id, name: p.name, created_at: p.created_at, updated_at: p.updated_at }));
  }

  async function createProject(name) {
    const clean = cleanText(name, MAX_PROJECT_NAME);
    if (!clean) {
      const error = new Error('A project needs a name.');
      error.statusCode = 400;
      throw error;
    }
    const doc = { project_id: `p-${randomUUID()}`, name: clean, created_at: nowIso(), updated_at: nowIso() };
    await projects.insertOne(doc);
    return { project_id: doc.project_id, name: doc.name, created_at: doc.created_at, updated_at: doc.updated_at };
  }

  async function renameProject(projectId, name) {
    const clean = cleanText(name, MAX_PROJECT_NAME);
    if (!clean) return null;
    const result = await projects.updateOne({ project_id: projectId }, { $set: { name: clean, updated_at: nowIso() } });
    return result.matchedCount ? { project_id: projectId, name: clean } : null;
  }

  // Deleting a project keeps its chats: they move back to the general list.
  async function deleteProject(projectId) {
    const result = await projects.deleteOne({ project_id: projectId });
    if (!result.deletedCount) return false;
    await sessions.updateMany({ project_id: projectId }, { $set: { project_id: null } });
    return true;
  }

  return {
    ensureIndexes,
    getSession,
    listSessions,
    createSession,
    updateSession,
    deleteSession,
    getMessages,
    getMessage,
    questionBefore,
    recentHistory,
    questionsOf,
    projectContext,
    saveQuestion,
    saveAnswer,
    titleAfterFirstAnswer,
    truncateFrom,
    setFeedback,
    search,
    listProjects,
    createProject,
    renameProject,
    deleteProject,
    sessionView,
  };
}

module.exports = { createChatStore, provisionalTitle, isValidId, newSessionId, WORKSPACE_USER };
