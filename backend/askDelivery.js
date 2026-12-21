/**
 * askDelivery.js
 *
 * Everything around the answer pipeline of POST /api/ask that the reader feels:
 *   - streaming: with { stream: true } the reply is a Server-Sent Events stream of
 *       meta     { session_id, user_message }          as soon as the question is saved
 *       progress { stage, message, notes }              while the research runs (notes: status lines
 *                                                       about the question, see progressNotes.js)
 *       delta    { text } / { reset: true }             the answer as it is written
 *       final    { ...the JSON body the endpoint has always returned, plus ids }
 *       title    { session_id, title }                  the chat's descriptive title
 *   - saving: the question is saved to the shared workspace when it is asked, the answer when
 *     it is ready, so a chat survives reloads, redeploys and other browsers;
 *   - caching: a standalone question asked again within a few days is answered from the
 *     answer cache instead of re-running the research (cleared after every database sync);
 *   - the "no authority" reply is turned into one that says what was searched and offers a
 *     clickable, rephrased question.
 *
 * The pipeline itself is unchanged: it still ends every path with setJsonHeaders + res.end
 * (JSON). This module wraps `res` so that final body can be post-processed and delivered.
 */

const { isNoAnswer } = require('./citations');
const { buildNoAnswerReply } = require('./noAnswer');

const CACHE_COLLECTION = 'answer_cache';
const CACHE_TTL_MS = Number(process.env.ANSWER_CACHE_TTL_HOURS || 72) * 3600 * 1000;
const CACHE_ENABLED = String(process.env.ANSWER_CACHE_ENABLED || 'true').toLowerCase() !== 'false';
const HEARTBEAT_MS = 15000;
const TITLE_WAIT_MS = 8000;

// Progress listeners by request id, fed by updateRequestProgress() in index.js.
const progressListeners = new Map();

// Questions being answered now, by chat: a reader who left the chat, reloaded or opened it on
// another device sees that the answer is on its way.
const running = new Map();
function runningAsks(sessionId = null) {
  const all = [...running.values()];
  return sessionId ? all.filter((a) => a.session_id === sessionId) : all;
}

function notifyProgress(requestId, state) {
  const listener = requestId && progressListeners.get(requestId);
  if (listener) {
    try { listener(state); } catch (_) { /* a closed stream is not an error */ }
  }
}

