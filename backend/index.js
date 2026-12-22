

require('dotenv').config();
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const { randomUUID, randomBytes } = require('crypto');
const { ObjectId } = require('mongodb');
const { connectDB, closeDB } = require('./mongoClient');
const { getProviderHealth, settings, getEmbeddingConfig } = require('./config');
const { getLLMProvider } = require('./llm/factory');
const {
  traceLLMGeneration,
  traceGuardrails,
  traceQueryExpansion,
  traceRetrieval,
  tracePromptConstruction,
  traceError,
} = require('./langsmith');
const { runFullEvaluation } = require('./llm/judge');
const { parseAnswerAndSuggestions, normalizeFollowUpQuestions } = require('./responseParser');
const { handleAttachmentUpload, buildAttachmentContextBlock } = require('./attachments');
const { createRequestContext } = require('./requestContext');
const { handleAdminRoutes } = require('./adminRoutes');
const { startDbSyncScheduler } = require('./dbSync/service');
const { getEvaluationToggle } = require('./settingsStore');
const { cohereRerank } = require('./cohereReranker');
const { buildContextBlock, finalizeAnswer, authorOf, normalizeAnswerStructure, chunksNeedingProvision, applyProvisionHints } = require('./citations');
const { projectBlock } = require('./contextualizer');
const { rankByAuthority, selectContext, kindsAskedFor, describeRequest, definedTermsAskedAbout, splitInstruments } = require('./legalAuthority');
const { verifyAnswer } = require('./answerVerifier');
const { runReasoningAgent, splitAtSources } = require('./reasoningAgent');
const { condenseIfLong } = require('./answerCondenser');
const { prepareCitation, renderCitationPage, renderCommentarySection, renderCitationNotFound, withFullText, wordsOf } = require('./citationPage');
const { commentarySection, withCommentaryText, withWholeCommentary } = require('./commentaryTexts');
// Tables whose complete text the source view reads from the CLA Online API when the index holds
// less of a record (case laws indexed from the headnote only). Legislation is whole in the index.
const FULL_TEXT_TABLES = new Set(['CaseLaws', 'Articles', 'Circular', 'Notifications', 'Query']);
const { extractSupportSpans } = require('./highlightSpans');
const { notesFromQuestion, notesFromPassages, provisionsIn } = require('./progressNotes');
const { reviewAssumptions } = require('./assumptionReview');
const assumptionModel = (request) => getLLMProvider('deepseek', settings.DEEPSEEK_FLASH_MODEL || 'deepseek-v4-flash').generate(request);
const { checkBookPdf, bookPdfUrl, sendLocalBook } = require('./bookPdf');
const { normalizeLegalQuery } = require('./legalQueryNormalizer');
const { Server } = require('socket.io');
const searchWorker = require('./pythonWorker');
const { createChatStore } = require('./chatStore');
const { createAskDelivery, notifyProgress, ensureCacheIndexes, clearAnswerCache } = require('./askDelivery');
const { handleWorkspaceRoutes } = require('./workspaceRoutes');
const { enforceAnswerFormat } = require('./answerFormat');
const { plainMarkers } = require('./answerPresentation');
const { detectCatalogueIntent, detectCaseNames, runCatalogue } = require('./catalogue');

let logfire;
const requestProgressStore = new Map();

async function getLogfire() {
  if (!logfire) {
    logfire = await import('@pydantic/logfire-node');
  }

  return logfire;
}

const PORT = process.env.PORT || 3000;

function getRequestPath(url) {
  return url.split('?')[0];
}

function getAuthenticatedUserId(req) {
  return req.headers['x-user-id'] || req.headers['x-auth-user-id'] || 'unknown-user';
}

function setJsonHeaders(res, statusCode) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, x-user-id, x-auth-user-id',
  });
}

function getProgressStageMeta(stageIndex) {
  const mapping = {
    0: { currentStage: 'queued', message: 'Preparing your response' },
    1: { currentStage: 'understanding', message: 'Understanding your question' },
    2: { currentStage: 'retrieving', message: 'Finding relevant information' },
    3: { currentStage: 'reviewing', message: 'Reviewing the retrieved information' },
    4: { currentStage: 'preparing', message: 'Preparing your answer' },
    5: { currentStage: 'completed', message: 'Finalizing your response' },
  };

  return mapping[stageIndex] || mapping[0];
}

function updateRequestProgress(requestId, patch = {}) {
  const normalizedRequestId = requestId || `req-${randomUUID()}`;
  const previous = requestProgressStore.get(normalizedRequestId) || {
    requestId: normalizedRequestId,
    status: 'in_progress',
    stageIndex: 0,
    currentStage: 'queued',
    message: 'Preparing your response',
    steps: [],
    startedAt: new Date().toISOString(),
  };

  const nextStageIndex = Number.isFinite(patch.stageIndex) ? patch.stageIndex : previous.stageIndex;
  const stageMeta = getProgressStageMeta(nextStageIndex);
  const nextMessage = patch.message || stageMeta.message || previous.message;
  const nextCurrentStage = patch.currentStage || stageMeta.currentStage || previous.currentStage;
  const nextStatus = patch.status || previous.status || 'in_progress';

  const nextSteps = Array.isArray(previous.steps) ? previous.steps.slice() : [];
  if (Number.isFinite(patch.stageIndex) && patch.stageIndex > previous.stageIndex) {
    nextSteps.push({
      stageIndex: patch.stageIndex,
      currentStage: nextCurrentStage,
      message: nextMessage,
      timestamp: new Date().toISOString(),
    });
  }

  const nextState = {
    ...previous,
    requestId: normalizedRequestId,
    status: nextStatus,
    stageIndex: Math.max(previous.stageIndex, nextStageIndex),
    currentStage: nextCurrentStage,
    message: nextMessage,
    // Status lines about this question (progressNotes.js), new with this update only.
    notes: Array.isArray(patch.notes) ? patch.notes : [],
    steps: nextSteps,
    updatedAt: new Date().toISOString(),
  };

  requestProgressStore.set(normalizedRequestId, nextState);
  sweepRequestProgress();
  notifyProgress(normalizedRequestId, nextState);
  return nextState;
}

// Progress entries are only read while the chat polls a running answer. They are dropped once
// they have not changed for this long, so the store does not grow with every question asked.
const PROGRESS_RETENTION_MS = 30 * 60 * 1000;
const PROGRESS_SWEEP_INTERVAL_MS = 5 * 60 * 1000;
let lastProgressSweepAt = 0;

function sweepRequestProgress(now = Date.now()) {
  if (now - lastProgressSweepAt < PROGRESS_SWEEP_INTERVAL_MS) return;
  lastProgressSweepAt = now;
  for (const [requestId, state] of requestProgressStore) {
    const updatedAt = Date.parse(state.updatedAt || state.startedAt || '') || 0;
    if (now - updatedAt > PROGRESS_RETENTION_MS) clearRequestProgress(requestId);
  }
}

function getRequestProgress(requestId) {
  const normalizedRequestId = requestId || null;
  if (!normalizedRequestId) {
    return null;
  }

  const state = requestProgressStore.get(normalizedRequestId);
  return state ? { ...state } : null;
}

function clearRequestProgress(requestId) {
  if (!requestId) {
    return;
  }

  requestProgressStore.delete(requestId);
}

function handleCors(req, res) {
  if (req.method === 'OPTIONS') {
    setJsonHeaders(res, 204);
    res.end();
    return true;
  }
  return false;
}

function generateSessionId() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(12);
  const chunks = Array.from({ length: 3 }, (_, index) => {
    const start = index * 4;
    return Array.from(bytes.slice(start, start + 4), (byte) => alphabet[byte % alphabet.length]).join('');
  });
  return `CLA-${chunks.join('-')}`;
}

