/**
 * feedbackLearning.js
 *
 * Detailed feedback on an answer, and what the system learns from it, FOR THE ADMIN PANEL ONLY.
 *
 * When a reader sends feedback on an answer (the feedback button, or a thumbs down with a
 * comment), a record goes to the `user_feedback` collection (the admin "Feedback Logs" page)
 * with everything that made the answer:
 *
 *   - the question, the question as researched (a follow-up rewritten to stand alone), whether it
 *     was a follow-up and the question before it;
 *   - the query expansion (expanded query, keywords, governing instrument);
 *   - the retrieval: candidates found, the reranked passages with their scores, what the
 *     selection kept and dropped;
 *   - the Reasoning Agent's further searches;
 *   - the answer and the sources it cited.
 *
 * A model then reads the feedback against that trace and writes the learning: at which stage
 * the answer went wrong (understanding, follow-up handling, retrieval, reranking, selection,
 * currency, writing, citation, presentation), why, which sources were missing, and the fix to
 * consider. The learning is stored with the record and shown in the admin panel. It is NEVER
 * read by the answer pipeline: feedback does not change any answer by itself.
 */

const { ObjectId } = require('mongodb');

const COLLECTION = 'user_feedback';
const CATEGORIES = {
  missing_source: 'A book, case law, circular or other source is missing',
  wrong_source: 'A cited source is wrong or does not support the point',
  outdated: 'Outdated law or a missed amendment',
  incomplete: 'Incomplete, or does not answer the question',
  incorrect: 'The legal conclusion is wrong',
  follow_up: 'Did not follow on from the earlier question',
  formatting: 'Formatting or presentation',
  other: 'Something else',
};
const STAGES = ['query_understanding', 'follow_up_handling', 'retrieval', 'reranking', 'source_selection', 'currency', 'answer_writing', 'citation', 'presentation', 'none'];
const ANALYSIS_TIMEOUT_MS = 90000;

const ANALYSIS_PROMPT = `You review feedback that a lawyer gave on an answer from CLA Online, a legal research assistant for Indian corporate law (retrieval over Acts, Rules, Regulations, notifications, circulars, case law, commentary, procedure notes, articles, expert queries and the CLA books, followed by an answer-writing agent).

You get the feedback and the full trace of how the answer was made. Work out, from the trace, why the answer drew this feedback. Be concrete: name the passage, the score, the search or the step. Do not speculate beyond the trace; where the trace cannot tell, say so.

The pipeline stages are:
- query_understanding: the question was misread or the expansion named the wrong instrument or provision.
- follow_up_handling: a follow-up question was rewritten wrongly or lost the earlier context.
- retrieval: the right source was never among the candidates (wrong search, wrong table, or not in the database).
- reranking: the right source was retrieved but scored too low and fell below others.
- source_selection: it was ranked but dropped by the selection (caps per source type, currency, unverified title, book unavailable).
- currency: an outdated text or a superseded instrument was used, or a later amendment was missed.
- answer_writing: the sources were there but the answer misread, left out or misstated them.
- citation: a statement cites the wrong source, or a source is cited for something it does not say.
- presentation: formatting, layout or wording of the answer or the source view.
- none: the feedback is not about a fault (praise, a question, a request).

Reply with JSON only, no prose and no code fence:
{"summary":"one or two sentences: what went wrong and why",
 "failure_stage":"one of the stages above",
 "root_cause":"the cause, citing the trace",
 "evidence":["short facts from the trace that show it"],
 "missing_sources":["sources the reader expected that the answer lacked, as named by the reader or evident from the trace"],
 "suggested_fix":"what to change in the system (prompt, retrieval, ranking, data, UI), for the team to consider",
 "affected_components":["e.g. query expansion, Pinecone retrieval, Cohere reranker, authority ranking, reasoning agent prompt, citation verifier, source panel"],
 "severity":"low | medium | high",
 "reader_is_right":true}`;