function cacheKey(question) {
  return String(question || '')
    .toLowerCase()
    .replace(/[“”"'‘’`]/g, '')
    .replace(/[?.!,;:]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function ensureCacheIndexes(db) {
  const cache = db.collection(CACHE_COLLECTION);
  await Promise.allSettled([
    cache.createIndex({ key: 1 }, { unique: true, name: 'answer_cache_key' }),
    cache.createIndex({ expires_at: 1 }, { expireAfterSeconds: 0, name: 'answer_cache_ttl' }),
  ]);
}

async function clearAnswerCache(db) {
  const result = await db.collection(CACHE_COLLECTION).deleteMany({});
  return result.deletedCount;
}

async function readCache(db, question) {
  if (!CACHE_ENABLED) return null;
  const hit = await db.collection(CACHE_COLLECTION).findOne({ key: cacheKey(question), expires_at: { $gt: new Date() } });
  return hit ? hit.body : null;
}

async function writeCache(db, question, body) {
  if (!CACHE_ENABLED) return;
  const compact = {
    answer: body.answer,
    sources: body.sources || [],
    suggestions: body.suggestions || [],
    follow_up_questions: body.follow_up_questions || body.suggestions || [],
    citationFormat: body.citationFormat || 'numbered',
  };
  await db.collection(CACHE_COLLECTION).updateOne(
    { key: cacheKey(question) },
    { $set: { key: cacheKey(question), question, body: compact, created_at: new Date(), expires_at: new Date(Date.now() + CACHE_TTL_MS) } },
    { upsert: true }
  );
}

function sseWriter(res) {
  let open = true;
  res.on('close', () => { open = false; });
  return {
    get open() { return open && !res.writableEnded && !res.destroyed; },
    send(event, data) {
      if (!this.open) return;
      try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch (_) { open = false; }
    },
    comment(text) {
      if (!this.open) return;
      try { res.write(`: ${text}\n\n`); } catch (_) { open = false; }
    },
  };
}

/**
 * @param {Object} deps
 * @param {Object} deps.db
 * @param {Object} deps.chatStore      chatStore.js instance
 * @param {Function} deps.generateFlash quick LLM call for the rephrased question
 */
function createAskDelivery({ db, chatStore, generateFlash }) {
  /**
   * Runs the pipeline for one request. `runPipeline()` is the existing /api/ask handler.
   */
  async function deliver(req, res, payload, runPipeline) {
    const startedAt = Date.now();
    const stream = payload && payload.stream === true;
    const fromChat = payload && payload.source !== 'golden_dataset';
    const question = String((payload && payload.question) || '').trim();
    const persist = Boolean(fromChat && question && (payload.session_id || payload.persist === true));
    const requestId = payload.requestId || payload.request_id || `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    payload.requestId = requestId;

    let sessionId = payload.session_id || null;
    let userMessage = null;
    let isFirstQuestion = false;
    let historyLength = Array.isArray(payload.history) ? payload.history.length : 0;

    if (persist) {
      try {
        if (!historyLength) {
          const [history, questions] = await Promise.all([
            chatStore.recentHistory(sessionId),
            typeof chatStore.questionsOf === 'function' ? chatStore.questionsOf(sessionId) : Promise.resolve([]),
          ]);
          payload.history = history;
          payload.earlier_questions = questions;
          historyLength = history.length;
        }
        const saved = await chatStore.saveQuestion({ sessionId, question, projectId: payload.project_id || null, requestId });
        sessionId = saved.sessionId;
        userMessage = saved.message;
        isFirstQuestion = saved.isFirstQuestion;
        payload.session_id = sessionId;
        // The chats of a project share their context.
        const session = typeof chatStore.projectContext === 'function' ? await chatStore.getSession(sessionId) : null;
        if (session && session.project_id) {
          payload.project_context = await chatStore.projectContext(session.project_id, { exceptSession: sessionId, question });
        }
      } catch (error) {
        console.error('[Chat] Could not save the question:', error?.message || error);
      }
    }

    if (persist && userMessage) {
      running.set(requestId, { session_id: sessionId, request_id: requestId, user_message_id: userMessage.message_id, started_at: new Date(startedAt).toISOString() });
    }

    const cacheable = fromChat && question && !historyLength && !payload.project_context && !(Array.isArray(payload.attachments) && payload.attachments.length) && payload.no_cache !== true;

    const realWriteHead = res.writeHead.bind(res);
    const realEnd = res.end.bind(res);
    let sse = null;
    let heartbeat = null;

    if (stream) {
      realWriteHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        'Access-Control-Allow-Origin': '*',
      });
      sse = sseWriter(res);
      sse.send('meta', { session_id: sessionId, request_id: requestId, user_message: userMessage });
      heartbeat = setInterval(() => sse.comment('keep-alive'), HEARTBEAT_MS);
      progressListeners.set(requestId, (state) => sse.send('progress', { stage: state.currentStage, stageIndex: state.stageIndex, message: state.message, notes: state.notes || [] }));
      req.onAnswerDelta = (text) => {
        if (text === null) sse.send('delta', { reset: true });
        else if (text) sse.send('delta', { text });
      };
    }

    let status = 200;
    let finished = false;
    const finish = async (bodyText) => {
      if (finished) return;
      finished = true;
      let body;
      try { body = JSON.parse(bodyText || '{}'); } catch (_) { body = { error: 'Unexpected response.' }; }
      const ok = status >= 200 && status < 300 && typeof body.answer === 'string';
      let titlePromise = null;

      try {
        if (ok && isNoAnswer(body.answer) && body.answer.length < 600 && !body.guardrail) {
          const reply = await buildNoAnswerReply({
            question: req.askMeta?.standaloneQuestion || question,
            generate: generateFlash,
            instruments: req.askMeta?.instruments || [],
          });
          body.answer = reply.answer;
          body.no_answer = reply.no_answer;
          body.sources = [];
          body.suggestions = reply.no_answer.suggestion ? [reply.no_answer.suggestion] : [];
          body.follow_up_questions = body.suggestions;
        }
        body.timing_ms = Date.now() - startedAt;

        if (persist && sessionId) {
          if (ok) {
            const assistant = await chatStore.saveAnswer({
              sessionId,
              content: body.answer,
              metadata: {
                sources: body.sources || [],
                suggestions: body.follow_up_questions || body.suggestions || [],
                no_answer: body.no_answer || null,
                guardrail: body.guardrail || null,
                cached: Boolean(body.cached),
                request_id: requestId,
                timing_ms: body.timing_ms,
                // How the question was researched (for the feedback trace in the admin panel).
                trace: {
                  standalone_question: req.askMeta?.standaloneQuestion || null,
                  is_follow_up: Boolean(req.askMeta?.isFollowUp),
                  follow_up_type: req.askMeta?.followUpType || null,
                },
              },
            });
            body.message_id = assistant && assistant.message_id;
            if (isFirstQuestion) titlePromise = chatStore.titleAfterFirstAnswer(sessionId, question, body.answer).catch(() => null);
          } else {
            const assistant = await chatStore.saveAnswer({
              sessionId,
              content: 'Sorry, something went wrong while researching this question. Please try again.',
              metadata: { error: true, request_id: requestId },
            });
            body.message_id = assistant && assistant.message_id;
          }
          body.session_id = sessionId;
          body.user_message_id = userMessage && userMessage.message_id;
        }

        if (ok && cacheable && !body.cached && !body.no_answer && !body.guardrail && Array.isArray(body.sources) && body.sources.length) {
          writeCache(db, question, body).catch((error) => console.warn('[Answer cache] Write failed:', error?.message || error));
        }
      } catch (error) {
        console.error('[Ask delivery] Post-processing failed:', error?.message || error);
      }
      running.delete(requestId);

      if (stream) {
        progressListeners.delete(requestId);
        clearInterval(heartbeat);
        sse.send(ok ? 'final' : 'error', { status, ...body });
        if (titlePromise) {
          const title = await Promise.race([titlePromise, new Promise((r) => setTimeout(() => r(null), TITLE_WAIT_MS))]);
          if (title) sse.send('title', { session_id: sessionId, title });
        }
        if (!res.writableEnded && !res.destroyed) realEnd();
      } else if (!res.writableEnded && !res.destroyed) {
        realEnd(JSON.stringify(body));
      }
    };

    res.writeHead = (code, ...rest) => {
      status = code;
      if (!stream && !res.headersSent) realWriteHead(code, ...rest);
      return res;
    };
    res.end = (chunk) => {
      finish(typeof chunk === 'string' ? chunk : (chunk ? chunk.toString() : '')).catch((error) => {
        console.error('[Ask delivery] Could not deliver the answer:', error);
        try { if (!res.writableEnded) realEnd(); } catch (_) { /* ignore */ }
      });
      return res;
    };

    if (cacheable) {
      try {
        const cached = await readCache(db, question);
        if (cached) {
          console.log(`[Answer cache] Hit for "${question.slice(0, 80)}"`);
          status = 200;
          await finish(JSON.stringify({ ...cached, question, cached: true, requestId }));
          return;
        }
      } catch (error) {
        console.warn('[Answer cache] Read failed:', error?.message || error);
      }
    }

    try {
      await runPipeline();
    } finally {
      if (!finished) {
        // The pipeline returned without answering: report it rather than leave the reader waiting.
        status = 500;
        await finish(JSON.stringify({ error: 'The answer could not be completed.' }));
      }
      progressListeners.delete(requestId);
      running.delete(requestId);
      clearInterval(heartbeat);
    }
  }

  return { deliver };
}

module.exports = { runningAsks, createAskDelivery, notifyProgress, clearAnswerCache, ensureCacheIndexes, cacheKey, progressListeners };