function getRequestBody(req) {
  if (req._parsedBody !== undefined) {
    return Promise.resolve(req._parsedBody);
  }
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      if (!body) {
        req._parsedBody = {};
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(body);
        req._parsedBody = parsed;
        resolve(parsed);
      } catch (error) {
        console.error('[Request Body] Failed to parse body:', JSON.stringify(body));
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

function getSessionLookupFilter(sessionId, userId) {
  return { session_id: sessionId, user_id: userId };
}

function normalizeGeneratedTitle(title) {
  if (typeof title !== 'string') return '';

  const cleaned = title
    .replace(/^[\s"'`]+|[\s"'`]+$/g, '')
    .replace(/[.!?]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) return '';

  const words = cleaned
    .split(/\s+/)
    .filter(Boolean)
    .map(word => word.replace(/^[^a-zA-Z0-9]+|[^a-zA-Z0-9]+$/g, ''))
    .filter(Boolean);

  if (!words.length) return '';

  const stopWords = new Set(['the', 'and', 'for', 'with', 'about', 'into', 'from', 'this', 'that', 'your', 'how', 'what', 'when', 'where', 'why', 'can', 'could', 'should', 'would', 'please', 'regarding', 'regard', 'about']);
  const meaningfulWords = words.filter(word => !stopWords.has(word.toLowerCase()));
  const titleWords = (meaningfulWords.length ? meaningfulWords : words).slice(0, 6);

  return titleWords.join(' ');
}

// A descriptive chat title in the form "Topic – aspect", e.g. "DPDP Act – employee data
// compliance" or "Rights issue – shareholder approval".
async function generateConversationTitle({ userContent, assistantContent, requestContext, model = null }) {
  const prompt = [
    'Write a title for this legal research chat in the form "Topic – aspect".',
    'Topic: the statute, regulation or legal subject (use its short name, e.g. "Companies Act", "SEBI PIT Regulations", "FEMA", "IBC").',
    'Aspect: what is being asked, in 2 to 5 words.',
    'At most 9 words in all. Use an en dash between the two parts. No quotes, no full stop.',
    'Examples: "DPDP Act – employee data compliance", "Rights issue – shareholder approval", "FEMA – share transfer pricing to non-residents".',
    '',
    'Question:',
    String(userContent || '').slice(0, 600),
    '',
    'Start of the answer:',
    String(assistantContent || '').slice(0, 600),
  ].join('\n');

  try {
    const llm = model || getLLMProvider(settings.DEFAULT_LLM_PROVIDER, settings.DEFAULT_LLM_MODEL);
    const llmResponse = await llm.generate({
      messages: [{ role: 'user', content: prompt }],
      systemPrompt: 'You write short, descriptive titles for legal research chats. Reply with the title only.',
      temperature: 0.1,
      maxTokens: 40,
      requestContext,
    });
    const title = String(llmResponse?.content || '')
      .split('\n').map((line) => line.trim()).find(Boolean) || '';
    const cleaned = title.replace(/^["'“”‘’*#\s]+|["'“”‘’*\s]+$/g, '').replace(/\s+-\s+/g, ' – ').replace(/[.]+$/, '').trim();
    if (cleaned && cleaned.length <= 90) return cleaned;
  } catch (error) {
    console.warn('Conversation title generation failed:', error?.message || error);
  }

  return normalizeGeneratedTitle(String(userContent || ''));
}

async function findOwnedSession(sessionsCollection, sessionId, userId) {
  const filter = getSessionLookupFilter(sessionId, userId);
  let session = await sessionsCollection.findOne(filter);
  if (session) {
    return session;
  }

  if (sessionId && /^[a-fA-F0-9]{24}$/.test(sessionId)) {
    try {
      const objectId = new ObjectId(sessionId);
      session = await sessionsCollection.findOne({ _id: objectId, user_id: userId });
    } catch (error) {
      return null;
    }
  }

  return session;
}

async function ensureIndexes(db) {
  const sessionsCollection = db.collection('chat_sessions');
  const messagesCollection = db.collection('chat_messages');
  const evaluationResultsCollection = db.collection('evaluation_results');
  const retrievalLogsCollection = db.collection('retrieval_logs');
  const goldenDatasetRunsCollection = db.collection('golden_dataset_runs');
  const goldenDatasetCollection = db.collection('golden_dataset');
  const goldenDatasetStateCollection = db.collection('golden_dataset_state');

  try {
    await db.createCollection('evaluation_results');
  } catch (error) {
    if (error?.codeName !== 'NamespaceExists' && error?.code !== 48) {
      throw error;
    }
  }

  try {
    await db.createCollection('retrieval_logs');
  } catch (error) {
    if (error?.codeName !== 'NamespaceExists' && error?.code !== 48) {
      throw error;
    }
  }

  try {
    await db.createCollection('golden_dataset_runs');
  } catch (error) {
    if (error?.codeName !== 'NamespaceExists' && error?.code !== 48) {
      throw error;
    }
  }

  try {
    await db.createCollection('golden_dataset_state');
  } catch (error) {
    if (error?.codeName !== 'NamespaceExists' && error?.code !== 48) {
      throw error;
    }
  }

  try {
    await Promise.all([
      sessionsCollection.createIndex({ session_id: 1, user_id: 1 }, { unique: true, name: 'uniq_session_user' }),
      sessionsCollection.createIndex({ user_id: 1, last_message_at: -1 }, { name: 'user_last_message' }),
      messagesCollection.createIndex({ message_id: 1 }, { unique: true, name: 'uniq_message_id' }),
      messagesCollection.createIndex({ session_id: 1, sequence_number: 1 }, { name: 'session_sequence' }),
      evaluationResultsCollection.createIndex({ requestId: 1 }, { name: 'eval_request_id' }),
      evaluationResultsCollection.createIndex({ timestamp: 1 }, { name: 'eval_timestamp' }),
      retrievalLogsCollection.createIndex({ requestId: 1 }, { name: 'retrieval_request_id' }),
      retrievalLogsCollection.createIndex({ timestamp: 1 }, { name: 'retrieval_timestamp' }),
      goldenDatasetCollection.createIndex({ version: 1 }, { name: 'golden_dataset_version' }),
      goldenDatasetCollection.createIndex({ question: 1 }, { name: 'golden_dataset_question' }),
      goldenDatasetCollection.createIndex({ id: 1 }, { name: 'golden_dataset_id' }),
      goldenDatasetRunsCollection.createIndex({ questionId: 1 }, { name: 'golden_dataset_run_question_id' }),
      goldenDatasetRunsCollection.createIndex({ timestamp: 1 }, { name: 'golden_dataset_run_timestamp' }),
      goldenDatasetRunsCollection.createIndex({ datasetVersion: 1 }, { name: 'golden_dataset_run_dataset_version' }),
      evaluationResultsCollection.createIndex({ datasetVersion: 1 }, { name: 'eval_dataset_version' }),
      evaluationResultsCollection.createIndex({ evaluationSessionId: 1 }, { name: 'eval_session_id' }),
      goldenDatasetStateCollection.createIndex({ _id: 1 }, { name: 'golden_dataset_state_id' }),
    ]);
  } catch (error) {
    if (error?.codeName === 'IndexKeySpecsConflict' && error?.message?.includes('eval_session_id')) {
      console.log('Found conflicting eval_session_id index, attempting to drop it...');
      try {
        await evaluationResultsCollection.dropIndex('eval_session_id');
        console.log('Successfully dropped conflicting index');
        await evaluationResultsCollection.createIndex(
          { evaluationSessionId: 1 },
          { name: 'eval_session_id' }
        );
      } catch (dropError) {
        console.log('Could not drop index:', dropError.message);
      }
    } else if (error?.code === 85 || error?.codeName === 'IndexOptionsConflict') {
      // The same keys are already indexed under another name (mongoClient.js creates some of
      // these first): nothing to do.
      console.log(`Index already present under another name: ${error.message}`);
    } else {
      throw error;
    }
  }
}

async function getCurrentGoldenDatasetVersion(db) {
  if (!db) {
    return null;
  }

  try {
    const stateCollection = db.collection('golden_dataset_state');
    const state = await stateCollection.findOne({ _id: 'current' });
    return state?.version || null;
  } catch (error) {
    return null;
  }
}

function buildEvaluationResultDocument({
  requestContext,
  question,
  answer,
  goldenAnswer,
  evaluation,
  provider,
  model,
  contexts,
  retrievedChunks,
  retrievedChunkIds,
  similarityScores,
  retrievalTime,
  datasetVersion,
  evaluationSessionId = null,
  userId = null,
  evaluationStatus = null,
  evaluationTimeMs = null,
  suggestions = [],
  metadata = {},
  errorMessage = null,
  source = 'cla_chat',
  serverLogs = [],
}) {
  const evaluationData = evaluation && typeof evaluation === 'object' ? evaluation : {};
  const timestamp = new Date().toISOString();
  const normalizedMetadata = {
    tokenUsage: metadata?.tokenUsage ?? null,
    retrievalTime: Number.isFinite(metadata?.retrievalTime ?? retrievalTime) ? (metadata?.retrievalTime ?? retrievalTime) : (Number.isFinite(retrievalTime) ? retrievalTime : null),
    llmTime: Number.isFinite(metadata?.llmTime) ? metadata.llmTime : null,
    judgeProvider: evaluationData.judgeProvider ?? null,
    judgeModel: evaluationData.judgeModel ?? null,
    judgeFallbackProvider: evaluationData.judgeFallbackProvider ?? null,
    judgeFallbackModel: evaluationData.judgeFallbackModel ?? null,
    guardrailCategory: metadata?.guardrailCategory ?? null,
  };
  return {
    requestId: requestContext?.requestId || null,
    sessionId: requestContext?.sessionId || null,
    evaluationSessionId: evaluationSessionId || null,
    userId: userId || null,
    question: question || null,
    answer: answer || null,
    timestamp,
    evaluationTimestamp: timestamp,
    source,
    goldenAnswer: goldenAnswer ?? null,
    faithfulness: evaluationData.faithfulness ?? null,
    faithfulnessReason: evaluationData.faithfulnessReason ?? null,
    answerRelevancy: evaluationData.answerRelevancy ?? null,
    answerRelevancyReason: evaluationData.answerRelevancyReason ?? null,
    contextPrecision: evaluationData.contextPrecision ?? null,
    contextPrecisionReason: evaluationData.contextPrecisionReason ?? null,
    contextRecall: evaluationData.contextRecall ?? null,
    contextRecallReason: evaluationData.contextRecallReason ?? null,
    piiLeakage: evaluationData.piiLeakage ?? null,
    piiLeakageReason: evaluationData.piiLeakageReason ?? null,
    overallScore: evaluationData.overallScore ?? null,
    provider: provider || null,
    model: model || null,
    datasetVersion: datasetVersion || null,
    retrievedContext: Array.isArray(contexts) ? contexts : null,
    retrievedChunks: Array.isArray(retrievedChunks) ? retrievedChunks : [],
    retrievedChunkIds: Array.isArray(retrievedChunkIds) ? retrievedChunkIds : [],
    similarityScores: Array.isArray(similarityScores) ? similarityScores : [],
    retrievalTime: Number.isFinite(retrievalTime) ? retrievalTime : null,
    evaluationStatus: evaluationStatus || (evaluationData?.status === 'failed' ? 'failed' : 'completed'),
    metricsCalculated: evaluationData.metricsCalculated ?? (evaluationData.faithfulness !== null && evaluationData.faithfulness !== undefined),
    evaluationTimeMs: Number.isFinite(evaluationTimeMs) ? evaluationTimeMs : null,
    suggestions: Array.isArray(suggestions) ? suggestions : [],
    errorMessage: errorMessage || (Array.isArray(evaluationData?.errors) && evaluationData.errors.length ? evaluationData.errors.join('; ') : null),
    metadata: normalizedMetadata,
    serverLogs: Array.isArray(serverLogs) ? serverLogs : [],
  };
}

async function persistEvaluationResult(db, document, io = null) {
  if (!db) {
    return;
  }

  try {
    const evaluationResultsCollection = db.collection('evaluation_results');

    if (!document?.requestId) {
      await evaluationResultsCollection.insertOne(document);
      console.log('[RAGAS DB] Save successful.');
      return;
    }

    console.log('[RAGAS DB] Saving evaluation...');
    const { requestId, ...documentWithoutRequestId } = document;
    const result = await evaluationResultsCollection.updateOne(
      { requestId },
      {
        $set: documentWithoutRequestId,
        $setOnInsert: { requestId },
      },
      { upsert: true }
    );

    if (result.upsertedCount > 0) {
      console.log(`[RAGAS DB] Saved new evaluation for requestId ${document.requestId}`);
    } else {
      console.log(`[RAGAS DB] Updated requestId ${document.requestId}`);
    }

    // Only broadcast real end-user chatbot evaluations to the live Online Eval
    // view — golden-dataset benchmark runs still get written to Mongo above
    // (and stay visible on the Golden Dataset page via golden_dataset_runs)
    // but shouldn't flash into the "live" table.
    if (io && document?.requestId && document?.source !== 'golden_dataset') {
      const broadcastPayload = {
        requestId: document.requestId,
        timestamp: document.timestamp || document.evaluationTimestamp || null,
        question: document.question || null,
        provider: document.provider || null,
        model: document.model || null,
        overallScore: document.overallScore ?? null,
        evaluationStatus: document.evaluationStatus || null,
      };
      io.emit('ragas-evaluation-updated', broadcastPayload);
      console.log('[RAGAS Live] Evaluation broadcast');
    }

    console.log('[RAGAS DB] Save successful.');
  } catch (error) {
    console.error('[RAGAS DB] Failed to persist evaluation result:', error);
  }
}

async function persistGoldenDatasetRun(db, document) {
  if (!db) {
    return;
  }

  try {
    const goldenDatasetRunsCollection = db.collection('golden_dataset_runs');
    await goldenDatasetRunsCollection.insertOne(document);
  } catch (error) {
    console.error('[RAGAS] Failed to persist golden dataset run:', error);
  }
}

function buildRetrievalLogDocument({ requestContext, query, retrievalTime, topK, retrievedChunks }) {
  const timestamp = new Date().toISOString();

  return {
    requestId: requestContext?.requestId || null,
    sessionId: requestContext?.sessionId || null,
    query: query || null,
    timestamp,
    retrievalTime: Number.isFinite(retrievalTime) ? retrievalTime : null,
    topK: Number.isFinite(topK) ? topK : null,
    retrievedChunks: Array.isArray(retrievedChunks)
      ? retrievedChunks.map((chunk) => ({
        chunkId: chunk?.chunkId || chunk?.chunk_id || null,
        documentId: chunk?.documentId || chunk?.document_id || chunk?.source || chunk?.sourceId || chunk?.source_id || null,
        rank: chunk?.rank ?? null,
        similarityScore: chunk?.similarityScore ?? chunk?.similarity_score ?? null,
        content: chunk?.content || chunk?.chunk_text || chunk?.text || null,
      }))
      : [],
  };
}

async function persistRetrievalLog(db, document) {
  if (!db) {
    return;
  }

  try {
    const retrievalLogsCollection = db.collection('retrieval_logs');
    await retrievalLogsCollection.insertOne(document);
  } catch (error) {
    console.error('[Retrieval] Failed to persist retrieval metadata:', error);
  }
}

async function validateEmbeddingConfiguration() {
  /**
   * Validates that the embedding model and dimensions are correctly configured.
   * This should be called before any retrieval operation to ensure consistency
   * between the indexed vectors and the current retrieval expectations.
   */
  const embeddingConfig = getEmbeddingConfig();

  // Log configuration for debugging
  console.log(
    `[Embedding Validation] Current Config: ${embeddingConfig.model} (${embeddingConfig.dimensions} dims)`
  );

  // Expected configuration
  const expectedModel = 'text-embedding-3-small';
  const expectedDimensions = 1536;

  if (embeddingConfig.model !== expectedModel) {
    const warning = (
      `[Embedding Validation] WARNING: Expected embedding model '${expectedModel}' ` +
      `but found '${embeddingConfig.model}'. This may cause retrieval failures if the indexed ` +
      `vectors were created with a different model. Please ensure consistency.`
    );
    console.warn(warning);
  }

  if (embeddingConfig.dimensions !== expectedDimensions) {
    const warning = (
      `[Embedding Validation] WARNING: Expected embedding dimensions ${expectedDimensions} ` +
      `but found ${embeddingConfig.dimensions}. The vector dimensionality must match the indexed data. ` +
      `Please verify the embeddings were generated with the correct model.`
    );
    console.warn(warning);
  }
}

let legislationLabelsCache = null;

// file name (lower case) -> { title, type }, built by embedding/build_legislation_labels.py
function getLegislationLabels() {
  if (!legislationLabelsCache) {
    try {
      legislationLabelsCache = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../embedding/legislation_labels.json'), 'utf8'));
    } catch (error) {
      console.warn('[Legislation Labels] legislation_labels.json could not be read:', error.message);
      return {};
    }
  }
  return legislationLabelsCache;
}

function getPythonExecutable() {
  const venvUnix = path.resolve(__dirname, '../embedding/venv/bin/python');
  const venvWin = path.resolve(__dirname, '../embedding/venv/Scripts/python.exe');
  if (fs.existsSync(venvUnix)) return venvUnix;
  if (fs.existsSync(venvWin)) return venvWin;
  if (process.env.PYTHON_PATH && fs.existsSync(process.env.PYTHON_PATH)) return process.env.PYTHON_PATH;

  if (process.platform === 'win32') {
    const localPy312 = 'C:\\Users\\hp\\AppData\\Local\\Programs\\Python\\Python312\\python.exe';
    if (fs.existsSync(localPy312)) return localPy312;
  }
  return 'python3';
}

function runPythonSearch(query, topK = 5, hybrid = true, sourceFilter = null, inferredSections = [], primaryAct = null, options = {}) {
  validateEmbeddingConfiguration();
  return searchWorker.call({
    query,
    top_k: topK,
    hybrid,
    source_filter: sourceFilter,
    inferred_sections: inferredSections,
    primary_act: primaryAct,
    // The expanded legal query drives the legislation and notification searches.
    primary_query: options.primaryQuery || null,
    // Defined terms whose statutory definitions are read from the governing instrument.
    defined_terms: Array.isArray(options.definedTerms) ? options.definedTerms : [],
    // Instrument titles among the keywords are searched on their own, with their amendments.
    keywords: Array.isArray(options.keywords) ? options.keywords : [],
    // The question as asked, for the keyword scan inside the governing instruments.
    question: options.question || null,
  }, { timeoutMs: 120000 }).then((results) => results || []);
}
async function rerankSearchResults(query, results, topK = 5) {
  if (!Array.isArray(results) || results.length === 0) {
    return [];
  }

  // Primary: Cohere Rerank API (v3.5)
  if (process.env.COHERE_API_KEY) {
    try {
      const cohereResults = await cohereRerank(query, results, topK);
      if (Array.isArray(cohereResults) && cohereResults.length > 0) {
        return cohereResults;
      }
    } catch (err) {
      console.warn('[Reranker Warning] Cohere Rerank API failed, falling back to local heuristic reranker:', err.message);
    }
  }

  // Fallback: Local Heuristic Reranker
  return heuristicRerankSearchResults(query, results, topK);
}

function heuristicRerankSearchResults(query, results, topK = 5) {
  if (!Array.isArray(results) || results.length === 0) {
    return [];
  }

  const stopWords = new Set([
    'the', 'a', 'an', 'and', 'or', 'of', 'to', 'for',
    'in', 'on', 'under', 'what', 'which', 'how', 'is',
    'are', 'was', 'were', 'be', 'been', 'with', 'by',
    'from', 'this', 'that'
  ]);

  const normalize = (value) =>
    String(value || '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  const queryText = normalize(query);

  const queryTerms = [
    ...new Set(
      queryText
        .split(' ')
        .filter(term => term.length > 2 && !stopWords.has(term))
    )
  ];

  // Extract legal section references such as:
  // "Section 135", "section 188", etc.
  const sectionMatches = [
    ...queryText.matchAll(/\bsection\s+(\d+[a-z]?)\b/gi)
  ];

  const requestedSections = sectionMatches.map(match =>
    match[1].toLowerCase()
  );

  const ranked = results.map((result, originalIndex) => {
    const searchableText = normalize([
      result.doc_title,
      result.law_title,
      result.category,
      result.subject,
      result.sections,
      result.chunk_text
    ].filter(Boolean).join(' '));

    let relevanceScore = 0;

    // Keyword overlap with the user's query.
    for (const term of queryTerms) {
      if (searchableText.includes(term)) {
        relevanceScore += 1;
      }
    }

    // Strongly reward an exact requested legal section.
    for (const section of requestedSections) {
      const sectionPattern = new RegExp(
        `\\bsection\\s+${section}\\b`,
        'i'
      );

      if (sectionPattern.test(searchableText)) {
        relevanceScore += 20;
      }
    }

    // ------------------------------------------------------------------
    // STATUTORY SOURCE PRIORITY BOOST (Tier Hierarchy)
    // ------------------------------------------------------------------
    // Primary Statutory Law (Legislation) & Official Commentary are
    // legally authoritative and must always outrank generic articles.
    const tableStr = (result.source_table || '').toLowerCase();
    const categoryStr = (result.category || '').toLowerCase();

    if (tableStr.includes('legis') || categoryStr.includes('statute') || categoryStr.includes('primary legislation')) {
      relevanceScore += 15; // Tier 1: Primary Legislation / Acts
    } else if (tableStr.includes('comm') || categoryStr.includes('commentary')) {
      relevanceScore += 12; // Tier 2: Official Statutory Commentary
    } else if (tableStr.includes('book') || result.is_book || categoryStr.includes('publication')) {
      relevanceScore += 10; // Tier 3: Core CLA Books & Reference Texts
    } else if (tableStr.includes('notif') || tableStr.includes('circ') || categoryStr.includes('government')) {
      relevanceScore += 8;  // Tier 4: Regulatory Notifications & Circulars
    } else if (tableStr.includes('case') || categoryStr.includes('precedent')) {
      relevanceScore += 6;  // Tier 5: Judicial Precedents
    } else if (tableStr.includes('proc') || tableStr.includes('query')) {
      relevanceScore += 4;  // Tier 6: Compliance Procedures & Q&A
    } else if (tableStr.includes('art')) {
      relevanceScore += 1;  // Tier 7: Secondary Articles (lowest priority)
    }

    // Penalize legacy 1956 Act material if not mentioning Companies Act 2013
    if (searchableText.includes('1956 act') || searchableText.includes('act, 1956')) {
      if (!searchableText.includes('2013')) {
        relevanceScore -= 5;
      }
    }

    // Preserve the embedding system's own ordering as a
    // secondary signal. Earlier results get a small bonus.
    const retrievalRankBonus =
      (results.length - originalIndex) / results.length;

    return {
      ...result,
      backend_relevance_score:
        relevanceScore + retrievalRankBonus
    };
  });

  ranked.sort(
    (a, b) =>
      b.backend_relevance_score -
      a.backend_relevance_score
  );

  const bestScore =
    ranked[0]?.backend_relevance_score || 0;

  // Keep results that are reasonably close to the strongest
  // backend relevance score. This prevents unrelated documents
  // from being included merely to fill the requested topK.
  const minimumRelativeScore = Math.max(0.1, bestScore * 0.05);

  const relevantResults = ranked.filter(
    result =>
      result.backend_relevance_score >= minimumRelativeScore
  );

  return (relevantResults.length > 0 ? relevantResults : ranked).slice(0, topK);
}

const RERANK_KEYWORD_COUNT = 6;

// File names of the book passages whose PDF can actually be opened. A book the reader cannot
// open is not offered to the answer model, so it can never be cited.
async function findUsableBooks(chunks) {
  const fileNames = [...new Set(chunks.filter((c) => c.is_book).map((c) => String(c.file_name || '')))].filter(Boolean);
  const checks = await Promise.all(fileNames.map(async (fileName) => {
    try {
      return (await checkBookPdf(fileName)).available ? fileName : null;
    } catch (error) {
      console.warn(`[Prioritized Search] Book availability check failed for ${fileName}: ${error.message}`);
      return null;
    }
  }));
  return new Set(checks.filter(Boolean));
}

/**
 * Retrieval for one question.
 *
 * 1. Candidates: a search across every table, plus the legislation and the notification /
 *    circular tables searched on their own, plus the statutory definitions of the defined
 *    terms the question turns on (read whole from the governing instrument).
 * 2. Rerank by relevance to the question.
 * 3. Rank by authority and currency, drop what is not current law, and cap each kind of
 *    source so primary law leads and articles and books only support.
 *
 * @param {Object} options { expandedQuery, definedTerms, currencyMode }
 */
async function performPrioritizedLegalSearch(retrievalQuery, originalQuestion = null, analysisKeywords = [], inferredSections = [], namedPrimaryAct = null, options = {}) {
  const targetQuestion = normalizeLegalQuery(originalQuestion || retrievalQuery);
  // "X Regulations, 2015 read with the Y Act, 1992": X governs, Y is searched as a related instrument.
  const [primaryAct = null, ...relatedInstruments] = splitInstruments(namedPrimaryAct);
  const expansionKeywords = [...relatedInstruments, ...(analysisKeywords || [])];

  // The general search uses the question plus the leading keywords: the full expanded
  // paragraph is too diffuse for one embedding. The expanded paragraph is used for the
  // primary-law searches, where naming the instrument and provision is what matters.
  const keywordFocusedQuery = [originalQuestion, ...(analysisKeywords || []).slice(0, 8)].filter(Boolean).join(' ');
  const normKeywordQuery = normalizeLegalQuery(keywordFocusedQuery || retrievalQuery);

  console.log(`[Prioritized Search] Keyword-focused query: "${normKeywordQuery.slice(0, 200)}..."`);

  const timing = {};
  let stepStartedAt = Date.now();
  let candidateChunks = [];
  try {
    const rawRes = await runPythonSearch(normKeywordQuery, 60, true, null, inferredSections, primaryAct, {
      primaryQuery: options.expandedQuery || (retrievalQuery !== normKeywordQuery ? retrievalQuery : null),
      definedTerms: definedTermsAskedAbout(options.definedTerms || [], originalQuestion || retrievalQuery),
      keywords: expansionKeywords,
      question: targetQuestion,
    });
    candidateChunks = Array.isArray(rawRes) ? rawRes : [];
  } catch (err) {
    console.error('[Prioritized Search] Candidate retrieval failed:', err.message);
  }
  timing.searchMs = Date.now() - stepStartedAt;

  const pinnedDefinitions = candidateChunks.filter((c) => c.pinned);
  const searchedChunks = candidateChunks.filter((c) => !c.pinned);

  // The reranker judges each passage against the question. A short question ("we filed the
  // form late") says little about the regime it belongs to, so the governing instrument and
  // the leading legal terms from the query analysis are added: with them the governing
  // provision outranks a general article on the topic.
  const rerankHints = [primaryAct, ...(analysisKeywords || []).slice(0, RERANK_KEYWORD_COUNT)].filter(Boolean);
  const rerankQuery = rerankHints.length ? `${targetQuestion} (${rerankHints.join('; ')})` : targetQuestion;
  stepStartedAt = Date.now();
  const rerankedResults = searchedChunks.length > 0
    ? await rerankSearchResults(rerankQuery, searchedChunks, 60)
    : [];
  timing.rerankMs = Date.now() - stepStartedAt;
  const hasCohereScores = rerankedResults.some((r) => Number.isFinite(r.cohere_relevance_score));

  const authorityContext = {
    primaryAct,
    mode: options.currencyMode || '',
    question: originalQuestion || retrievalQuery,
  };
  const ranked = rankByAuthority([...pinnedDefinitions, ...rerankedResults], authorityContext);
  stepStartedAt = Date.now();
  const usableBooks = await findUsableBooks(ranked);
  timing.bookCheckMs = Date.now() - stepStartedAt;
  const { context, stats } = selectContext(ranked, {
    usableBooks,
    relevanceIsCalibrated: hasCohereScores,
    question: originalQuestion || retrievalQuery,
    historical: describeRequest(authorityContext).historical,
  });

  console.log(`[Prioritized Search] ${candidateChunks.length} candidates -> ${context.length} passages for the answer. ${JSON.stringify(stats)} timing ${JSON.stringify(timing)}`);

  const combinedResults = context;
  // Attach object properties to array for backwards compatibility
  combinedResults.results = combinedResults;
  combinedResults.legislationResults = combinedResults.filter(r => (r.source_table || '').toLowerCase().includes('legis'));
  combinedResults.otherResults = combinedResults.filter(r => !(r.source_table || '').toLowerCase().includes('legis'));
  combinedResults.candidateCount = candidateChunks.length;
  combinedResults.selectionStats = stats;

  return combinedResults;
}

const PYTHON_ACTION_TIMEOUT_MS = 90000;

// Runs one JSON action of embedding/search_documents.py (in a warm search worker) and
// resolves with its "results".
// Legislation chunks indexed without their section number get it from the heading that opens
// the section (legislation_sections.py), so a source reads "Companies Act 2013, Section 68".
async function addProvisionHints(answer, results) {
  const items = chunksNeedingProvision(answer, results);
  if (!items.length) return;
  try {
    const hints = await runPythonAction({ action: 'legislation_provisions', items }, { timeoutMs: 15000 });
    applyProvisionHints(results, hints);
  } catch (error) {
    console.warn('[Citations] Provision lookup failed:', error.message);
  }
}

function runPythonAction(payload, { timeoutMs = PYTHON_ACTION_TIMEOUT_MS } = {}) {
  return searchWorker.call(payload, { timeoutMs });
}

/**
 * Amendments newer than the consolidated text of the instruments among `passages`.
 *
 * The Legislation table holds each instrument as consolidated text, amended up to the date its
 * footnotes record (last_amended). An amendment notified later is in the database only as its
 * own notification, and the search for the question does not always return it. For every
 * instrument cited from the Legislation table, its amendment notifications dated after its text
 * are read (search worker action "newer_amendments": the collection catalogue, then the
 * notification's passages by id) and returned ranked like any other passage. The legislation
 * passages' currency note says whether such an amendment exists, so the answer applies it
 * instead of stating the older text as the law or saying later changes were "not verified".
 *
 * @param {Array}  passages          ranked passages (rankByAuthority output); legislation notes are updated in place
 * @param {Object} authorityContext  { primaryAct, mode, question, seenInstruments?: Set }
 * @returns {Promise<Array>} the amendment passages not already among `passages`
 */
async function addNewerAmendments(passages, authorityContext) {
  const list = Array.isArray(passages) ? passages : [];
  const seen = authorityContext.seenInstruments || (authorityContext.seenInstruments = new Map());
  const instruments = [];
  // A replaced instrument keeps the note that says so; recent amendments are its successor's.
  const replaced = (p) => p.currency_status === 'superseded' || p.currency_status === 'predates_current_law';
  for (const p of list) {
    if (tierKeyOfPassage(p) !== 'legislation' || replaced(p)) continue;
    const title = p.law_title || p.doc_title;
    if (!title || seen.has(title) || instruments.some((i) => i.title === title)) continue;
    instruments.push({ title, last_amended: p.last_amended || null });
  }
  let found = { amendments: {}, passages: [] };
  if (instruments.length) {
    try {
      found = await runPythonAction({ action: 'newer_amendments', instruments }, { timeoutMs: 20000 }) || found;
    } catch (error) {
      console.warn('[Newer amendments] Lookup failed:', error.message);
      return [];
    }
    for (const i of instruments) seen.set(i.title, (found.amendments || {})[i.title] || []);
  }
  for (const p of list) {
    if (tierKeyOfPassage(p) !== 'legislation' || replaced(p)) continue;
    const later = seen.get(p.law_title || p.doc_title);
    if (!later) continue;
    const dated = p.last_amended ? ` (Date of the latest amendment in this text, only for a question that asks for it: ${p.last_amended}.)` : '';
    p.currency_note = later.length
      ? `Consolidated text. A later amendment has been notified: ${later.map((a) => `${a.title} (notified ${a.date_text || a.date})`).join('; ')}. Its passages are supplied; where it changes a provision, state the provision as amended by it and cite it.${dated}`
      : `Consolidated text, current law: it carries every amendment recorded.${dated}`;
  }
  const have = new Set(list.map((p) => p.embedding_id).filter(Boolean));
  const fresh = (Array.isArray(found.passages) ? found.passages : []).filter((p) => p && !have.has(p.embedding_id));
  if (!fresh.length) return [];
  const ranked = rankByAuthority(fresh, authorityContext).filter((r) => !r.excluded_as_stale && !r.excluded_as_history);
  console.log(`[Newer amendments] ${Object.entries(found.amendments || {}).filter(([, a]) => a.length).map(([t, a]) => `${t}: ${a.map((x) => x.title).join(', ')}`).join(' | ') || 'none'} (${ranked.length} passage(s))`);
  return ranked;
}

function tierKeyOfPassage(p) {
  return /legis/i.test(String(p && p.source_table || '')) && !(p && p.is_book) ? 'legislation' : 'other';
}

/**
 * The Reasoning Agent's searches (see reasoningAgent.js): one Python process per batch of tool
 * calls, one list of passages per search. The passages get the same authority and currency
 * labels as the first retrieval pass, and the same passages are left out: stale secondary
 * material, legislation whose title is unverified, amendment-history footnotes and books whose
 * PDF cannot be opened.
 */
async function runReasoningToolSearches(requests, authorityContext) {
  // Catalogue listings (complete lists by author / date / title) run apart from the searches.
  const catalogueResults = new Map();
  await Promise.all(requests.map(async (request, i) => {
    if (!request || request.tool !== 'catalogue') return;
    try {
      const { passages, listing } = await runCatalogue(request.params || {}, request.label || 'the request', runPythonAction);
      const list = passages.slice();
      list.listing = listing;
      catalogueResults.set(i, list);
    } catch (error) {
      console.warn(`[Catalogue] Listing failed: ${error.message}`);
      const list = [];
      list.listing = 'CATALOGUE: the listing could not be read just now.';
      catalogueResults.set(i, list);
    }
  }));
  const searches = requests.filter((request) => !(request && request.tool === 'catalogue'));
  const batches = searches.length ? await runPythonAction({ action: 'tool_search', searches }) : [];
  const rawLists = Array.isArray(batches) ? batches : [];
  const usableBooks = await findUsableBooks(rawLists.flat());
  let searchIndex = 0;
  const lists = requests.map((_, i) => {
    if (catalogueResults.has(i)) return catalogueResults.get(i);
    const list = rawLists[searchIndex] || [];
    searchIndex += 1;
    return rankByAuthority(list, authorityContext).filter((r) => (
      !r.excluded_as_stale
      && !r.excluded_as_unverified
      && !r.excluded_as_history
      && !(r.is_book && !usableBooks.has(String(r.file_name || '')))
    ));
  });
  // An instrument the agent finds in the Legislation table brings its newer amendments along.
  return Promise.all(lists.map(async (list) => {
    if (list.listing !== undefined) return list;
    const amendments = await addNewerAmendments(list, authorityContext);
    return amendments.length ? [...list, ...amendments] : list;
  }));
}

function runPythonCitation(sourceTable, recordId, parentId = null, fileName = null, focusIndices = []) {
  // Record ids are numeric for the structured tables and strings for book chunks.
  const isNumericId = /^\d+$/.test(String(recordId || ''));
  return searchWorker.call({
    action: 'get_citation',
    source_table: sourceTable,
    record_id: isNumericId ? parseInt(recordId, 10) : (recordId || null),
    parent_id: parentId ? (parseInt(parentId, 10) || parentId) : null,
    file_name: fileName || null,
    focus_indices: focusIndices,
  }, { timeoutMs: 60000 });
}

// A reader usually opens several citations of the same document in a row, so loaded
// sources are kept for a while instead of being fetched again for every click.
const CITATION_CACHE_TTL_MS = 30 * 60 * 1000;
const CITATION_CACHE_MAX_ENTRIES = 40;
const citationSourceCache = new Map();

/**
 * The models that pick out the words of a source an answer relies on (highlightSpans.js):
 * a fast one first, another provider if it fails.
 */
/** The models that analyse a reader's feedback against the answer's trace (feedbackLearning.js). */
function feedbackModels() {
  return [
    (request) => getLLMProvider('deepseek', settings.DEEPSEEK_FLASH_MODEL || 'deepseek-v4-flash').generate(request),
    (request) => getLLMProvider('openai', settings.OPENAI_MODEL || 'gpt-4.1-mini').generate(request),
  ];
}

function highlightModels() {
  return [
    (request) => getLLMProvider('deepseek', settings.DEEPSEEK_FLASH_MODEL || 'deepseek-v4-flash').generate(request),
    (request) => getLLMProvider('openai', settings.OPENAI_MODEL || 'gpt-4.1-mini').generate(request),
  ];
}

async function loadCitationSource(sourceTable, recordId, parentId, fileName, citedIds = []) {
  const isBook = /book|pinecone/i.test(String(sourceTable || ''));
  const key = isBook
    ? `book|${recordId || ''}|${fileName || ''}|${parentId || ''}`
    : `${sourceTable}|${recordId}`;
  const cached = citationSourceCache.get(key);
  if (cached && cached.expires > Date.now()) {
    // A very long statute is cached as the part around earlier citations; it only serves
    // this request if it already holds the passages cited now.
    const loadedIds = new Set(cached.details.chunks.map(chunk => String(chunk.id)));
    if (isBook || cached.details.complete !== false || (citedIds.length > 0 && citedIds.every(id => loadedIds.has(String(id))))) {
      return cached.details;
    }
  }
  // Vector ids end in the chunk's position ("Legislation|79|33"), which tells the lookup
  // where to read in a record too long to load whole.
  const focusIndices = citedIds
    .map(id => parseInt(String(id).split('|').pop(), 10))
    .filter(Number.isFinite);
  const details = await runPythonCitation(sourceTable, recordId, parentId, fileName, focusIndices);
  if (details && Array.isArray(details.chunks) && details.chunks.length > 0) {
    citationSourceCache.delete(key);
    if (citationSourceCache.size >= CITATION_CACHE_MAX_ENTRIES) {
      citationSourceCache.delete(citationSourceCache.keys().next().value);
    }
    citationSourceCache.set(key, { details, expires: Date.now() + CITATION_CACHE_TTL_MS });
  }
  return details;
}

function escapeHTML(str) {
  if (!str) return '';
  return str.toString()
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

async function startServer() {
  try {
    const db = await connectDB();
    await ensureIndexes(db);
    const titleModel = () => getLLMProvider('deepseek', settings.DEEPSEEK_FLASH_MODEL || 'deepseek-v4-flash');
    const chatStore = createChatStore(db, {
      generateTitle: (question, answer) => generateConversationTitle({ userContent: question, assistantContent: answer, model: titleModel() }),
    });
    await chatStore.ensureIndexes();
    await ensureCacheIndexes(db);
    const askDelivery = createAskDelivery({
      db,
      chatStore,
      generateFlash: (request) => titleModel().generate(request),
    });
    // After the nightly sync: answers may cite stale material and the catalogue lacks the new
    // records, so the answer cache is emptied and the catalogue rebuilt (the search workers
    // reload it when the file changes). Also rebuilt at start-up when it is over a day old.
    const rebuildCatalogue = () => new Promise((resolve) => {
      const child = spawn(getPythonExecutable(), [path.join(__dirname, '..', 'embedding', 'catalogue.py'), 'build'], { cwd: path.join(__dirname, '..'), stdio: 'ignore', windowsHide: true });
      child.on('exit', (code) => { console.log(`[Catalogue] Rebuild finished (code ${code}).`); resolve(code); });
      child.on('error', (error) => { console.warn('[Catalogue] Rebuild failed to start:', error.message); resolve(-1); });
    });
    require('./dbSync/service').onSyncCompleted(async () => {
      const removed = await clearAnswerCache(db);
      console.log(`[Answer cache] Cleared ${removed} cached answer(s) after the database sync.`);
      await rebuildCatalogue();
    });
    try {
      const catalogueFile = path.join(__dirname, '..', 'embedding', 'cla_catalogue.json');
      const ageMs = fs.existsSync(catalogueFile) ? Date.now() - fs.statSync(catalogueFile).mtimeMs : Infinity;
      if (ageMs > 26 * 3600 * 1000) setTimeout(() => rebuildCatalogue(), 60 * 1000).unref();
    } catch (error) {
      console.warn('[Catalogue] Age check failed:', error.message);
    }

    // Start the search workers now so the first question does not pay their start-up time.
    try { searchWorker.warmUp(); } catch (error) { console.warn('[Search worker] Warm-up failed:', error?.message || error); }

    const server = http.createServer(async (req, res) => {
      // Set CORS headers
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-user-id, x-auth-user-id');

      // Handle preflight OPTIONS request
      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }

      const path = getRequestPath(req.url || '/');

      if (handleCors(req, res)) {
        return;
      }

      if (await handleAdminRoutes(req, res, db)) {
        return;
      }

      // Shared chat workspace, projects, exports, book pages and app settings.
      if (await handleWorkspaceRoutes(req, res, path, { db, chatStore, runPythonAction, highlightModels, feedbackModels })) {
        return;
      }

      // Serve static files from frontend directory
      if (req.method === 'GET' && (path.startsWith('/assets/') || path.startsWith('/CSS/') || path.startsWith('/javascript/') || path.startsWith('/HTML/'))) {
        const fs = require('fs');
        const pathModule = require('path');
        const filePath = pathModule.join(__dirname, '..', 'frontend', path);
        fs.stat(filePath, (err, stats) => {
          if (err || !stats.isFile()) {
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            res.end('404 Not Found');
            return;
          }
          const ext = pathModule.extname(filePath).toLowerCase();
          let contentType = 'application/octet-stream';
          if (ext === '.html') contentType = 'text/html';
          else if (ext === '.css') contentType = 'text/css';
          else if (ext === '.js') contentType = 'application/javascript';
          else if (ext === '.png') contentType = 'image/png';
          else if (ext === '.jpg' || ext === '.jpeg') contentType = 'image/jpeg';
          else if (ext === '.svg') contentType = 'image/svg+xml';
          else if (ext === '.ico') contentType = 'image/x-icon';

          res.writeHead(200, {
            'Content-Type': contentType,
            'Content-Length': stats.size,
            'Access-Control-Allow-Origin': '*'
          });
          fs.createReadStream(filePath).pipe(res);
        });
        return;
      }

      if (path === '/api/attachments/upload' && req.method === 'POST') {
        try {
          const result = await handleAttachmentUpload(req);
          setJsonHeaders(res, 200);
          res.end(JSON.stringify(result));
        } catch (error) {
          console.error('[Attachments] Upload failed:', error.message);
          setJsonHeaders(res, error.statusCode || 500);
          res.end(JSON.stringify({ error: error.message || 'Unable to process the uploaded file(s).' }));
        }
        return;
      }

      if (path === '/health' && req.method === 'GET') {
        setJsonHeaders(res, 200);
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }

      // Correct Act names for legislation files. Chats saved before the label fix hold some
      // legislation sources under another Act's name; the chat page uses this to repair them.
      if (path === '/api/legislation-titles' && req.method === 'GET') {
        const urlParsed = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
        const files = (urlParsed.searchParams.get('files') || '').split(',').map(f => f.trim().toLowerCase()).filter(Boolean).slice(0, 100);
        const labels = getLegislationLabels();
        const titles = {};
        for (const file of files) {
          if (labels[file] && labels[file].title) titles[file] = labels[file].title;
        }
        setJsonHeaders(res, 200);
        res.end(JSON.stringify({ titles }));
        return;
      }

      // Another section of the commentary, opened from the chapter list of a cited one.
      if (path === '/api/commentary-section' && req.method === 'GET') {
        const params = new URL(req.url, 'http://localhost').searchParams;
        const theme = params.get('theme') === 'dark' ? 'dark' : 'light';
        const embed = params.get('embed') === '1';
        const section = commentarySection(params.get('id'));
        res.writeHead(section ? 200 : 404, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(section
          ? renderCommentarySection(section, { theme, embed })
          : renderCitationNotFound({ theme, sourceTable: 'CLASE_Commentary', highlightText: '', title: '', embed }));
        return;
      }

      if (path === '/api/citation' && req.method === 'GET') {
        try {
          const urlParsed = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
          const params = urlParsed.searchParams;
          const sourceTable = params.get('sourceTable');
          const recordId = params.get('recordId');
          const parentId = params.get('parentId') || params.get('page');
          const fileName = params.get('file');
          const highlight = params.get('highlight') || '';
          const claim = params.get('claim') || '';
          const theme = params.get('theme') === 'dark' ? 'dark' : 'light';
          const embed = params.get('embed') === '1';
          // ids of the cited chunks, e.g. "Legislation|79|33,Legislation|79|120"
          const citedIds = (params.get('ids') || '').split(',').map(id => id.trim()).filter(Boolean);

          if (!sourceTable || (!recordId && !fileName)) {
            res.writeHead(400, { 'Content-Type': 'text/html' });
            res.end('<h1>400 Bad Request</h1><p>sourceTable and recordId parameters are required.</p>');
            return;
          }

          let details = null;
          try {
            details = await loadCitationSource(sourceTable, recordId, parentId, fileName, citedIds);
          } catch (pyErr) {
            console.warn('[Citation Endpoint] Source lookup failed:', pyErr.message);
          }

          let htmlResponse;
          if (!details || !Array.isArray(details.chunks) || details.chunks.length === 0) {
            htmlResponse = renderCitationNotFound({ theme, sourceTable, highlightText: highlight, title: params.get('title') || '', embed });
          } else {
            // A book chunk is one source; its id is the record id itself.
            if (details.document && details.document.is_book && !citedIds.length && recordId) citedIds.push(recordId);
            // The complete record: most case laws were indexed from their headnote only, so the
            // full judgment is read from the CLA Online API (no index reads) and shown below it.
            let pageCitedIds = citedIds;
            if (details.document && !details.document.is_book && FULL_TEXT_TABLES.has(String(sourceTable))) {
              try {
                const fullText = await runPythonAction({
                  action: 'record_full_text',
                  source_table: sourceTable,
                  parent_id: details.document.parent_id || recordId,
                }, { timeoutMs: 20000 });
                ({ details, citedIds: pageCitedIds } = withFullText(details, fullText, citedIds));
              } catch (fullErr) {
                console.warn('[Citation Endpoint] Full text not read:', fullErr.message);
              }
            }
            // A commentary: the whole section as printed, with its footnotes linked and the other
            // sections of its chapter one click away.
            if (/commentary/i.test(String(sourceTable))) {
              const section = commentarySection(recordId);
              if (section) ({ details, citedIds: pageCitedIds } = withCommentaryText(details, section, citedIds));
            }
            // The whole record is shown, with the words the answer relies on highlighted and the
            // page opened at them (the same in the panel and in a tab of its own).
            const pageOptions = {
              theme, citedIds: pageCitedIds, highlightText: highlight, claim, embed,
              author: params.get('author') || '',
              title: params.get('title') || '',
            };
            const prepared = prepareCitation(details, pageOptions);
            const spans = await extractSupportSpans({
              claims: claim,
              paragraphs: prepared.candidates.map(i => wordsOf(prepared.paras[i].text)),
              models: highlightModels(),
            });
            htmlResponse = renderCitationPage(details, { ...pageOptions, prepared, marks: spans.ranges });
          }

          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(htmlResponse);
        } catch (error) {
          console.error('[Citation Endpoint] Error:', error);
          res.writeHead(500, { 'Content-Type': 'text/html' });
          res.end(`<h1>500 Internal Server Error</h1><p>${escapeHTML(error.message)}</p>`);
        }
        return;
      }

      // The book PDFs are kept on this server (books/ folder) and sent with range support.
      if (path.startsWith('/api/book-file/') && (req.method === 'GET' || req.method === 'HEAD')) {
        // Readers see the cited pages only (/api/book-view); the whole book is not downloadable.
        if (String(process.env.BOOK_PDF_DOWNLOAD || 'false').toLowerCase() !== 'true') {
          res.writeHead(403, { 'Content-Type': 'text/plain' });
          res.end('The book is shown page by page from the cited passage.');
          return;
        }
        try {
          const name = decodeURIComponent(path.slice('/api/book-file/'.length));
          if (!sendLocalBook(req, res, name)) {
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            res.end('Book PDF not found');
          }
        } catch (bookErr) {
          console.error('[Book File] Error:', bookErr.message);
          if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain' });
          res.end('Unable to read the book PDF');
        }
        return;
      }

      if ((path === '/api/view-pdf' || path === '/api/pdf') && req.method === 'GET') {
        try {
          const urlParsed = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
          const params = urlParsed.searchParams;
          const fileName = (params.get('file') || params.get('fileName') || params.get('file_name') || '').trim();
          const page = String(parseInt(params.get('page') || params.get('page_number') || '1', 10) || 1);
          const highlight = params.get('highlight') || params.get('text') || params.get('excerpt') || '';

          // Links from older chats: open the cited page in the book viewer, not the whole PDF.
          if (String(process.env.BOOK_PDF_DOWNLOAD || 'false').toLowerCase() !== 'true') {
            const viewParams = new URLSearchParams({ file: fileName, page });
            if (highlight) viewParams.set('q', highlight.slice(0, 900));
            res.writeHead(302, { 'Location': `/api/book-view?${viewParams.toString()}` });
            res.end();
            return;
          }

          const pdf = await checkBookPdf(fileName);
          if (pdf.available) {
            const fileUrl = await bookPdfUrl(pdf);
            res.writeHead(302, { 'Location': `${fileUrl}#page=${page}` });
            res.end();
            return;
          }

          // The PDF cannot be served (not in books/ and not in S3): show the same book
          // page as text instead of an S3 error.
          console.warn(`[PDF Endpoint] PDF unavailable for "${fileName}" (${pdf.reason}). Falling back to the book page text view.`);
          const fallbackParams = new URLSearchParams({ sourceTable: 'CLA Books', file: fileName, page });
          const theme = params.get('theme');
          if (theme) fallbackParams.set('theme', theme);
          if (highlight) fallbackParams.set('highlight', highlight.slice(0, 1500));
          res.writeHead(302, { 'Location': `/api/citation?${fallbackParams.toString()}` });
          res.end();
        } catch (pdfErr) {
          console.error('[PDF Endpoint] Error:', pdfErr.message);
          res.writeHead(500, { 'Content-Type': 'text/html' });
          res.end(`<h1>500 Internal Server Error</h1><p>Unable to open requested PDF: ${escapeHTML(pdfErr.message)}</p>`);
        }
        return;
      }

      if (path === '/api/llm/health' && req.method === 'GET') {
        setJsonHeaders(res, 200);
        res.end(JSON.stringify(getProviderHealth()));
        return;
      }

      if (path === '/api/llm/generate' && req.method === 'POST') {
        const lf = await getLogfire();

        try {
          const payload = await getRequestBody(req);
          const provider = payload.provider || settings.DEFAULT_LLM_PROVIDER;
          const model = payload.model || 'default';

          const requestMetadata = req.requestContext ? {
            requestId: req.requestContext.requestId,
            sessionId: req.requestContext.sessionId,
            messageId: req.requestContext.messageId,
          } : {};

          const response = await lf.span(
            'LLM generation request',
            {
              provider,
              model,
              message_count: payload.messages?.length || 0,
              ...requestMetadata,
            },
            {},
            async () => {
              const llm = getLLMProvider(provider, payload.model);

              return traceLLMGeneration(
                {
                  provider,
                  model: payload.model || llm.defaultModel || 'default',
                  messageCount: payload.messages?.length || 0,
                  messages: payload.messages || [],
                  systemPrompt: payload.systemPrompt || '',
                  requestContext: req.requestContext,

                  generate: async () => {
                    return llm.generate({
                      systemPrompt: payload.systemPrompt || '',
                      messages: payload.messages || [],
                      temperature: payload.temperature,
                      maxTokens: payload.maxTokens,
                      modelOverride: payload.modelOverride,
                      requestContext: req.requestContext,
                    });
                  },
                },
                { metadata: requestMetadata }
              );
            }
          );

          lf.info('LLM generation completed', {
            provider,
            model,
            ...requestMetadata,
          });

          setJsonHeaders(res, 200);
          res.end(JSON.stringify(response));
        } catch (error) {
          lf.reportError(
            'LLM generation failed',
            error
          );

          setJsonHeaders(res, 500);
          res.end(JSON.stringify({
            error: error.message || 'LLM request failed.'
          }));
        }

        return;
      }

      if (path === '/api/ask/progress' && req.method === 'GET') {
        const urlParsed = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
        const requestId = urlParsed.searchParams.get('requestId');
        if (!requestId) {
          setJsonHeaders(res, 400);
          res.end(JSON.stringify({ error: 'requestId parameter is required.' }));
          return;
        }

        const progress = getRequestProgress(requestId);
        setJsonHeaders(res, progress ? 200 : 404);
        res.end(JSON.stringify(progress || { requestId, status: 'not_found', stageIndex: 0, currentStage: 'queued', message: 'Preparing your response', steps: [] }));
        return;
      }

      const progressRouteMatch = path.match(/^\/api\/ask\/progress\/([^/]+)$/);
      if (progressRouteMatch && req.method === 'GET') {
        const requestId = decodeURIComponent(progressRouteMatch[1]);
        const progress = getRequestProgress(requestId);
        setJsonHeaders(res, progress ? 200 : 404);
        res.end(JSON.stringify(progress || { requestId, status: 'not_found', stageIndex: 0, currentStage: 'queued', message: 'Preparing your response', steps: [] }));
        return;
      }

      if (path === '/api/ask' && req.method === 'POST') {
        let askPayload;
        try {
          askPayload = await getRequestBody(req);
        } catch (error) {
          setJsonHeaders(res, 400);
          res.end(JSON.stringify({ error: 'The request body is not valid JSON.' }));
          return;
        }
        // Wrap entire RAG request in comprehensive tracing
        const executeRAGRequest = async () => {
          const payload = await getRequestBody(req);
          const requestId = payload?.requestId || payload?.request_id || null;
          req.requestContext = createRequestContext({
            sessionId: payload?.session_id || null,
            messageId: null,
            requestId,
          });
          const question = payload.question;
          // Distinguishes real end-user chatbot traffic from internal callers
          // (currently: the Golden Dataset offline benchmark runner, which
          // drives this same endpoint in a loop) so evaluations they produce
          // never mix into the live Online Eval view — see requestSource use
          // in buildEvaluationResultDocument below.
          const requestSource = payload?.source === 'golden_dataset' ? 'golden_dataset' : 'cla_chat';

          if (!question || typeof question !== 'string' || !question.trim()) {
            setJsonHeaders(res, 400);
            res.end(JSON.stringify({ error: 'Question parameter is required and cannot be empty.' }));
            return;
          }

          const progressRequestId = requestId || req.requestContext?.requestId || `req-${randomUUID()}`;
          req.requestContext.requestId = progressRequestId;
          updateRequestProgress(progressRequestId, {
            stageIndex: 0,
            currentStage: 'queued',
            message: 'Preparing your response...',
            status: 'in_progress',
          });

          console.log(`[RAG Endpoint] Received question: "${question.trim()}"`);

          // Conversational Contextualizer: rephrase follow-up questions using session history
          const { contextualizeUserQuery } = require('./contextualizer');
          const contextualResult = await contextualizeUserQuery({
            question: question.trim(),
            chatHistory: payload.history || payload.chatHistory || [],
            earlierQuestions: Array.isArray(payload.earlier_questions) ? payload.earlier_questions : null,
            db,
            sessionId: req.requestContext.sessionId,
            project: payload.project_context || null
          });

          const activeQuery = contextualResult.standaloneQuery || question.trim();
          const chatSessionHistory = contextualResult.history || [];
          req.askMeta = {
            standaloneQuestion: activeQuery,
            instruments: [],
            isFollowUp: Boolean(contextualResult.isFollowUp),
            followUpType: contextualResult.isFollowUp ? (contextualResult.followUpType || 'follow_up') : null,
          };

          // Query expansion does not depend on the safety check, so both run at once; the
          // expansion result is only used once the question has been cleared.
          const { expandLegalQuery: startExpansion } = require('./agentSystem');
          const expansionPromise = startExpansion(activeQuery);
          expansionPromise.catch(() => {});

          // Questions that ask for a complete list (by author, by date, which books) are
          // answered from the catalogue as well as by search.
          const catalogueIntent = (Array.isArray(payload.attachments) && payload.attachments.length) ? null : detectCatalogueIntent(activeQuery);
          const cataloguePromise = catalogueIntent
            ? runCatalogue(catalogueIntent.params, catalogueIntent.label, runPythonAction).catch((error) => {
              console.warn(`[Catalogue] ${error.message}`);
              return null;
            })
            : Promise.resolve(null);

          // A case named in the question ("Bentley Stevens v Jones") is looked up word for word
          // in the books' full text and in the case-law titles: a party name has little meaning
          // for semantic search to match.
          const caseNames = detectCaseNames(activeQuery);
          const casePromise = caseNames.length
            ? Promise.all([
              runPythonAction({ action: 'book_phrase_passages', phrases: caseNames, limit: 6 }).catch((error) => {
                console.warn(`[Case lookup] Books: ${error.message}`);
                return [];
              }),
              runCatalogue({ tables: ['Caselaws'], title_contains: caseNames[0].replace(/\s+v\s+/i, ' '), limit: 8 }, `case law titled "${caseNames[0]}"`, runPythonAction).catch(() => null),
            ]).then(([bookPassages, caseLaw]) => {
              const passages = [...(caseLaw && caseLaw.result.total ? caseLaw.passages : []), ...(Array.isArray(bookPassages) ? bookPassages : [])];
              console.log(`[Case lookup] ${caseNames.join(' | ')}: ${caseLaw ? caseLaw.result.total : 0} case-law title(s), ${Array.isArray(bookPassages) ? bookPassages.length : 0} book page(s)`);
              return passages;
            })
            : Promise.resolve([]);
          if (contextualResult.isFollowUp) {
            console.log(`[RAG Endpoint] Follow-up query detected. Contextualized query: "${activeQuery}"`);
          }

          const attachmentContext = buildAttachmentContextBlock(payload.attachments);
          if (attachmentContext) {
            console.log(`[RAG Endpoint] Using ${payload.attachments.length} attachment(s) as supplementary context.`);
          }

          const serverLogs = [];

          // Run guardrails early to avoid expensive operations for blocked requests.
          let guardrailResult = null;
          const guardrailStartedAt = Date.now();
          try {
            const { checkGuardrails } = require('./guardrails');
            guardrailResult = await traceGuardrails({
              question: activeQuery,
              checkGuardrails: async () => {
                return await checkGuardrails(activeQuery);
              },
              requestContext: req.requestContext,
              metadata: {
                component: 'guardrails',
                requestId: req.requestContext.requestId,
                sessionId: req.requestContext.sessionId,
              },
            });

            const guardrailTimeMs = Date.now() - guardrailStartedAt;
            serverLogs.push({
              step: 1,
              agent: 'Safety Guardrail Agent',
              title: 'Step 1: Safety & Compliance Check',
              status: guardrailResult?.action === 'RESPOND' ? 'blocked' : 'completed',
              timeMs: guardrailTimeMs,
              provider: 'groq',
              model: 'llama-3.3-70b-versatile',
              agentRole: 'Intent Router & Safety Filter',
              agentMandate: 'Acts as the first line of defense. Classifies the user message into one of five routes: OFF_TOPIC (not Indian corporate/commercial law), JAILBREAK (attempts to extract prompts or break rules), SENSITIVE (personal legal advice or harmful content), DIALOG (greetings/help/bye), or LEGAL (genuine legal research). Blocks non-LEGAL queries immediately before any retrieval or generation runs.',
              agentInput: 'Raw user question (verbatim)',
              agentOutput: 'Route decision (LEGAL / OFF_TOPIC / JAILBREAK / SENSITIVE / DIALOG). If LEGAL, passes to Query Expansion Agent.',
              summary: guardrailResult?.action === 'RESPOND'
                ? `Safety system flagged query in category "${guardrailResult.category || 'policy'}". Workflow stopped.`
                : 'Checked user question for safety, tone, and corporate law relevance. Approved to proceed.',
              details: {
                action: guardrailResult?.action || 'PASS',
                category: guardrailResult?.category || guardrailResult?.route || 'PASS',
                response: guardrailResult?.response || null,
              },
            });

            if (guardrailResult) {
              console.log('[NeMo Guardrails] Action:', guardrailResult.action, 'Category:', guardrailResult.category);
              if (guardrailResult.action === 'RESPOND') {
                console.log('[RAG Endpoint] Guardrail handled request. Skipping retrieval and generation.');

                // Guardrail-blocked turns never reach retrieval/generation, so
                // there's no context or answer to run RAGAS against — persist
                // with a distinct 'blocked' status and null metrics instead of
                // scoring nothing. Still recorded so every chatbot question
                // (not just the ones that hit cache/DB) shows up in Online Eval.
                try {
                  const guardrailEvaluation = {
                    faithfulness: null,
                    faithfulnessReason: 'Guardrail blocked query: zero chunks retrieved.',
                    contextPrecision: null,
                    contextPrecisionReason: 'Guardrail blocked query: zero chunks retrieved.',
                    contextRecall: null,
                    contextRecallReason: 'Guardrail blocked query: zero chunks retrieved.',
                    answerRelevancy: null,
                    answerRelevancyReason: 'Guardrail blocked query: zero chunks retrieved.',
                    piiLeakage: null,
                    piiLeakageReason: 'Guardrail blocked query: zero chunks retrieved.',
                    overallScore: null,
                    status: 'blocked',
                  };

                  const guardrailDocument = buildEvaluationResultDocument({
                    requestContext: req.requestContext,
                    question: question.trim(),
                    answer: guardrailResult.response || null,
                    evaluation: guardrailEvaluation,
                    provider: null,
                    model: null,
                    contexts: [],
                    evaluationStatus: 'blocked',
                    metadata: { guardrailCategory: guardrailResult.category || guardrailResult.route || null },
                    source: requestSource,
                    serverLogs,
                  });
                  persistEvaluationResult(db, guardrailDocument, io).catch((persistError) => {
                    console.error('[RAG Endpoint] Failed to persist guardrail-blocked evaluation:', persistError);
                  });
                } catch (buildError) {
                  console.error('[RAG Endpoint] Failed to build guardrail-blocked evaluation document:', buildError);
                }

                updateRequestProgress(progressRequestId, {
                  stageIndex: 5,
                  currentStage: 'completed',
                  message: 'Finalizing your response...',
                  status: 'completed',
                });

                setJsonHeaders(res, 200);
                res.end(JSON.stringify({
                  answer: guardrailResult.response || 'Your request cannot be processed.',
                  route: guardrailResult.route || guardrailResult.category || 'REFUSE',
                  guardrail: {
                    triggered: true,
                    category: guardrailResult.category || guardrailResult.route
                  },
                  suggestions: [],
                  sources: [],
                  searchResults: [],
                  evaluation: null
                }));
                return;
              }
            }
          } catch (gErr) {
            console.error('[RAG Endpoint] Guardrails error:', gErr?.message || gErr);
            updateRequestProgress(progressRequestId, {
              stageIndex: 5,
              currentStage: 'completed',
              message: 'Finalizing your response...',
              status: 'failed',
            });
            await traceError({
              errorType: 'GuardrailsError',
              errorMessage: gErr?.message || String(gErr),
              component: 'guardrails',
              requestId: req.requestContext.requestId,
              sessionId: req.requestContext.sessionId,
            });
            setJsonHeaders(res, 500);
            res.end(JSON.stringify({ error: 'Guardrails check failed.' }));
            return;
          }
          let results;
          let queryExpansionResult = null;
          // Status lines about this question for the chat's loading area (progressNotes.js).
          const progressShown = new Set();
          const progressTopic = () => provisionsIn(`${activeQuery} ${queryExpansionResult?.expandedQuery || ''}`)[0] || '';
          let retrievalStartedAt = null;
          let retrievalTimeMs = null;
          // Instruments whose newer amendments were looked up for this question (addNewerAmendments).
          const seenInstruments = new Map();

          try {
            // ----------------------------------------------------------
            // Query Expansion Agent
            // ----------------------------------------------------------
            // Expand the user's legal query before retrieval.
            // If expansion fails, expandLegalQuery() safely falls back
            // to the original user question.
            const { expandLegalQuery } = require('./agentSystem');

            updateRequestProgress(progressRequestId, {
              stageIndex: 1,
              currentStage: 'understanding',
              message: 'Understanding your question',
              status: 'in_progress',
            });

            const expansionStartedAt = Date.now();
            const queryExpansion = await traceQueryExpansion({
              originalQuestion: activeQuery,
              expandLegalQuery: async () => {
                return await expansionPromise;
              },
              requestContext: req.requestContext,
              metadata: {
                component: 'query_expansion',
                requestId: req.requestContext.requestId,
                sessionId: req.requestContext.sessionId,
              },
            });
            const expansionTimeMs = Date.now() - expansionStartedAt;
            queryExpansionResult = queryExpansion;

            const expandedQuery =
              queryExpansion.expandedQuery || activeQuery;
            req.askMeta.instruments = splitInstruments(queryExpansion.primaryAct).slice(0, 3);

            const expansionKeywords =
              Array.isArray(queryExpansion.keywords)
                ? queryExpansion.keywords
                : [];

            serverLogs.push({
              step: 2,
              agent: 'Query Expansion Agent',
              title: 'Step 2: Query Expansion & Legal Understanding',
              status: 'completed',
              timeMs: expansionTimeMs,
              provider: queryExpansion.provider || 'deepseek',
              model: queryExpansion.model || settings.DEEPSEEK_PRO_MODEL || 'deepseek-v4-pro',
              agentRole: 'Legal NLP & Semantic Enrichment Specialist',
              agentMandate: 'Transforms the raw user question into a canonical, statutory-enriched query paragraph optimized for hybrid (Dense Vector + BM25) retrieval. Maps informal or misspelled terms to exact statutory titles (e.g. "company act" → "Companies Act, 2013"), bridges section numbers to their topic names (e.g. Section 135 ↔ CSR), and extracts structured metadata filters (Act, Regulator, Court). Never answers the question — solely enriches it for the retrieval engine.',
              agentInput: 'Classified user question (route = LEGAL) from Safety Guardrail Agent',
              agentOutput: 'EXPANDED_QUERY (rich canonical paragraph), KEYWORDS (statutory terms list), SUGGESTED_FILTERS (Act/Regulator/Court), CLARIFYING_QUESTION (if needed)',
              summary: 'Analyzed your question and expanded it with key Indian statutory section numbers, legal synonyms, and technical keywords for maximum database coverage.',
              details: {
                originalQuery: question.trim(),
                expandedQuery: expandedQuery,
                keywords: expansionKeywords,
                suggestedFilters: queryExpansion.suggestedFilters || 'None',
              },
            });

            console.log(
              '[RAG Endpoint] Query expansion result:',
              {
                originalQuery: question.trim(),
                expandedQuery,
                keywords: expansionKeywords,
                inferredSections: queryExpansion.inferredSections || [],
                primaryAct: queryExpansion.primaryAct || null,
                actFilter: queryExpansion.actFilter || null,
                currencyRequirement: queryExpansion.currencyRequirement || '',
                suggestedFilters:
                  queryExpansion.suggestedFilters || ''
              }
            );

            // Build a retrieval query using the expanded legal query
            // together with the extracted legal keywords.
            const retrievalQuery = [
              expandedQuery,
              ...expansionKeywords
            ]
              .filter(Boolean)
              .join(' ');

            console.log(
              `[RAG Endpoint] Retrieval query: "${retrievalQuery}"`
            );

            // Prioritized legal document retrieval: Legislation table (max 3-4 chunks) + all other tables (max 5 chunks)
            updateRequestProgress(progressRequestId, {
              stageIndex: 2,
              currentStage: 'retrieving',
              message: 'Finding relevant information',
              status: 'in_progress',
              notes: notesFromQuestion(activeQuery, queryExpansionResult || {}).filter((note) => !progressShown.has(note) && progressShown.add(note)),
            });
            retrievalStartedAt = Date.now();
            results = await traceRetrieval({
              query: retrievalQuery,
              topK: 9,
              performSearch: async () => {
                return await performPrioritizedLegalSearch(
                  retrievalQuery,
                  activeQuery,
                  expansionKeywords,
                  queryExpansion.inferredSections || [],
                  queryExpansion.primaryAct || null,
                  {
                    expandedQuery,
                    definedTerms: queryExpansion.definedTerms || [],
                    currencyMode: queryExpansion.currencyRequirement || '',
                  }
                );
              },
              requestContext: req.requestContext,
              metadata: {
                component: 'prioritized_retrieval',
                requestId: req.requestContext.requestId,
                sessionId: req.requestContext.sessionId,
              },
            });
            // Amendments notified after the consolidated text of a cited instrument.
            if (Array.isArray(results) && results.length) {
              const amendments = await addNewerAmendments(results, {
                primaryAct: splitInstruments(queryExpansion.primaryAct)[0] || null,
                mode: queryExpansion.currencyRequirement || '',
                question: activeQuery,
                seenInstruments,
              });
              if (amendments.length) results.push(...amendments);
            }
            retrievalTimeMs = Date.now() - retrievalStartedAt;

            const legislationResults = results?.legislationResults || [];
            const otherResults = results?.otherResults || [];
            const candidateCount = results?.candidateCount || 0;

            serverLogs.push({
              step: 3,
              agent: 'Document Retrieval & Legal Reranker Agent',
              title: 'Step 3: Database Search & Prioritized Legal Reranking',
              status: Array.isArray(results) && results.length > 0 ? 'completed' : 'failed',
              timeMs: retrievalTimeMs,
              provider: 'FastEmbed / Cohere Reranker',
              model: 'text-embedding-3-large',
              agentRole: 'Multi-Table Retrieval & Per-Table Reranker',
              agentMandate: 'Searches all 8 legal source tables (Article, Caselaw, Circular, Commentary, Procedure, Legislation, Notification, Query) using the expanded query. Applies a per-table cap of top 5 most relevant chunks per table, ensuring balanced coverage across all source types. Uses Cohere Rerank API (v3.5) for semantic relevance scoring, with a local heuristic reranker as fallback.',
              agentInput: 'Expanded legal query + keywords from Query Expansion Agent',
              agentOutput: 'Ranked list of top-5 chunks per source table, passed as context to the CLA Legal Advisor Agent',
              summary: `Per-table retrieval: top 5 chunks from Legislation + top 5 per other table (${otherResults.length} chunks across other tables). Total ${results.length} verified legal sources fed to answer generation.`,

              details: {
                retrievalQuery: retrievalQuery,
                candidatesFound: candidateCount,
                legislationCount: legislationResults.length,
                otherTablesCount: otherResults.length,
                topRerankedCount: results.length,
                topSourcesPreview: Array.isArray(results) ? results.map((r, idx) => ({
                  rank: idx + 1,
                  table: r.source_table || 'Unknown',
                  title: r.doc_title || 'Untitled',
                  sections: r.sections || 'General',
                  score: r.backend_relevance_score ? Number(r.backend_relevance_score).toFixed(2) : '—'
                })) : []
              },
            });

            console.log(
              `[RAG Endpoint] Retrieved ${candidateCount} candidates (${legislationResults.length} legislation + ${otherResults.length} other tables) and reranked to ${results.length} results.`
            );

            const retrievalLogDocument = buildRetrievalLogDocument({
              requestContext: req.requestContext,
              query: retrievalQuery,
              retrievalTime: null,
              topK: Array.isArray(results) ? results.length : null,
              retrievedChunks: Array.isArray(results)
                ? results.map((result, index) => ({
                  chunkId: result?.chunk_id || result?.chunkId || null,
                  documentId: result?.doc_id || result?.documentId || result?.source || null,
                  rank: index + 1,
                  similarityScore: result?.score ?? result?.similarity_score ?? null,
                  content: result?.chunk_text || result?.content || result?.text || null,
                }))
                : [],
            });

            persistRetrievalLog(db, retrievalLogDocument).catch((error) => {
              console.error('[Retrieval] Background logging failed:', error);
            });

            console.log(
              '[RAG Endpoint] Backend reranked results:',
              results.map((result, index) => ({
                rank: index + 1,
                title: result.doc_title || 'Untitled',
                sections: result.sections || null,
                backend_relevance_score:
                  result.backend_relevance_score,
                retrieval_score:
                  result.score || result.rrf_score || null
              }))
            );
          } catch (searchErr) {
            console.error('[RAG Endpoint] Search execution failed:', searchErr);
            setJsonHeaders(res, 500);
            res.end(JSON.stringify({ error: 'Failed to search legal documents database.' }));
            return;
          }

          // ------------------------------------------------------------------
          // Reasoning Agent (backend/reasoningAgent.js)
          // ------------------------------------------------------------------
          // Works on the client's Reasoning Layer System Prompt: reasons through the question,
          // searches further with its two tools (starting from the first retrieval pass above)
          // and writes the answer. If it fails, the single-pass answer writer below answers
          // from the first retrieval pass, so the user always gets a reply.
          let reasoning = null;
          if (settings.REASONING_AGENT_ENABLED) {
            updateRequestProgress(progressRequestId, {
              stageIndex: 3,
              currentStage: 'reviewing',
              message: 'Reasoning through the law',
              status: 'in_progress',
              notes: notesFromPassages(Array.isArray(results) ? results : [], progressShown, { topProvision: progressTopic() }),
            });
            const reasoningStartedAt = Date.now();
            let reasoningError = null;
            try {
              const authorityContext = {
                primaryAct: splitInstruments(queryExpansionResult?.primaryAct)[0] || null,
                mode: queryExpansionResult?.currencyRequirement || '',
                question: activeQuery,
                seenInstruments,
              };
              const catalogue = await cataloguePromise;
              if (catalogue) {
                console.log(`[Catalogue] ${catalogueIntent.kind} "${catalogueIntent.label}": ${catalogue.result.total} record(s), ${catalogue.passages.length} passage(s)`);
              }
              const exactCasePassages = await casePromise;
              // A question about the commentary gets the whole section, not the slice that matched.
              const firstPass = kindsAskedFor(activeQuery).has('commentary')
                ? withWholeCommentary(Array.isArray(results) ? results : [])
                : (Array.isArray(results) ? results : []);
              reasoning = await runReasoningAgent({
                question,
                standaloneQuestion: activeQuery,
                expansion: queryExpansionResult || {},
                initialPassages: [...exactCasePassages, ...(catalogue ? catalogue.passages : []), ...firstPass],
                catalogueListing: catalogue ? catalogue.listing : '',
                onTextDelta: typeof req.onAnswerDelta === 'function' ? req.onAnswerDelta : null,
                history: chatSessionHistory,
                projectContext: projectBlock(payload.project_context, { answerChars: 1500, gistChars: 320 }),
                followUpType: contextualResult.isFollowUp ? (contextualResult.followUpType || 'follow_up') : null,
                attachmentContext,
                requestContext: req.requestContext,
                search: (requests) => runReasoningToolSearches(requests, authorityContext),
                onProgress: (message, detail = {}) => updateRequestProgress(progressRequestId, {
                  stageIndex: 3,
                  currentStage: 'reviewing',
                  message,
                  status: 'in_progress',
                  notes: notesFromPassages(detail.passages || [], progressShown, { topProvision: progressTopic() }),
                }),
              });
            } catch (error) {
              reasoningError = error;
              console.error('[Reasoning Agent] Failed; answering with the single-pass writer instead:', error?.message || error);
            }
            const reasoningTimeMs = Date.now() - reasoningStartedAt;
            const reasoningTrace = reasoning?.trace || null;
            if (reasoningTrace) {
              console.log(`[Reasoning Agent] ${reasoningTrace.provider}/${reasoningTrace.model}: ${reasoningTrace.rounds} turns, ${reasoningTrace.searches.length} searches, ${reasoningTrace.passages} passages, ${reasoningTimeMs} ms, usage ${JSON.stringify(reasoningTrace.usage)}, turns ${JSON.stringify(reasoningTrace.turns || [])}`);
            }

            serverLogs.push({
              step: 4,
              agent: 'Reasoning Agent',
              title: 'Step 4: Legal Reasoning, Further Research & Answer',
              status: reasoning ? 'completed' : 'failed',
              timeMs: reasoningTimeMs,
              provider: reasoningTrace?.provider || settings.REASONING_AGENT_PROVIDER,
              model: reasoningTrace?.model || settings.REASONING_AGENT_MODEL,
              agentRole: 'Reasoning layer: senior-associate legal research method (Reasoning Layer System Prompt)',
              agentMandate: 'Classifies and frames the question, fixes the relevant date, maps every route, finds and reads the anchor provision and its definitions, searches the primary database and the books for what the first pass lacks (replacing instruments, amendments, subordinate law, appellate decisions), weighs authority and currency, applies the law to the facts element by element and writes the answer in the Part C format with pinpoint citations.',
              agentInput: 'User question + Query Expansion analysis + first retrieval pass (ranked by authority and currency)',
              agentOutput: 'Structured legal answer with [N] citations, a Sources list with weight tags, and follow-up questions',
              summary: reasoning
                ? `Reasoned through the question in ${reasoningTrace.rounds} turn(s) with ${reasoningTrace.searches.length} further search(es); ${reasoningTrace.passages} passages reviewed.`
                : `Reasoning Agent unavailable (${reasoningError?.message || 'unknown error'}); the answer was written by the single-pass answer writer from the first retrieval pass.`,
              details: {
                searches: reasoningTrace?.searches || [],
                rounds: reasoningTrace?.rounds || 0,
                passagesReviewed: reasoningTrace?.passages || 0,
                usage: reasoningTrace?.usage || null,
                reasoningEffort: settings.REASONING_AGENT_EFFORT,
                error: reasoningError?.message || null,
              },
            });

            if (reasoning) {
              // From here on the passages the agent saw are the numbered sources: [N] in its
              // answer is reasoning.passages[N - 1].
              const selectionStats = results?.selectionStats || null;
              results = reasoning.passages;
              results.selectionStats = selectionStats;
            }
          }

          try {
            if ((!results || results.length === 0) && !attachmentContext) {
              console.log('[RAG Endpoint] No documents matched the query and no attachment context available.');
              setJsonHeaders(res, 200);
              res.end(JSON.stringify({
                answer: 'I could not find authority on this in the CLAOnline database. Please try rephrasing or narrowing your question.',
                sources: []
              }));
              return;
            }

            console.log(`[RAG Endpoint] Found ${results.length} matching document chunks. Generating answer...`);

            // Numbered search context: "[Source N]" is results[N - 1], which is how the
            // inline citation markers are mapped back to sources after generation.
            const contextBlock = buildContextBlock(results);

            // Build Grounded LLM Prompt
            const attachmentPromptRules = attachmentContext
              ? `\n\nThe user has also attached one or more documents (see ATTACHED DOCUMENT CONTEXT below). You may draw on their content, but only to the extent it concerns corporate/commercial law matters within your scope as CLA. If an attached document is unrelated to corporate law (e.g. personal, unrelated business, or off-topic content), disregard it and rely on the Search Context alone. Do not use numbered citation tags like [1] for attached document content — those are reserved for the Search Context sources; refer to attached material in prose instead (e.g. "the agreement you attached").`
              : '';

            const { loadAgentPrompts } = require('./agentSystem');
            const agentPrompts = loadAgentPrompts();
            const baseSummarizerPrompt = agentPrompts.Content_Summarizer_Agent || `You are a professional legal research assistant for Indian corporate and commercial law. Answer STRICTLY from the Search Context only — never from your own knowledge. Read ALL chunks and combine relevant information into one answer. Write in a clean, flowing legal-memo style: start directly with a 2-3 sentence legal answer, use bold thematic section headers, cite [Source N] inline (max 1-2 citations per bracket), and end with "This is legal research, not legal advice. Please verify against the primary source." Only output "I could not find authority on this in the CLAOnline database." if every chunk is completely unrelated to the question.`;

            const formattingRules = `

OUTPUT RULES FOR THIS CONVERSATION (these override anything above that conflicts with them):
The user message holds the question and a Search Context of numbered passages, each starting with "[Source N]". Those passages are the only material you may answer from.

1. CITATIONS. End every sentence or list item that states law, a holding, a procedural step or a fact taken from the Search Context with the number of the passage it came from, in square brackets, e.g. "...by special resolution [3]." Use the number N from that passage's "[Source N]" label. Cite only the passage that actually states the point; when two passages state it, write [3][7]. Never cite a passage only because it is on the same topic, never invent a number, and never write a range or a long run of numbers. A sentence that merely links or sums up points already cited needs no marker. Do not put a source's title or file name in place of the marker, and do not write a "Sources" or "Sources Used" list: the interface shows the numbered sources under your answer.
1A. AUTHORITY AND CURRENCY. Each passage has a Type and usually an "Authority:" line; some have a "Currency:" line. State what the law is from primary law (the Act, Rules or Regulations, then notifications and circulars) and cite that passage. A passage headed "Statutory definition of:" is the complete definition with its provision number: quote or closely follow it. Commentary, articles, books, expert queries and regulator papers are not law: use them only to explain, never as the citation for what a provision says, and never take a number, threshold, time limit or list from them. Where passages conflict, the newer effective primary text wins. State each provision in one version only, the one in force now: where an amendment changes the current text, give the amended wording, never the old and the new together, and never wording a passage says was substituted or omitted ("for the words X ...", "prior to substitution it read as"). Never state as current law anything from a passage whose Currency line says it concerns a replaced instrument or pre-dates the governing one, and do not add how the law used to read unless the question asks.
1B. ANSWER FIRST, THEN STOP. The first sentence of the Summary answers the question or states the governing provision with its number. Synthesise by legal point; never go through the passages one by one. Where a book or article passage (its heading gives the "Author:") explains a point the answer makes, name that author in the sentence, for example "Dr. K R Chandratre, in *Legal Doctrines & Principles*, explains that ... [Source 5]"; credit an author only with what that passage says. CLA's own Guide to Companies Act 2013 names no author. Do not add obligations, compliance steps, penalties, rationale or history that the question did not ask for. Before each sub-heading ask whether the question asked for it; if it did not, leave it out (asked when a duty arises, do not go on to how it is discharged). A single-issue question takes about 150 to 350 words and never more than 400. Summarise a long statutory list by the kinds of item in it, naming only the items the question turns on, unless the question asks for the list itself.
1C. DEFINITIONS. For "who is / what is / is X a ..." questions: give the statutory definition first with its provision number; then, in the order the definition uses them, explain each defined term inside it that is needed to apply it, each with its own provision number (for example insider -> connected person, including persons deemed connected -> unpublished price sensitive information). Where a definition deems a class of persons or things to fall within the term, always say so and say what kind of persons they are, even when you do not list them all. Define a term before discussing restrictions on it. For a status question ("is X a ...?") state the definition's limbs and go into a defined term only as far as the status turns on it: do not set out every deemed category or listed item. Only the limbs written in a definition are categories of the defined term: a class created elsewhere for compliance purposes (such as persons designated under a code of conduct) is a compliance category whose members fall within the definition only if they meet one of its limbs. Never call such a class a type, category or sub-set of the defined term. For any other kind of question (a threshold, a time limit, a procedure, a consequence) do not add a section of definitions: use a defined term's meaning only in the sentence that needs it.
2. STRUCTURE. Use these main headings, each on its own line in exactly this form: "## Summary" (the answer in two to four sentences), then "## Analysis" (the reasoning, with each sub-heading on its own line as "### Sub-heading text"), then "## Assumptions" only if the answer turns on a fact the question does not give, so that a different fact would change the outcome (for example, an exception would apply if the facts were otherwise): state the fact assumed and what follows if it is otherwise. Never list as an assumption that the transaction is genuine or is what the question describes, a distinction or characterisation the Analysis already draws, or a general caveat; if there is no such fact, leave the Assumptions heading out. Never use bold text as a heading, never add any other "##" heading, and never write a "Position" line or a "Route map". Make each point once: do not restate the Summary in the Analysis or end with a recap.
3. STANDALONE ANSWER. Write a finished piece of legal analysis for the reader. Never describe how it was produced: do not mention "the database", "the sources provided", "the retrieved material", "the context", source agents, or what was or was not found, and do not write about gaps, missing material or what "could not be confirmed". Where the passages do not support a point, leave that point out without comment and answer the rest fully. Only if the passages do not address the core of the question at all, reply with exactly this one sentence and nothing else: "I could not find authority on this in the CLAOnline database. Please try rephrasing or narrowing your question."
4. OPENING. Begin the Summary with the legal position itself. No preamble such as "Based on...".
5. HIGHLIGHT. Wrap one to three key rules or holdings in double equal signs, e.g. ==Section 135 requires qualifying companies to spend 2% of average net profits on CSR==.
6. CLOSING. End the answer with this line: "This is legal research, not legal advice. Please verify against the primary source."
6A. LENGTH LIMIT. From the Overview heading to the end of the Conclusion: at most 400 words when the question raises one issue, at most 650 when it has two or more parts or asks for a procedure. Before you finish, count; if you are over, cut repeated points and long lists first.
7. FOLLOW-UPS. After that line, add the exact tag '---SUGGESTIONS---' followed by 3 follow-up questions the user might ask next, one per line. The user clicks one to send it as their own message, so write each in the user's voice, as a question to you: "What are the titles and dates of the 8 circulars?", never "Would you like the titles and dates of the 8 circulars?". Never offer anything or ask the user for facts.
Example:
---SUGGESTIONS---
What are the requirements for board resolutions under Section 135?
Are private companies exempt from these regulations?
What is the penalty for violating this provision?`;

            // The summarizer prompt is written for the multi-agent flow; its shared-context
            // placeholder has no content in this single-call flow, so it is removed.
            const summarizerPromptForContext = baseSummarizerPrompt.replace(/\[SHARED LEGAL CONTEXT\]\s*/g, '').replace(/\[COMMON RULES\]\s*/g, '');
            const systemPrompt = `${summarizerPromptForContext}${attachmentPromptRules}${formattingRules}`;

            const userContentParts = [`Question: ${question}`];
            if (contextBlock) {
              userContentParts.push(`Search Context:\n${contextBlock}`);
            }
            if (attachmentContext) {
              userContentParts.push(`ATTACHED DOCUMENT CONTEXT:\n${attachmentContext}`);
            }

            // Trace prompt construction (single-pass writer only; the Reasoning Agent is traced per call)
            if (!reasoning) await tracePromptConstruction({
              question: question,
              systemPrompt: systemPrompt,
              context: contextBlock || '(no retrieved context)',
              attachmentContext: attachmentContext || '(no attachments)',
              requestContext: req.requestContext,
              metadata: {
                component: 'prompt_construction',
                requestId: req.requestContext.requestId,
                sessionId: req.requestContext.sessionId,
              },
            });

            let llmResponse = null;
            let llmStartedAt = null;
            let llmTimeMs = null;
            let answerText = '';
            let suggestions = [];

            const userContent = userContentParts.join('\n\n');

            if (reasoning) {
              answerText = reasoning.answer;
              llmResponse = { provider: reasoning.trace.provider, model: reasoning.trace.model };
              llmTimeMs = reasoning.trace.timeMs;
              console.log(`[RAG Endpoint] Answer written by the Reasoning Agent (${reasoning.trace.provider}/${reasoning.trace.model}).`);
            }

            const endpointFallbackTiers = [
              { provider: 'deepseek', model: settings.DEEPSEEK_PRO_MODEL || 'deepseek-v4-pro' },
            ];

            const uniqueTiers = [];
            const seenTiers = new Set();
            for (const tier of endpointFallbackTiers) {
              const key = `${tier.provider}:${tier.model}`;
              if (!seenTiers.has(key)) {
                seenTiers.add(key);
                uniqueTiers.push(tier);
              }
            }

            let lastLLMErr = null;

            const llmMessages = [];
            if (Array.isArray(chatSessionHistory) && chatSessionHistory.length > 0) {
              for (const h of chatSessionHistory.slice(-6)) {
                llmMessages.push({
                  role: h.role === 'assistant' ? 'assistant' : 'user',
                  content: String(h.content || '').substring(0, 500)
                });
              }
            }
            llmMessages.push({ role: 'user', content: userContent });

            // The single-pass writer runs only when the Reasoning Agent did not answer.
            for (const tier of (reasoning ? [] : uniqueTiers)) {
              try {
                llmStartedAt = Date.now();
                const currentLlm = getLLMProvider(tier.provider, tier.model);

                llmResponse = await traceLLMGeneration({
                  provider: currentLlm.constructor.name,
                  model: tier.model,
                  systemPrompt: systemPrompt,
                  userContent: userContent,
                  temperature: 0.1,
                  maxTokens: 3500,
                  generate: async () => {
                    return await currentLlm.generate({
                      systemPrompt: systemPrompt,
                      messages: llmMessages,
                      temperature: 0.1,
                      maxTokens: 3500
                    });
                  },
                  requestContext: req.requestContext,
                  metadata: {
                    component: 'llm_generation',
                    requestId: req.requestContext.requestId,
                    sessionId: req.requestContext.sessionId,
                  },
                });
                llmTimeMs = Date.now() - llmStartedAt;

                const candidateText =
                  llmResponse?.content ||
                  llmResponse?.text ||
                  llmResponse?.response ||
                  llmResponse?.message?.content ||
                  llmResponse?.choices?.[0]?.message?.content ||
                  '';

                if (candidateText && candidateText.trim().length > 0) {
                  answerText = candidateText;
                  console.log(
                    '[RAG Endpoint] Raw LLM response:',
                    JSON.stringify(llmResponse, null, 2)
                  );
                  console.log(
                    '[RAG Endpoint] Extracted answer length:',
                    answerText.length
                  );
                  console.log(`[RAG Endpoint] Answer generated successfully using ${llmResponse?.provider || tier.provider} (${llmResponse?.model || tier.model}).`);
                  break;
                }

                console.warn(`[RAG Endpoint] Provider ${tier.provider} (${tier.model}) returned empty answer. Trying fallback tier...`);
              } catch (err) {
                lastLLMErr = err;
                console.warn(`[RAG Endpoint] LLM generation failed for ${tier.provider} (${tier.model}): ${err?.message || err}. Trying fallback tier...`);
              }
            }

            if (!answerText || !answerText.trim()) {
              console.error(
                '[RAG Endpoint] All LLM provider fallbacks failed or returned empty answers. RAGAS evaluation skipped.'
              );
              await traceError({
                errorType: 'LLMGenerationError',
                errorMessage: lastLLMErr?.message || 'All LLM providers returned empty answers.',
                component: 'llm_generation',
                requestId: req.requestContext.requestId,
                sessionId: req.requestContext.sessionId,
              });
              setJsonHeaders(res, 502);
              res.end(JSON.stringify({
                error: 'All LLM providers failed or returned an empty answer.',
                provider: llmResponse?.provider || settings.DEFAULT_LLM_PROVIDER,
                model: llmResponse?.model || settings.DEFAULT_LLM_MODEL
              }));
              return;
            }
            console.log('[RAG Endpoint] Answer generated successfully.');

            updateRequestProgress(progressRequestId, {
              stageIndex: 4,
              currentStage: 'preparing',
              message: 'Preparing your answer',
              status: 'in_progress',
            });

            const parsedResponse =
              parseAnswerAndSuggestions(answerText, { keepSourcesSection: Boolean(reasoning) });

            suggestions = parsedResponse.suggestions;

            // Citation and currency check: each cited sentence is compared with the passage it
            // cites. A wrong citation is corrected; a sentence no current passage supports is
            // removed before the answer is shown.
            const checkerModel = (request) => getLLMProvider('deepseek', settings.DEEPSEEK_PRO_MODEL || 'deepseek-v4-pro').generate(request);
            // Length: a draft over the word limit for its kind of question is shortened first,
            // so the citation check below runs on the text the reader will actually get.
            // A Reasoning Agent answer follows the Part C format of its own prompt, whose length
            // is set by the question (route maps, requirement sweeps), so it is not shortened.
            // Client format: Summary, Analysis, Assumptions; no Position line, no Route map, no
            // Sources section (the chat lists the cited sources itself), no repeated points.
            // "[Regulation 3(5), Source 18]" is first reduced to its passage number, so every check
            // below reads the citation (answerPresentation.js).
            const formatted = enforceAnswerFormat(plainMarkers(parsedResponse.answer));
            console.log(`[RAG Endpoint] Format: ${JSON.stringify(formatted.stats)}`);
            const condensed = reasoning
              ? { answer: normalizeAnswerStructure(formatted.answer), stats: { condensed: false, reason: 'reasoning-agent-answer' } }
              : await condenseIfLong({
                answer: normalizeAnswerStructure(formatted.answer),
                question: activeQuery,
                generate: checkerModel,
              });
            console.log(`[RAG Endpoint] Length: ${JSON.stringify(condensed.stats)}`);

            // The Sources list of a Reasoning Agent answer restates citations and adds no law,
            // so only the analysis above it goes through the sentence-by-sentence check.
            const { body: answerBody, tail: answerSourcesTail } = reasoning
              ? splitAtSources(condensed.answer)
              : { body: condensed.answer, tail: '' };

            const verificationStartedAt = Date.now();
            const verification = await verifyAnswer({
              answer: answerBody,
              results,
              question: activeQuery,
              generate: checkerModel,
            });
            if (answerSourcesTail) {
              verification.answer = `${verification.answer.trimEnd()}\n\n${answerSourcesTail}`;
            }
            const verificationTimeMs = Date.now() - verificationStartedAt;
            console.log(`[RAG Endpoint] Citation and currency check (${verificationTimeMs} ms): ${JSON.stringify(verification.stats)}`);

            serverLogs.push({
              step: 5,
              agent: 'Citation & Currency Verifier',
              title: 'Step 5: Citation Support & Legal Currency Check',
              status: verification.stats.error ? 'failed' : 'completed',
              timeMs: verificationTimeMs,
              provider: 'deepseek',
              model: settings.DEEPSEEK_PRO_MODEL || 'deepseek-v4-pro',
              agentRole: 'Second-model check of every cited sentence against the passage it cites',
              agentMandate: 'Confirms that each cited passage actually states the proposition attributed to it, that statements of what a provision says cite the primary text, and that nothing is presented as current law on the strength of superseded or pre-dating material. Corrects wrong citations and removes unsupported or outdated sentences.',
              agentInput: 'Draft answer with [Source N] markers + the numbered passages with their authority and currency labels',
              agentOutput: 'Verdict per cited sentence (SUPPORTED / WRONG_SOURCE / UNSUPPORTED / NOT_CURRENT) and the corrected answer',
              summary: verification.stats.error
                ? `Check could not be completed (${verification.stats.error}); the draft was used as written.`
                : `Checked ${verification.stats.claims} cited sentences: ${verification.stats.supported} confirmed, ${verification.stats.reattributed} citation(s) corrected, ${verification.stats.removed} sentence(s) removed.`,
              details: verification.stats,
            });

            // Keep only the sources the answer cites, number them in order of first citation, and renumber
            // the inline markers to match: [1] in the text is source 1 in the list.
            // Assumptions: only facts the question leaves open that would change the answer.
            const reviewed = await reviewAssumptions({ question: activeQuery, answer: verification.answer, generate: assumptionModel });
            if (reviewed.stats.items) console.log(`[Assumptions] ${JSON.stringify(reviewed.stats)}`);
            await addProvisionHints(reviewed.answer, results);
            const finalized = finalizeAnswer(reviewed.answer, results, { checked: !verification.stats.error });
            answerText = finalized.answer;
            const citedSources = finalized.sources;

            console.log(
              `[RAG Endpoint] Extracted ${suggestions.length} suggestions. Citations: ${JSON.stringify(finalized.stats)} from ${results.length} retrieved chunks.`
            );

            // Logged only when the single-pass writer wrote the answer; the Reasoning Agent logs its own step.
            if (!reasoning) {
              serverLogs.push({
                step: 4,
                agent: 'CLA Legal Advisor Agent',
                title: 'Step 4: CLA Answer Generation & Citation',
                status: 'completed',
                timeMs: llmTimeMs,
                provider: llmResponse?.provider || settings.DEFAULT_LLM_PROVIDER,
                model: llmResponse?.model || settings.DEFAULT_LLM_MODEL,
                agentRole: 'Content Summarizer & Legal Answer Writer (Content_Summarizer_Agent)',
                agentMandate: 'Synthesizes the final legal answer STRICTLY from the retrieved document chunks — never from its own training knowledge. Reads ALL retrieved chunks and combines relevant information into one coherent answer written in legal-memo style. Respects the authority hierarchy (Primary Legislation > Notification > Circular > Judicial decisions by court rank > Secondary/editorial). Cites inline using [Source N] (max 1–2 citations per bracket). Also generates 3–4 follow-up questions via the Follow_Up_Question_Agent.',
                agentInput: 'Top-3-per-table reranked document chunks + user question + Content_Summarizer_Agent system prompt',
                agentOutput: 'Structured legal answer with inline citations + 3 suggested follow-up questions',
                summary: 'Synthesized a clear, grounded legal answer with inline numerical citations [1], [2] based strictly on the retrieved document context.',
                details: {
                  provider: llmResponse?.provider || settings.DEFAULT_LLM_PROVIDER,
                  model: llmResponse?.model || settings.DEFAULT_LLM_MODEL,
                  sourcesUsed: results.length,
                  suggestionsGenerated: suggestions.length,
                  answerLength: answerText.length,
                  systemPrompt: systemPrompt,
                  userPrompt: userContent,
                },
              });
            }

            const ragasContexts = results
              // With the author, so that a view credited to one can be scored.
              .map(r => { const text = r.chunk_text || r.content || r.text || ''; return text && authorOf(r) ? `Author: ${authorOf(r)}\n${text}` : text; })
              .filter(context => context && context.trim());

            let evaluation = { status: 'pending' };

            const runEvaluationAndPersist = async () => {
              // Read here, not before the answer is sent: only the evaluation uses them.
              const [goldenRecord, currentDatasetVersion] = await Promise.all([
                db.collection('golden_dataset').findOne({ question }),
                getCurrentGoldenDatasetVersion(db),
              ]);
              const evaluationStartedAt = Date.now();
              let evaluationTimeMs = 0;
              let evaluationStatus = 'completed';
              const isEvaluationEnabled = await getEvaluationToggle(db);

              if (!isEvaluationEnabled) {
                console.log('[Eval] Online evaluation toggle is turned OFF by Admin (Token Saver Active). Skipping LLM Judge evaluation.');
                evaluation = {
                  status: 'completed',
                  metricsCalculated: false,
                  faithfulness: null,
                  answerRelevancy: null,
                  contextPrecision: null,
                  contextRecall: null,
                  piiLeakage: null,
                  overallScore: null,
                  judgeProvider: 'deepseek',
                  judgeModel: 'deepseek-chat',
                  evaluationTimeMs: 0,
                };

                serverLogs.push({
                  step: 5,
                  agent: 'AI Quality Judge Agent',
                  title: 'Step 5: Quality Assessment (Skipped - Token Saver Active)',
                  status: 'completed',
                  timeMs: 0,
                  provider: 'deepseek',
                  model: 'deepseek-chat',
                  summary: 'RAGAS quality metrics scoring was disabled by Admin to save LLM tokens. Execution completed without judge evaluation.',
                  details: {
                    metricsCalculated: false,
                    reason: 'Admin Evaluation Toggle is turned OFF (Token Saver Mode)',
                  },
                });
              } else {
                try {
                  console.log(
                    `[Eval] Starting 5-metric evaluation with ${ragasContexts.length} contexts...`
                  );

                  evaluation = await runFullEvaluation({
                    question,
                    answer: answerText,
                    contexts: ragasContexts,
                    groundTruth: goldenRecord?.answer || null,
                    requestContext: req.requestContext,
                  });

                  evaluation.metricsCalculated = true;

                  console.log(
                    '[Eval] Evaluation completed:',
                    JSON.stringify(evaluation, null, 2)
                  );
                } catch (evaluationError) {
                  console.error(
                    '[Eval] Evaluation failed:',
                    evaluationError
                  );

                  evaluation = {
                    status: 'failed',
                    metricsCalculated: false,
                    errors: [evaluationError.message],
                  };
                }

                evaluationTimeMs = Number.isFinite(evaluation?.evaluationTimeMs) ? evaluation.evaluationTimeMs : (Date.now() - evaluationStartedAt);
                evaluationStatus = evaluation?.status === 'failed' ? 'failed' : 'completed';

                serverLogs.push({
                  step: 5,
                  agent: 'AI Quality Judge Agent',
                  title: 'Step 5: Quality Assessment & RAGAS Metric Scoring',
                  status: evaluationStatus,
                  timeMs: evaluationTimeMs,
                  provider: evaluation?.judgeProvider || 'deepseek',
                  model: evaluation?.judgeModel || 'deepseek-chat',
                  summary: evaluationStatus === 'completed'
                    ? 'Evaluated response accuracy across 5 key quality metrics (Faithfulness, Relevancy, Context Precision, Recall, and PII Protection).'
                    : 'Metric quality evaluation failed or did not finish.',
                  details: {
                    metricsCalculated: true,
                    faithfulness: evaluation?.faithfulness ?? null,
                    answerRelevancy: evaluation?.answerRelevancy ?? null,
                    contextPrecision: evaluation?.contextPrecision ?? null,
                    contextRecall: evaluation?.contextRecall ?? null,
                    piiLeakage: evaluation?.piiLeakage ?? null,
                    reasons: {
                      faithfulnessReason: evaluation?.faithfulnessReason || null,
                      answerRelevancyReason: evaluation?.answerRelevancyReason || null,
                      contextPrecisionReason: evaluation?.contextPrecisionReason || null,
                      contextRecallReason: evaluation?.contextRecallReason || null,
                      piiLeakageReason: evaluation?.piiLeakageReason || null,
                    },
                  },
                });
              }

              try {
                const evaluationDocument = buildEvaluationResultDocument({
                  requestContext: req.requestContext,
                  question,
                  answer: answerText,
                  goldenAnswer: payload?.goldenAnswer || payload?.golden_answer || null,
                  evaluation,
                  provider: llmResponse?.provider || settings.DEFAULT_LLM_PROVIDER,
                  model: llmResponse?.model || settings.DEFAULT_LLM_MODEL,
                  contexts: ragasContexts,
                  retrievedChunks: ragasContexts,
                  retrievedChunkIds: Array.isArray(results) ? results.map((result) => result.embedding_id || result.record_id || result.parent_id || null).filter(Boolean) : [],
                  similarityScores: Array.isArray(results) ? results.map((result) => (Number.isFinite(result?.score) ? result.score : (Number.isFinite(result?.rrf_score) ? result.rrf_score : null))).filter((value) => value !== null) : [],
                  retrievalTime: retrievalTimeMs ?? null,
                  datasetVersion: currentDatasetVersion || goldenRecord?.version || null,
                  userId: getAuthenticatedUserId(req),
                  evaluationStatus,
                  evaluationTimeMs,
                  suggestions,
                  metadata: {
                    retrievalTime: retrievalTimeMs ?? null,
                    llmTime: llmTimeMs ?? null,
                  },
                  source: requestSource,
                  serverLogs,
                });

                await persistEvaluationResult(db, evaluationDocument, io);

                if (goldenRecord) {
                  const goldenRunDocument = {
                    questionId: goldenRecord.id || null,
                    question: goldenRecord.question || question,
                    chatbotAnswer: answerText,
                    referenceAnswer: goldenRecord.answer || null,
                    retrievedChunks: ragasContexts,
                    retrievedChunkIds: Array.isArray(results) ? results.map((result) => result.embedding_id || result.record_id || result.parent_id || null).filter(Boolean) : [],
                    similarityScores: Array.isArray(results) ? results.map((result) => (Number.isFinite(result?.score) ? result.score : (Number.isFinite(result?.rrf_score) ? result.rrf_score : null))).filter((value) => value !== null) : [],
                    ragasMetrics: {
                      faithfulness: evaluation.faithfulness ?? null,
                      answerRelevancy: evaluation.answerRelevancy ?? null,
                      contextPrecision: evaluation.contextPrecision ?? null,
                      contextRecall: evaluation.contextRecall ?? null,
                      piiLeakage: evaluation.piiLeakage ?? null,
                    },
                    retrievalTime: retrievalTimeMs ?? null,
                    llmTime: llmTimeMs ?? null,
                    datasetVersion: currentDatasetVersion || goldenRecord?.version || null,
                    provider: llmResponse?.provider || settings.DEFAULT_LLM_PROVIDER || null,
                    model: llmResponse?.model || settings.DEFAULT_LLM_MODEL || null,
                    timestamp: new Date().toISOString(),
                    status: 'completed',
                  };

                  await persistGoldenDatasetRun(db, goldenRunDocument);
                }
              } catch (persistError) {
                console.error('[Eval] Persist evaluation document failed:', persistError);
              }
            };

            // Real end-user chat traffic gets a fast response — evaluation runs
            // in the background so it never delays the answer. The Golden
            // Dataset benchmark runner, on the other hand, explicitly needs the
            // finished evaluation back in this response (that's the whole point
            // of an offline benchmark run) and already waits out the full
            // batch — so for that source only, run and persist evaluation
            // inline before responding, instead of via fire-and-forget
            // setImmediate.
            if (requestSource === 'golden_dataset') {
              console.log('[Eval] Running evaluation synchronously (golden_dataset source)...');
              await runEvaluationAndPersist();
            } else {
              setImmediate(() => {
                console.log('[Eval] Background evaluation started...');
                runEvaluationAndPersist().catch((backgroundError) => {
                  console.error('[Eval] Background evaluation crashed:', backgroundError);
                });
              });
            }
            // Only the sources the answer cites, already ranked and numbered by finalizeAnswer.
            const allSources = citedSources;

            updateRequestProgress(progressRequestId, {
              stageIndex: 5,
              currentStage: 'completed',
              message: 'Finalizing your response',
              status: 'completed',
            });

            setJsonHeaders(res, 200);
            res.end(JSON.stringify({
              requestId: req.requestContext?.requestId || null,
              answer: answerText,
              suggestions: normalizeFollowUpQuestions({ follow_up_questions: suggestions }),
              follow_up_questions: normalizeFollowUpQuestions({ follow_up_questions: suggestions }),
              sources: allSources,
              question: question.trim(),
              citationFormat: 'numbered',
              searchResults: results.map(r => ({
                embedding_id: r.embedding_id,
                source_table: r.source_table,
                record_id: r.record_id,
                parent_id: r.parent_id,
                chunk_text: r.chunk_text,
                category: r.category,
                subject: r.subject,
                sections: r.sections,
                doc_title: r.doc_title,
                law_title: r.law_title,
                doc_date: r.doc_date,
                score: r.score || r.rrf_score,
                // Legal metadata each passage was ranked and labelled with.
                file_name: r.file_name || null,
                is_book: Boolean(r.is_book),
                provision_ref: r.provision_ref || null,
                defined_term: r.defined_term || null,
                pinned: Boolean(r.pinned),
                authority_tier: r.authority_tier || null,
                authority_rank: r.authority_rank || null,
                currency_status: r.currency_status || null,
                currency_note: r.currency_note || null,
                title_verified: r.title_verified !== false,
                is_amendment: Boolean(r.is_amendment),
                instrument_year: r.instrument_year || null,
                last_amended: r.last_amended || null,
                relevance: Number.isFinite(r.relevance) ? r.relevance : null,
              })),
              // What retrieval dropped (stale, unverified, inaccessible) and what the check changed.
              retrieval: results.selectionStats || null,
              verification: verification.stats,
              length: condensed.stats,
              evaluation: evaluation
            }));
          } catch (err) {
            console.error('[RAG Endpoint] Request handler failed:', err);
            await traceError({
              errorType: err?.name || 'UnknownError',
              errorMessage: err?.message || String(err),
              component: 'rag-endpoint',
              requestId: req.requestContext?.requestId,
              sessionId: req.requestContext?.sessionId,
            });
            setJsonHeaders(res, 500);
            res.end(JSON.stringify({ error: 'Internal server error.' }));
          }
        }; // Close executeRAGRequest function

        // Execute with root tracing. askDelivery saves the chat, serves repeat questions from
        // the answer cache and, for { stream: true }, streams progress and the answer as SSE.
        await askDelivery.deliver(req, res, askPayload, async () => {
          try {
            await executeRAGRequest();
          } catch (rootErr) {
            console.error('[RAG Endpoint] Root execution error:', rootErr);
            setJsonHeaders(res, 500);
            res.end(JSON.stringify({ error: 'Request processing failed.' }));
          }
        });
        return;
      }

      if (path === '/api/chat/sessions' && req.method === 'POST') {
        try {
          const payload = await getRequestBody(req);
          const userId = getAuthenticatedUserId(req);
          const sessionsCollection = db.collection('chat_sessions');
          const sessionId = payload.session_id || generateSessionId();
          console.log(`[MongoDB] Creating session: ${sessionId}`);
          const now = new Date().toISOString();
          console.log(`[AI Chatbot] Received message for session ${sessionId} from user ${userId}`);
          const requestContextMetadata = req.requestContext ? {
            requestId: req.requestContext.requestId,
            timestamp: req.requestContext.timestamp,
          } : {};
          const sessionDocument = {
            session_id: sessionId,
            user_id: userId,
            title: payload.title || (payload.mode === 'rag' ? 'New RAG Search' : 'New chat'),
            mode: payload.mode || 'chat',
            created_at: payload.created_at || now,
            updated_at: payload.updated_at || now,
            last_message_at: payload.last_message_at || now,
            message_count: payload.message_count || 0,
            status: payload.status || 'active',
            ...requestContextMetadata,
          };

          await sessionsCollection.updateOne(
            { session_id: sessionId, user_id: userId },
            { $setOnInsert: sessionDocument },
            { upsert: true }
          );

          const savedSession = await sessionsCollection.findOne({ session_id: sessionId, user_id: userId });
          console.log('[MongoDB] Session saved');
          setJsonHeaders(res, 200);
          res.end(JSON.stringify({ session: savedSession }));
        } catch (error) {
          console.error('Create session failed', error);
          setJsonHeaders(res, 500);
          res.end(JSON.stringify({ error: 'Unable to create chat session.' }));
        }
        return;
      }

      if (path === '/api/chat/sessions' && req.method === 'GET') {
        try {
          const userId = getAuthenticatedUserId(req);
          const urlParsed = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
          const mode = urlParsed.searchParams.get('mode');
          const sessionsCollection = db.collection('chat_sessions');
          console.log(`[MongoDB] Loading sessions for user: ${userId}, mode: ${mode || 'all'}`);

          const query = { user_id: userId };
          if (mode === 'rag') {
            query.mode = 'rag';
          } else if (mode === 'chat') {
            query.$or = [{ mode: 'chat' }, { mode: { $exists: false } }];
          }

          const sessions = await sessionsCollection
            .find(query)
            .sort({ last_message_at: -1, updated_at: -1 })
            .toArray();

          setJsonHeaders(res, 200);
          res.end(JSON.stringify({ sessions }));
        } catch (error) {
          console.error('Fetch sessions failed', error);

          setJsonHeaders(res, 500);
          res.end(JSON.stringify({
            error: 'Unable to fetch chat sessions.'
          }));
        }

        return;
      }

      if (path === '/api/chat/sessions/search' && req.method === 'GET') {
        try {
          const userId = getAuthenticatedUserId(req);
          const urlParsed = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
          const searchQuery = (urlParsed.searchParams.get('q') || urlParsed.searchParams.get('query') || '').trim();
          if (!searchQuery) {
            setJsonHeaders(res, 200);
            res.end(JSON.stringify({ sessions: [] }));
            return;
          }

          const sessionsCollection = db.collection('chat_sessions');
          const messagesCollection = db.collection('chat_messages');
          const regex = new RegExp(searchQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');

          const titleMatchedSessions = await sessionsCollection
            .find({ user_id: userId, title: { $regex: regex } })
            .toArray();

          const matchedMessages = await messagesCollection
            .find({ user_id: userId, content: { $regex: regex } })
            .sort({ created_at: -1 })
            .limit(50)
            .toArray();

          const matchedSessionIds = new Set(titleMatchedSessions.map(s => s.session_id));
          matchedMessages.forEach(m => matchedSessionIds.add(m.session_id));

          const allMatchedSessions = await sessionsCollection
            .find({ user_id: userId, session_id: { $in: Array.from(matchedSessionIds) } })
            .sort({ last_message_at: -1, updated_at: -1 })
            .toArray();

          setJsonHeaders(res, 200);
          res.end(JSON.stringify({
            query: searchQuery,
            sessions: allMatchedSessions
          }));
        } catch (error) {
          console.error('Search sessions failed', error);
          setJsonHeaders(res, 500);
          res.end(JSON.stringify({ error: 'Unable to search chat sessions.' }));
        }
        return;
      }

      const sessionExportMatch = path.match(/^\/api\/chat\/sessions\/([^/]+)\/export$/);
      if (sessionExportMatch && req.method === 'GET') {
        try {
          const sessionId = decodeURIComponent(sessionExportMatch[1]);
          const userId = getAuthenticatedUserId(req);
          const urlParsed = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
          const format = (urlParsed.searchParams.get('format') || 'markdown').toLowerCase();

          const sessionsCollection = db.collection('chat_sessions');
          const messagesCollection = db.collection('chat_messages');

          const session = await findOwnedSession(sessionsCollection, sessionId, userId);
          if (!session) {
            setJsonHeaders(res, 404);
            res.end(JSON.stringify({ error: 'Chat session not found.' }));
            return;
          }

          const messages = await messagesCollection
            .find({ session_id: session.session_id, user_id: userId })
            .sort({ sequence_number: 1, created_at: 1 })
            .toArray();

          if (format === 'json') {
            res.writeHead(200, {
              'Content-Type': 'application/json',
              'Content-Disposition': `attachment; filename="chat-${sessionId}.json"`
            });
            res.end(JSON.stringify({ session, messages }, null, 2));
            return;
          }

          let mdContent = `# Chat Log: ${session.title || 'Untitled Chat'}\n`;
          mdContent += `**Session ID:** ${session.session_id}\n`;
          mdContent += `**Date:** ${session.created_at || new Date().toISOString()}\n`;
          mdContent += `**Total Messages:** ${messages.length}\n\n---\n\n`;

          messages.forEach((msg) => {
            const sender = msg.role === 'user' ? '👤 User' : '🤖 CLA Legal Assistant';
            const timestamp = msg.created_at ? new Date(msg.created_at).toLocaleString() : '';
            mdContent += `### ${sender} (${timestamp})\n\n${msg.content}\n\n`;
            if (msg.metadata && Array.isArray(msg.metadata.sources) && msg.metadata.sources.length > 0) {
              mdContent += `**Sources:**\n`;
              msg.metadata.sources.forEach((src, sIdx) => {
                mdContent += `- [${sIdx + 1}] ${src.title || src.filename || 'Source'} (${src.source_table || ''})\n`;
              });
              mdContent += `\n`;
            }
            mdContent += `---\n\n`;
          });

          res.writeHead(200, {
            'Content-Type': 'text/markdown; charset=utf-8',
            'Content-Disposition': `attachment; filename="chat-${sessionId}.md"`
          });
          res.end(mdContent);
        } catch (error) {
          console.error('Export session failed', error);
          setJsonHeaders(res, 500);
          res.end(JSON.stringify({ error: 'Unable to export chat session.' }));
        }
        return;
      }

      const sessionMessagesMatch = path.match(/^\/api\/chat\/sessions\/([^/]+)\/messages$/);
      if (sessionMessagesMatch && req.method === 'GET') {
        try {
          const sessionId = sessionMessagesMatch[1];
          req.requestContext = createRequestContext({
            sessionId,
            messageId: null,
          });
          const userId = getAuthenticatedUserId(req);
          const sessionsCollection = db.collection('chat_sessions');
          const messagesCollection = db.collection('chat_messages');
          console.log(`[MongoDB] Loading messages for session: ${sessionId}`);

          const session = await findOwnedSession(sessionsCollection, sessionId, userId);
          if (!session) {
            setJsonHeaders(res, 404);
            res.end(JSON.stringify({ error: 'Chat session not found.' }));
            return;
          }

          const messages = await messagesCollection
            .find({ session_id: session.session_id, user_id: userId })
            .sort({ sequence_number: 1, created_at: 1 })
            .toArray();

          setJsonHeaders(res, 200);
          res.end(JSON.stringify({ session_id: session.session_id, messages }));
        } catch (error) {
          console.error('Fetch messages failed', error);
          setJsonHeaders(res, 500);
          res.end(JSON.stringify({ error: 'Unable to fetch session messages.' }));
        }

        return;
      }

      if (sessionMessagesMatch && req.method === 'POST') {
        try {
          const sessionId = sessionMessagesMatch[1];
          const payload = await getRequestBody(req);
          req.requestContext = createRequestContext({
            sessionId,
            messageId: null,
          });
          const userId = getAuthenticatedUserId(req);

          const sessionsCollection = db.collection('chat_sessions');
          const messagesCollection = db.collection('chat_messages');

          const session = await findOwnedSession(sessionsCollection, sessionId, userId);
          if (!session) {
            setJsonHeaders(res, 404);
            res.end(JSON.stringify({ error: 'Chat session not found.' }));
            return;
          }

          const now = new Date().toISOString();
          const requestContextMetadata = req.requestContext ? {
            requestId: req.requestContext.requestId,
            timestamp: req.requestContext.timestamp,
          } : {};
          const userMsgDoc = {
            message_id: payload.message_id || randomUUID(),
            session_id: session.session_id,
            user_id: userId,
            role: 'user',
            content: payload.content || '',
            created_at: now,
            sequence_number: session.message_count + 1,
            metadata: payload.metadata || {},
            ...requestContextMetadata,
          };
          await messagesCollection.insertOne(userMsgDoc);

          const previousMessages = await messagesCollection.find({ session_id: session.session_id })
            .sort({ sequence_number: 1, created_at: 1 })
            .toArray();

          let assistantMsgDoc;

          if (payload.assistantMessage && typeof payload.assistantMessage === 'object') {
            const assistantContent = payload.assistantMessage.content || '';
            const assistantMetadata = payload.assistantMessage.metadata || {};
            console.log('[AI Chatbot] Persisting assistantMessage provided by client (likely from /api/ask)');
            assistantMsgDoc = {
              message_id: payload.assistantMessage.message_id || randomUUID(),
              session_id: session.session_id,
              user_id: userId,
              role: 'assistant',
              content: assistantContent,
              created_at: new Date().toISOString(),
              sequence_number: session.message_count + 2,
              metadata: assistantMetadata,
            };
          }

          let searchResults = [];
          if (!assistantMsgDoc) {
            if (session.mode === 'rag') {
              const { contextualizeUserQuery } = require('./contextualizer');
              const contextHistory = previousMessages.slice(0, -1);
              const contextualResult = await contextualizeUserQuery({
                question: payload.content,
                chatHistory: contextHistory,
                db,
                sessionId: session.session_id
              });

              const activeSessionQuery = contextualResult.standaloneQuery || payload.content;
              if (contextualResult.isFollowUp) {
                console.log(`[RAG Session Flow] Follow-up query detected. Contextualized query: "${activeSessionQuery}"`);
              }

              console.log(`[RAG Session Flow] Executing search for question: "${activeSessionQuery}"`);
              let results = [];
              try {
                const prioritizedOutcome = await performPrioritizedLegalSearch(activeSessionQuery, payload.content);
                results = Array.isArray(prioritizedOutcome) ? prioritizedOutcome : (prioritizedOutcome.results || []);
                searchResults = results;
                console.log(`[RAG Session Flow] Search results count: ${results.length}`);
              } catch (searchErr) {
                console.error('[RAG Session Flow] Search execution failed:', searchErr);
                setJsonHeaders(res, 500);
                res.end(JSON.stringify({ error: 'Failed to search legal documents database.' }));
                return;
              }

              let answerText = 'I could not find authority on this in the CLAOnline database. Please try rephrasing or narrowing your question.';
              let uniqueSources = [];
              let suggestions = [];

              if (results && results.length > 0) {
                const contextBlock = buildContextBlock(results);

                const systemPrompt = `You are a professional legal research assistant for Indian corporate and commercial law.
You must answer the user's question grounding your answer strictly and ONLY in the provided search context.
Do NOT use any external or general knowledge. If the provided context does not contain enough information to answer the question, state: "I could not find authority on this in the CLAOnline database. Please try rephrasing or narrowing your question."

Style and Tone Requirements:
- Write in a natural, cohesive, humanized legal advisory tone. Do not just copy-paste blocks from the database.
- Present a clear, structured legal explanation.
- Use Markdown formatting for structure: headings (e.g., "### Heading"), bullet points, numbered lists, tables (where data can be formatted in columns), and bold text for key legal terms or sections.
- Avoid printing raw file names or titles inline in the text.
- End every sentence that states law, a holding or a fact from the context with the number of the source it came from in square brackets, e.g. [3] for [Source 3]. Cite only the source that actually states the point; never cite a source only because it is on the same topic.
- Use "## Overview", "## Analysis" and "## Conclusion" as the main headings and "### " for any sub-heading inside the Analysis.
- Write a standalone answer: never mention the database, the context, the sources provided, or gaps in them, and do not add a Sources list.
- Highlight 1 to 3 key statutory rules, holdings, or core answers using double equal signs (e.g., ==Section 135 mandates 2% CSR allocation==) for visual clarity.
- Ensure the output is clean and complete.

At the end of your response, add the tag '---SUGGESTIONS---' followed by 3 relevant follow-up questions the user might ask next, one per line, each written in the user's voice as a question to you ("What are the penalties for ...?", never "Would you like ...?").
Example:
---SUGGESTIONS---
What are the requirements for board resolutions under Section 135?
Are private companies exempt from these regulations?
What is the penalty for violating this provision?`;

                const provider = settings.DEFAULT_LLM_PROVIDER;
                const model = settings.DEFAULT_LLM_MODEL;
                const llm = getLLMProvider(provider, model);

                const sessionLLmMessages = [];
                for (const m of contextHistory.slice(-6)) {
                  sessionLLmMessages.push({
                    role: m.role === 'assistant' ? 'assistant' : 'user',
                    content: String(m.content || '').substring(0, 500)
                  });
                }
                sessionLLmMessages.push({
                  role: 'user',
                  content: `Question: ${payload.content}\n\nSearch Context:\n${contextBlock}`
                });

                let llmResponse;
                try {
                  llmResponse = await llm.generate({
                    systemPrompt: systemPrompt,
                    messages: sessionLLmMessages,
                    temperature: 0.1,
                    maxTokens: 3500,
                    requestContext: req.requestContext,
                  });
                  answerText = llmResponse.content || '';
                } catch (llmErr) {
                  console.error('[RAG Session Flow] LLM generation failed:', llmErr);
                  setJsonHeaders(res, 500);
                  res.end(JSON.stringify({ error: 'LLM generation failed.' }));
                  return;
                }

                // Extract suggestions
                const parsedResponse =
                  parseAnswerAndSuggestions(answerText);

                suggestions = parsedResponse.suggestions;
                // Same checks as /api/ask: each cited sentence against its passage, then cited
                // sources only, ranked, numbered [1], [2] ...
                const checkerModel = (request) => getLLMProvider('deepseek', settings.DEEPSEEK_PRO_MODEL || 'deepseek-v4-pro').generate(request);
                const condensed = await condenseIfLong({ answer: normalizeAnswerStructure(parsedResponse.answer), question: activeSessionQuery, generate: checkerModel });
                const verification = await verifyAnswer({ answer: condensed.answer, results, question: activeSessionQuery, generate: checkerModel });
                console.log(`[Chat RAG] Citation and currency check: ${JSON.stringify(verification.stats)}`);
                const reviewed = await reviewAssumptions({ question: activeSessionQuery, answer: verification.answer, generate: assumptionModel });
                await addProvisionHints(reviewed.answer, results);
                const finalized = finalizeAnswer(reviewed.answer, results);
                answerText = finalized.answer;
                uniqueSources = finalized.sources;
              }

              assistantMsgDoc = {
                message_id: randomUUID(),
                session_id: session.session_id,
                user_id: userId,
                role: 'assistant',
                content: answerText,
                created_at: new Date().toISOString(),
                sequence_number: session.message_count + 2,
                metadata: {
                  follow_up_questions: suggestions,
                  sources: uniqueSources,
                  model: settings.DEFAULT_LLM_MODEL
                }
              };
            } else {
              const { runAgentFlow } = require('./agentSystem');
              const agentResult = await runAgentFlow(payload.content || '', { history: previousMessages });

              assistantMsgDoc = {
                message_id: randomUUID(),
                session_id: session.session_id,
                user_id: userId,
                role: 'assistant',
                content: agentResult.content,
                created_at: new Date().toISOString(),
                sequence_number: session.message_count + 2,
                metadata: {
                  route: agentResult.route,
                  follow_up_questions: agentResult.follow_up_questions,
                  sources: agentResult.sources || [],
                  citations: agentResult.citations || [],
                  model: agentResult.model || null
                }
              };
            }
          }

          // No-answer responses must not carry source citations
          if (/could not find authority/i.test(assistantMsgDoc.content || '') && assistantMsgDoc.metadata) {
            assistantMsgDoc.metadata.sources = [];
            assistantMsgDoc.metadata.citations = [];
          }

          await messagesCollection.insertOne(assistantMsgDoc);

          // Persist evaluation result so queries sent via chat session endpoint appear in Online Eval
          try {
            const evalContexts = Array.isArray(searchResults) ? searchResults.map(r => r.chunk_text || '') : [];
            const evalDoc = buildEvaluationResultDocument({
              requestContext: req.requestContext || { requestId: `req-${randomUUID()}`, sessionId: session.session_id },
              question: payload.content || '',
              answer: assistantMsgDoc.content || '',
              evaluation: { status: 'completed', metricsCalculated: false },
              provider: settings.DEFAULT_LLM_PROVIDER || 'openai',
              model: assistantMsgDoc.metadata?.model || settings.DEFAULT_LLM_MODEL || 'gpt-4o-mini',
              contexts: evalContexts,
              retrievedChunks: evalContexts,
              retrievedChunkIds: Array.isArray(searchResults) ? searchResults.map(r => r.embedding_id || r.record_id || r.parent_id || null).filter(Boolean) : [],
              similarityScores: Array.isArray(searchResults) ? searchResults.map(r => (Number.isFinite(r.score) ? r.score : null)).filter(v => v !== null) : [],
              userId: userId,
              evaluationStatus: 'completed',
              suggestions: assistantMsgDoc.metadata?.follow_up_questions || [],
              source: 'cla_chat',
              metadata: {
                sources: assistantMsgDoc.metadata?.sources || []
              }
            });

            await persistEvaluationResult(db, evalDoc, io);
          } catch (evalErr) {
            console.error('[Chat Session] Failed to persist evaluation record:', evalErr);
          }

          const sessionUpdate = {
            updated_at: new Date().toISOString(),
            last_message_at: new Date().toISOString(),
            message_count: session.message_count + 2
          };

          const shouldGenerateTitle = !session.title || session.title === 'New chat' || session.title === 'New RAG Search' || session.title === '';
          if (shouldGenerateTitle && payload.content) {
            const quickTitle = normalizeGeneratedTitle(payload.content);
            if (quickTitle) {
              sessionUpdate.title = quickTitle;
            }

            // Async background LLM title refinement
            const targetSessionId = session._id;
            setImmediate(async () => {
              try {
                const generatedTitle = await generateConversationTitle({
                  userContent: payload.content,
                  assistantContent: assistantMsgDoc.content,
                  requestContext: req.requestContext,
                });
                if (generatedTitle) {
                  await sessionsCollection.updateOne(
                    { _id: targetSessionId, user_id: userId },
                    { $set: { title: generatedTitle } }
                  );
                }
              } catch (bgTitleErr) {
                console.warn('[Session Title] Background refinement failed:', bgTitleErr?.message);
              }
            });
          }

          await sessionsCollection.updateOne(
            { _id: session._id, user_id: userId },
            { $set: sessionUpdate }
          );

          const updatedSession = await sessionsCollection.findOne({ _id: session._id, user_id: userId });

          setJsonHeaders(res, 200);
          res.end(JSON.stringify({
            userMessage: userMsgDoc,
            assistantMessage: assistantMsgDoc,
            session: updatedSession ? {
              session_id: updatedSession.session_id,
              title: updatedSession.title || 'New chat',
              mode: updatedSession.mode || 'chat',
              created_at: updatedSession.created_at,
              updated_at: updatedSession.updated_at,
              last_message_at: updatedSession.last_message_at,
              message_count: updatedSession.message_count,
              status: updatedSession.status || 'active',
            } : null,
          }));
        } catch (error) {
          console.error('Send message failed', error);
          setJsonHeaders(res, 500);
          res.end(JSON.stringify({ error: 'Unable to process message.' }));
        }
        return;
      }

      const sessionDeleteMatch = path.match(/^\/api\/chat\/sessions\/([^/]+)$/);
      if (sessionDeleteMatch && req.method === 'DELETE') {
        try {
          const sessionId = decodeURIComponent(sessionDeleteMatch[1]);
          const userId = getAuthenticatedUserId(req);
          const sessionsCollection = db.collection('chat_sessions');
          const messagesCollection = db.collection('chat_messages');

          const session = await findOwnedSession(sessionsCollection, sessionId, userId);
          if (!session) {
            setJsonHeaders(res, 404);
            res.end(JSON.stringify({ error: 'Chat session not found.' }));
            return;
          }

          await sessionsCollection.deleteOne({ _id: session._id });
          await messagesCollection.deleteMany({ session_id: session.session_id, user_id: userId });

          console.log(`[MongoDB] Session ${sessionId} and its messages successfully deleted for user ${userId}`);
          setJsonHeaders(res, 200);
          res.end(JSON.stringify({ success: true, message: 'Session deleted successfully.' }));
        } catch (error) {
          console.error('Delete session failed', error);
          setJsonHeaders(res, 500);
          res.end(JSON.stringify({ error: 'Unable to delete chat session.' }));
        }
        return;
      }

      if (path === '/api/chat/feedback' && req.method === 'POST') {
        const userId = getAuthenticatedUserId(req);
        if (!userId) {
          setJsonHeaders(res, 401);
          res.end(JSON.stringify({ error: 'Authentication required.' }));
          return;
        }

        try {
          const payload = await getRequestBody(req);
          const targetSessionId = payload.session_id || payload.sessionId;
          const targetMessageId = payload.message_id || payload.messageId;
          const feedback = payload.feedback;

          if (!targetSessionId || !targetMessageId) {
            setJsonHeaders(res, 400);
            res.end(JSON.stringify({ error: 'session_id and message_id are required.' }));
            return;
          }

          const validFeedback = feedback === null || feedback === 'up' || feedback === 'down' || feedback === undefined;
          if (!validFeedback) {
            setJsonHeaders(res, 400);
            res.end(JSON.stringify({ error: 'feedback must be "up", "down", or null.' }));
            return;
          }

          const messagesCollection = db.collection('chat_messages');
          const updatePayload = {
            updated_at: new Date().toISOString(),
          };
          if (feedback === undefined || feedback === null) {
            updatePayload.feedback = null;
          } else {
            updatePayload.feedback = feedback;
          }

          await messagesCollection.updateOne(
            {
              session_id: targetSessionId,
              message_id: targetMessageId
            },
            {
              $set: updatePayload,
              $setOnInsert: {
                created_at: new Date().toISOString(),
                user_id: userId,
                role: 'assistant'
              }
            },
            { upsert: true }
          );

          setJsonHeaders(res, 200);
          res.end(JSON.stringify({ success: true, feedback: updatePayload.feedback }));
        } catch (error) {
          console.error('Submit feedback failed', error);
          setJsonHeaders(res, 500);
        }
        return;
      }

      setJsonHeaders(res, 404);
      res.end(JSON.stringify({ error: 'Not found' }));
    });

    const io = new Server(server, {
      cors: {
        origin: '*',
        methods: ['GET', 'POST'],
      },
    });

    io.on('connection', (socket) => {
      console.log('[RAGAS Live] Client connected');
      socket.on('disconnect', () => {
        console.log('[RAGAS Live] Client disconnected');
      });
    });

    server.listen(PORT, () => {
      const embeddingConfig = getEmbeddingConfig();
      console.log("\n=== RAG Pipeline Configuration ===");
      console.log(`Embedding Model      : ${embeddingConfig.model}`);
      console.log(`Embedding Dimensions : ${embeddingConfig.dimensions}`);
      console.log(`==================================\n`);
      console.log(`Server running on port ${PORT}`);
      startDbSyncScheduler();
    });
    const shutdown = async () => {
      console.log('Shutting down server...');
      try { searchWorker.shutdown(); } catch (_) { /* already stopped */ }
      // Open answer streams would hold the server open: give them a moment, then exit.
      setTimeout(() => process.exit(0), 8000).unref();
      server.close(async () => {
        await closeDB();
        process.exit(0);
      });
    };

    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  } catch (err) {
    console.error('Failed to start server:', err);
    process.exit(1);
  }
}

if (require.main === module) {
  startServer();
}

module.exports = {
  buildEvaluationResultDocument,
  persistEvaluationResult,
  buildRetrievalLogDocument,
  persistRetrievalLog,
  ensureIndexes,
  startServer,
  runPythonSearch,
  performPrioritizedLegalSearch,
};