function clip(text, max) {
  const s = String(text == null ? '' : text);
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function stepOf(serverLogs, n) {
  return (Array.isArray(serverLogs) ? serverLogs : []).find((s) => s && s.step === n && s.details) || null;
}

/** The trace of one answer: what the admin panel shows and what the analysis reads. */
async function buildTrace({ db, chatStore, message }) {
  const meta = message.metadata || {};
  const question = await chatStore.questionBefore(message).catch(() => '');
  // The question asked before this one, to judge follow-up handling.
  let previousQuestion = '';
  try {
    const earlier = await db.collection('chat_messages')
      .find({ session_id: message.session_id, role: 'user', sequence_number: { $lt: message.sequence_number } })
      .sort({ sequence_number: -1 }).limit(2).toArray();
    previousQuestion = earlier[1] ? earlier[1].content : '';
  } catch (_) { /* optional */ }

  let evaluation = null;
  if (meta.request_id) {
    evaluation = await db.collection('evaluation_results').findOne(
      { requestId: meta.request_id },
      { projection: { serverLogs: 1, retrievedChunks: 1, similarityScores: 1, provider: 1, model: 1, timestamp: 1, retrievalTime: 1 } },
    ).catch(() => null);
  }
  const logs = evaluation ? evaluation.serverLogs : [];
  const expansion = stepOf(logs, 2);
  const retrieval = stepOf(logs, 3);
  const reasoning = (Array.isArray(logs) ? logs : []).find((s) => s && /Reasoning/i.test(String(s.agent || '')) && s.details) || null;
  const trace = meta.trace || {};

  return {
    question,
    standalone_question: trace.standalone_question || null,
    is_follow_up: Boolean(trace.is_follow_up),
    follow_up_type: trace.follow_up_type || null,
    previous_question: previousQuestion || null,
    answer: message.content || '',
    cited_sources: (Array.isArray(meta.sources) ? meta.sources : []).map((s) => ({
      number: s.number,
      title: s.title,
      type: s.type_label || (s.is_book ? 'Book' : s.source_table),
      source_table: s.source_table || null,
      record_id: s.record_id == null ? null : String(s.record_id),
      page: s.is_book ? (s.page_label || s.page_number || null) : null,
      excerpt: clip((Array.isArray(s.passages) && s.passages[0] && (s.passages[0].excerpt || s.passages[0].text)) || s.excerpt || '', 400),
    })),
    expansion: expansion ? {
      expanded_query: clip(expansion.details.expandedQuery, 1500),
      keywords: expansion.details.keywords || [],
      filters: expansion.details.suggestedFilters || null,
    } : null,
    retrieval: retrieval ? {
      query: clip(retrieval.details.retrievalQuery, 1500),
      candidates_found: retrieval.details.candidatesFound ?? null,
      kept: retrieval.details.topRerankedCount ?? null,
      reranked: (retrieval.details.topSourcesPreview || []).slice(0, 30),
    } : null,
    reasoning: reasoning ? {
      model: reasoning.model || null,
      summary: reasoning.summary || null,
      searches: (reasoning.details.searches || []).slice(0, 30),
    } : null,
    answered_from_cache: Boolean(meta.cached),
    request_id: meta.request_id || null,
    timing_ms: meta.timing_ms || null,
  };
}

function traceText(trace) {
  const lines = [];
  lines.push(`QUESTION: ${trace.question}`);
  if (trace.is_follow_up) lines.push(`FOLLOW-UP (${trace.follow_up_type || 'follow_up'}) to: ${trace.previous_question || '(earlier question not found)'}`);
  if (trace.standalone_question && trace.standalone_question !== trace.question) lines.push(`RESEARCHED AS: ${trace.standalone_question}`);
  if (trace.answered_from_cache) lines.push('ANSWER CAME FROM THE ANSWER CACHE (an earlier identical question).');
  if (trace.expansion) {
    lines.push(`EXPANDED QUERY: ${trace.expansion.expanded_query}`);
    if (trace.expansion.keywords.length) lines.push(`KEYWORDS: ${trace.expansion.keywords.join('; ')}`);
  }
  if (trace.retrieval) {
    lines.push(`RETRIEVAL: ${trace.retrieval.candidates_found} candidates, ${trace.retrieval.kept} kept for the answer. Ranked passages (rank. table | title | sections | score):`);
    for (const r of trace.retrieval.reranked) lines.push(`  ${r.rank}. ${r.table} | ${clip(r.title, 120)} | ${clip(r.sections, 60)} | ${r.score}`);
  } else {
    lines.push('RETRIEVAL: no trace recorded for this answer.');
  }
  if (trace.reasoning) {
    lines.push(`REASONING AGENT: ${trace.reasoning.summary || ''}`);
    for (const s of trace.reasoning.searches) lines.push(`  search: ${typeof s === 'string' ? s : JSON.stringify(s).slice(0, 300)}`);
  }
  lines.push('SOURCES CITED IN THE ANSWER:');
  for (const s of trace.cited_sources) lines.push(`  [${s.number}] ${s.type} | ${clip(s.title, 140)}${s.page ? ` | p. ${s.page}` : ''} | "${clip(s.excerpt, 200)}"`);
  lines.push(`ANSWER:\n${clip(trace.answer, 9000)}`);
  return lines.join('\n');
}

function parseLearning(raw) {
  const text = String(raw || '');
  const parsed = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
  const list = (v) => (Array.isArray(v) ? v.map((x) => clip(x, 400)).filter(Boolean).slice(0, 10) : []);
  return {
    summary: clip(parsed.summary, 800),
    failure_stage: STAGES.includes(parsed.failure_stage) ? parsed.failure_stage : 'none',
    root_cause: clip(parsed.root_cause, 1500),
    evidence: list(parsed.evidence),
    missing_sources: list(parsed.missing_sources),
    suggested_fix: clip(parsed.suggested_fix, 1500),
    affected_components: list(parsed.affected_components),
    severity: ['low', 'medium', 'high'].includes(parsed.severity) ? parsed.severity : 'medium',
    reader_is_right: parsed.reader_is_right !== false,
  };
}

function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error('timed out')), ms))]);
}

/** The learning for one feedback record; tries each model in turn. */
async function analyse({ feedback, trace, models }) {
  const content = `READER'S FEEDBACK\nRating: ${feedback.rating || 'none'}\nProblems ticked: ${(feedback.categories || []).map((c) => CATEGORIES[c] || c).join('; ') || 'none'}\nComment: ${feedback.comment || '(none)'}\n\nTRACE OF THE ANSWER\n${traceText(trace)}`;
  let lastError = null;
  for (const model of models) {
    try {
      const response = await withTimeout(model({
        systemPrompt: ANALYSIS_PROMPT,
        messages: [{ role: 'user', content }],
        temperature: 0.1,
        maxTokens: 3000,
      }), ANALYSIS_TIMEOUT_MS);
      return { ...parseLearning(response && response.content), model: (response && response.model) || null };
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error('No model available');
}

/**
 * Saves feedback on an answer and starts the analysis. Returns the feedback record's id.
 * @param {Object} input { db, chatStore, messageId, rating, comment, categories, models }
 */
async function recordAnswerFeedback({ db, chatStore, messageId, rating = null, comment = '', categories = [], models = [] }) {
  const message = await chatStore.getMessage(messageId);
  if (!message || message.role !== 'assistant') return null;
  const value = rating === 'up' || rating === 'down' ? rating : null;
  const cats = (Array.isArray(categories) ? categories : []).filter((c) => Object.prototype.hasOwnProperty.call(CATEGORIES, c)).slice(0, 8);
  const text = clip(String(comment || '').trim(), 4000);
  await chatStore.setFeedback(messageId, { rating: value, comment: text, categories: cats });

  const trace = await buildTrace({ db, chatStore, message });
  const now = new Date();
  const record = {
    origin: 'chat_answer',
    message_id: messageId,
    session_id: message.session_id,
    request_id: trace.request_id,
    rating: value,
    categories: cats,
    feedback: text,
    question: trace.question,
    answer: trace.answer,
    chunks: trace.cited_sources,
    trace,
    learning: null,
    learning_status: 'analysing',
    created_at: now,
    updated_at: now,
  };
  // One record per answer: sending again updates it.
  const collection = db.collection(COLLECTION);
  const saved = await collection.findOneAndUpdate(
    { origin: 'chat_answer', message_id: messageId },
    { $set: record },
    { upsert: true, returnDocument: 'after' },
  );
  const doc = saved && (saved.value || saved);
  const id = doc && doc._id;

  analyse({ feedback: { rating: value, comment: text, categories: cats }, trace, models })
    .then((learning) => collection.updateOne({ _id: id }, { $set: { learning, learning_status: 'analysed', analysed_at: new Date() } }))
    .catch((error) => {
      console.warn('[Feedback learning] Analysis failed:', error.message);
      return collection.updateOne({ _id: id }, { $set: { learning_status: 'failed', learning_error: clip(error.message, 300) } });
    });
  return id ? String(id) : null;
}

/** A fast model, then another provider: the models used when the caller gives none. */
function defaultModels() {
  const { getLLMProvider } = require('./llm/factory');
  const { settings } = require('./config');
  return [
    (request) => getLLMProvider('deepseek', settings.DEEPSEEK_FLASH_MODEL || 'deepseek-v4-flash').generate(request),
    (request) => getLLMProvider('openai', settings.OPENAI_MODEL || 'gpt-4.1-mini').generate(request),
  ];
}

/** Runs the analysis again for one record (admin panel). */
async function reanalyse({ db, id, models = defaultModels() }) {
  const collection = db.collection(COLLECTION);
  const doc = await collection.findOne({ _id: new ObjectId(String(id)) });
  if (!doc || !doc.trace) return false;
  await collection.updateOne({ _id: doc._id }, { $set: { learning_status: 'analysing' } });
  try {
    const learning = await analyse({ feedback: { rating: doc.rating, comment: doc.feedback, categories: doc.categories }, trace: doc.trace, models });
    await collection.updateOne({ _id: doc._id }, { $set: { learning, learning_status: 'analysed', analysed_at: new Date() } });
  } catch (error) {
    await collection.updateOne({ _id: doc._id }, { $set: { learning_status: 'failed', learning_error: clip(error.message, 300) } });
  }
  return true;
}

module.exports = { recordAnswerFeedback, reanalyse, defaultModels, buildTrace, traceText, parseLearning, CATEGORIES, STAGES, COLLECTION };
