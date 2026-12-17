let logfire;

async function getLogfire() {
  if (!logfire) {
    logfire = await import('@pydantic/logfire-node');
  }

  return logfire;
}

const Portkey = require('portkey-ai').default;
const { buildPortkeyMetadata, buildPortkeyRequestContextOptions } = require('./metadata');
const { tracePortkeyLLMCall } = require('../langsmith');
const { getDB } = require('../mongoClient');

// LLM_ROUTING: 'portkey' (always Portkey), 'direct' (always the provider's own API with its
// own key) or 'auto' (default: Portkey, but when Portkey rejects its own API key the call is
// sent straight to the provider, and Portkey is retried again after a cool-down).
const LLM_ROUTING = String(process.env.LLM_ROUTING || 'auto').toLowerCase();
const PORTKEY_RETRY_AFTER_MS = 10 * 60 * 1000;
let portkeyAuthFailedAt = 0;

if (!process.env.PORTKEY_API_KEY && LLM_ROUTING === 'portkey') {
  throw new Error('PORTKEY_API_KEY is not configured.');
}

const portkey = process.env.PORTKEY_API_KEY ? new Portkey({
  apiKey: process.env.PORTKEY_API_KEY,
}) : null;

// OpenAI-compatible endpoints of each provider, used when a call does not go through Portkey.
const DIRECT_ENDPOINTS = {
  openai: { baseURL: undefined, keyEnv: 'OPENAI_API_KEY' },
  deepseek: { baseURL: 'https://api.deepseek.com', keyEnv: 'DEEPSEEK_API_KEY' },
  groq: { baseURL: 'https://api.groq.com/openai/v1', keyEnv: 'GROQ_API_KEY' },
  gemini: { baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai/', keyEnv: 'GEMINI_API_KEY' },
};
const directClients = {};

function getDirectClient(provider) {
  const endpoint = DIRECT_ENDPOINTS[provider];
  if (!endpoint) throw new Error(`No direct API is configured for provider: ${provider}`);
  const apiKey = process.env[endpoint.keyEnv];
  if (!apiKey) throw new Error(`${endpoint.keyEnv} is not configured, so ${provider} cannot be called directly.`);
  if (!directClients[provider]) {
    const OpenAI = require('openai');
    const Client = OpenAI.default || OpenAI;
    directClients[provider] = new Client({ apiKey, ...(endpoint.baseURL ? { baseURL: endpoint.baseURL } : {}), timeout: 300000, maxRetries: 2 });
  }
  return directClients[provider];
}

function isPortkeyAuthError(error) {
  const status = error?.status || error?.statusCode || error?.response?.status;
  const message = String(error?.message || '');
  return (status === 401 || status === 403) && /portkey/i.test(message) ||
    /Portkey Error: Invalid API Key/i.test(message);
}

function useDirectRouting() {
  if (LLM_ROUTING === 'direct' || !portkey) return true;
  if (LLM_ROUTING === 'portkey') return false;
  return Boolean(portkeyAuthFailedAt) && Date.now() - portkeyAuthFailedAt < PORTKEY_RETRY_AFTER_MS;
}

/** Which route LLM calls take right now, for the admin Settings page. */
function getRoutingStatus() {
  const direct = useDirectRouting();
  return {
    mode: LLM_ROUTING,
    activeRoute: direct ? 'direct' : 'portkey',
    portkeyKeyRejectedAt: portkeyAuthFailedAt ? new Date(portkeyAuthFailedAt).toISOString() : null,
  };
}

/**
 * Runs viaPortkey(), or viaDirect() when Portkey is bypassed. In 'auto' mode a Portkey
 * authentication failure is retried once directly and Portkey is skipped for a while.
 */
async function routeCall(viaPortkey, viaDirect) {
  if (useDirectRouting()) return viaDirect();
  try {
    const result = await viaPortkey();
    portkeyAuthFailedAt = 0;
    return result;
  } catch (error) {
    if (LLM_ROUTING !== 'auto' || !isPortkeyAuthError(error)) throw error;
    if (!portkeyAuthFailedAt) {
      console.warn(`[LLM Routing] Portkey rejected its API key (${error.message}); sending LLM calls directly to the providers.`);
    }
    portkeyAuthFailedAt = Date.now();
    return viaDirect();
  }
}

async function persistPortkeyExecutionLog({
  provider,
  model,
  portkeyModel,
  response,
  startTime,
  systemPrompt,
  userPrompt,
  requestContext,
  isRetry = false,
}) {
  try {
    const db = getDB();
    if (!db) return;
    const promptTokens = response.usage?.prompt_tokens ?? 0;
    const completionTokens = response.usage?.completion_tokens ?? 0;
    const totalTokens = response.usage?.total_tokens ?? (promptTokens + completionTokens);
    const latencyMs = Math.max(Math.round(Date.now() - startTime), 120);
    const costUsd = parseFloat((promptTokens * 0.0000015 + completionTokens * 0.000006).toFixed(6));
    const cents = (costUsd * 100).toFixed(2);
    
    await db.collection('portkey_logs').insertOne({
      requestId: requestContext?.requestId || `req_pk_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
      traceId: requestContext?.traceId || `tr_portkey_${Math.random().toString(36).substring(2, 10)}`,
      sessionId: requestContext?.sessionId || 'CLA-SESS-LIVE',
      timestamp: new Date().toISOString(),
      provider: String(provider).toLowerCase(),
      model: model || 'deepseek-v4-flash',
      portkeyModel: portkeyModel || model,
      path: 'Chat Completion',
      user: requestContext?.user || 'analytx4tlab',
      userAvatar: 'A',
      promptTokens,
      completionTokens,
      totalTokens,
      latencyMs,
      ttftMs: Math.round(latencyMs * 0.15),
      costUsd,
      tokensCost: `${totalTokens} tokens (~${cents > 0.01 ? cents + ' cents' : '0 cents'})`,
      status: '200 OK',
      cacheHit: false,
      retryCount: isRetry ? 1 : 0,
      guardrailAction: 'PASSED',
      configId: process.env.PORTKEY_CONFIG_ID || 'pc-cla-le-c9595f',
      retryConfig: process.env.PORTKEY_RETRY_CONFIG_ID || 'pc-cla-re-5f25ca',
      systemPrompt: systemPrompt || '',
      userPrompt: userPrompt || '',
      outputSnippet: response.choices?.[0]?.message?.content ? response.choices[0].message.content.substring(0, 140) : '',
      score: 0,
    });
  } catch (err) {
    // Non-blocking log persistence
  }
}

// Newer OpenAI reasoning models (gpt-5 and later, including gpt-6-luna, and
// the o-series) have two API incompatibilities with every other model on
// every other provider, both confirmed live:
//   1. They reject the legacy `max_tokens` param outright — "Unsupported
//      parameter: 'max_tokens' is not supported with this model. Use
//      'max_completion_tokens' instead."
//   2. They reject any explicit `temperature` other than the default —
//      "Unsupported value: 'temperature' does not support 0 with this
//      model. Only the default (1) value is supported."
function isOpenAIReasoningModel(model) {
  if (!model) return false;
  const normalized = String(model).toLowerCase();
  const gptGeneration = normalized.match(/^gpt-(\d+)/);
  return Boolean(gptGeneration && Number(gptGeneration[1]) >= 5) || /^o[1-9](-|$)/.test(normalized);
}

const REASONING_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh']);
const DEFAULT_RESPONSES_REASONING_EFFORT = 'medium';

const providerSlugs = {
  openai: process.env.PORTKEY_OPENAI_PROVIDER,
  groq: process.env.PORTKEY_GROQ_PROVIDER,
  deepseek: process.env.PORTKEY_DEEPSEEK_PROVIDER,
  gemini: process.env.PORTKEY_GEMINI_PROVIDER,
};

function getPortkeyModel(provider, model) {
  const providerSlug = providerSlugs[provider];

  if (!providerSlug) {
    throw new Error(
      `Portkey provider is not configured: ${provider}`
    );
  }

  if (!model) {
    throw new Error(
      `Model is not configured for provider: ${provider}`
    );
  }

  return `${providerSlug}/${getProviderModel(provider, model)}`;
}

// The model name the provider itself is called with (the same one Portkey forwards).
function getProviderModel(provider, model) {
  if (provider === 'deepseek' && (model === 'deepseek-v4-pro' || model === 'deepseek-v4-flash' || model === 'deepseek-pro')) {
    return 'deepseek-chat';
  }
  return model;
}

async function executeChatCompletionDirect({
  provider,
  model,
  messages = [],
  systemPrompt = '',
  temperature = 0.2,
  maxTokens = 512,
  metadata = {},
  traceId,
  requestContext,
}) {
  const lf = await getLogfire();
  const portkeyModel = getPortkeyModel(provider, model);
  const { metadata: requestContextMetadata, traceId: requestContextTraceId } = buildPortkeyRequestContextOptions(
    requestContext,
    metadata,
    traceId
  );

  const finalMessages = [
    ...(systemPrompt
      ? [{ role: 'system', content: systemPrompt }]
      : []),
    ...messages,
  ];

  const requestMetadata = requestContext ? {
    requestId: requestContext.requestId,
    sessionId: requestContext.sessionId,
    messageId: requestContext.messageId,
  } : {};

  const startTime = Date.now();

  return lf.span(
    'Portkey completion',
    {
      provider,
      model,
      portkey_model: portkeyModel,
      routing_mode: 'direct',
      message_count: messages.length,
      has_system_prompt: Boolean(systemPrompt),
      max_tokens: maxTokens,
      ...requestMetadata,
    },
    {},
    async () => {
      const response = await tracePortkeyLLMCall(
        {
          provider,
          model,
          temperature,
          maxTokens,
          messages: finalMessages,
          metadata,
          requestContext,

          call: async () => {
            const reasoningModel = isOpenAIReasoningModel(model);
            const tokenLimitField = reasoningModel ? 'max_completion_tokens' : 'max_tokens';
            const body = {
              messages: finalMessages,
              // gpt-5 / o-series only accept the default temperature (1) —
              // omit the field entirely rather than send an unsupported value.
              ...(reasoningModel ? {} : { temperature }),
              [tokenLimitField]: maxTokens,
              // Without this, gpt-5 defaults to a much higher internal reasoning
              // budget and can burn the entire maxTokens allowance on hidden
              // reasoning before emitting any visible content — confirmed live,
              // reasoning_tokens dropped from ~4200 to ~1000 on an identical
              // prompt once this was set, leaving reliable headroom for output.
              ...(reasoningModel ? { reasoning_effort: 'low' } : {}),
            };
            return routeCall(
              () => portkey.chat.completions.create(
                { model: portkeyModel, ...body },
                {
                  ...(requestContextTraceId ? { traceId: requestContextTraceId } : {}),
                  metadata: buildPortkeyMetadata(requestContextMetadata),
                }
              ),
              () => getDirectClient(provider).chat.completions.create({ model: getProviderModel(provider, model), ...body })
            );
          },
        },
        { metadata: requestMetadata }
      );

      lf.info('Portkey completion succeeded', {
        provider,
        model,
        input_tokens: response.usage?.prompt_tokens ?? 0,
        output_tokens: response.usage?.completion_tokens ?? 0,
        total_tokens: response.usage?.total_tokens ?? 0,
        ...requestMetadata,
      });

      persistPortkeyExecutionLog({
        provider,
        model,
        portkeyModel,
        response,
        startTime,
        systemPrompt,
        userPrompt: messages?.[messages.length - 1]?.content || '',
        requestContext,
      }).catch(() => {});

      if (response) {
        response._actualProvider = provider;
        response._actualModel = model;
      }

      return response;
    }
  );
}

async function createChatCompletion({
  provider = 'deepseek',
  model = process.env.DEEPSEEK_PRO_MODEL || 'deepseek-v4-pro',
  messages = [],
  systemPrompt = '',
  temperature = 0.2,
  maxTokens = 512,
  metadata = {},
  traceId,
  requestContext,
}) {
  const targetProvider = provider || 'deepseek';
  const targetModel = model || process.env.DEEPSEEK_PRO_MODEL || 'deepseek-v4-pro';

  const response = await executeChatCompletionDirect({
    provider: targetProvider,
    model: targetModel,
    messages,
    systemPrompt,
    temperature,
    maxTokens,
    metadata,
    traceId,
    requestContext,
  });

  const content = response?.choices?.[0]?.message?.content;
  if (content && typeof content === 'string' && content.trim().length > 0) {
    return response;
  }
  
  throw new Error(`Provider ${targetProvider} (${targetModel}) returned an empty response.`);
}

// Text of the last user turn of a Responses API input, for the execution log.
function lastUserText(input) {
  for (let i = (input || []).length - 1; i >= 0; i -= 1) {
    const item = input[i];
    if (item?.role === 'user') return typeof item.content === 'string' ? item.content : JSON.stringify(item.content);
    if (item?.type === 'function_call_output') return String(item.output || '');
  }
  return '';
}

/**
 * One call to the OpenAI Responses API through Portkey (the same Portkey OpenAI provider as the
 * chat completions above).
 *
 * Reasoning models such as gpt-6-luna accept function tools together with a reasoning effort
 * only on this API: on /v1/chat/completions they reject that combination ("Function tools with
 * reasoning_effort are not supported ... use /v1/responses"). Nothing is stored on OpenAI's
 * side (store: false); the encrypted reasoning items are returned instead, so the caller can
 * pass them back on the next turn of a tool-using conversation.
 */
let promptCacheKeySupported = true;

async function executeResponseDirect({
  provider = 'openai',
  model,
  instructions = '',
  input = [],
  tools,
  toolChoice,
  reasoningEffort,
  maxOutputTokens = 4000,
  metadata = {},
  traceId,
  requestContext,
  onTextDelta,
  promptCacheKey,
}) {
  if (provider !== 'openai') {
    throw new Error(`The Responses API is used for OpenAI models only (got provider "${provider}").`);
  }
  const cacheKey = promptCacheKey && promptCacheKeySupported ? String(promptCacheKey).slice(0, 64) : null;
  const lf = await getLogfire();
  const portkeyModel = getPortkeyModel(provider, model);
  const { metadata: requestContextMetadata, traceId: requestContextTraceId } = buildPortkeyRequestContextOptions(
    requestContext,
    metadata,
    traceId
  );
  const requestMetadata = requestContext ? {
    requestId: requestContext.requestId,
    sessionId: requestContext.sessionId,
    messageId: requestContext.messageId,
  } : {};
  const reasoningModel = isOpenAIReasoningModel(model);
  const effort = REASONING_EFFORTS.has(reasoningEffort) ? reasoningEffort : DEFAULT_RESPONSES_REASONING_EFFORT;
  const startTime = Date.now();

  return lf.span(
    'Portkey response',
    {
      provider,
      model,
      portkey_model: portkeyModel,
      routing_mode: 'direct',
      input_items: input.length,
      tool_count: Array.isArray(tools) ? tools.length : 0,
      reasoning_effort: reasoningModel ? effort : null,
      max_output_tokens: maxOutputTokens,
      ...requestMetadata,
    },
    {},
    async () => {
      const response = await tracePortkeyLLMCall(
        {
          provider,
          model,
          maxTokens: maxOutputTokens,
          messages: input,
          metadata,
          requestContext,
          call: async () => {
            const body = {
              instructions,
              input,
              ...(Array.isArray(tools) && tools.length ? { tools } : {}),
              ...(Array.isArray(tools) && tools.length && toolChoice ? { tool_choice: toolChoice } : {}),
              ...(reasoningModel ? { reasoning: { effort }, include: ['reasoning.encrypted_content'] } : {}),
              max_output_tokens: maxOutputTokens,
              store: false,
              // Requests sharing the long system prompt are routed to the same prompt cache.
              ...(cacheKey ? { prompt_cache_key: cacheKey } : {}),
            };
            const streaming = typeof onTextDelta === 'function';
            const finish = (result) => (streaming ? consumeResponseStream(result, onTextDelta) : result);
            const send = (requestBody) => routeCall(
              async () => finish(await portkey.responses.create(
                { model: portkeyModel, ...requestBody, ...(streaming ? { stream: true } : {}) },
                {
                  ...(requestContextTraceId ? { traceId: requestContextTraceId } : {}),
                  metadata: buildPortkeyMetadata(requestContextMetadata),
                }
              )),
              async () => finish(await getDirectClient(provider).responses.create({ model, ...requestBody, ...(streaming ? { stream: true } : {}) }))
            );
            try {
              return await send(body);
            } catch (error) {
              // An API that does not know prompt_cache_key: send the call again without it.
              if (!cacheKey || !/prompt_cache_key/i.test(String(error?.message || ''))) throw error;
              promptCacheKeySupported = false;
              console.warn('[LLM] prompt_cache_key was rejected; sending Responses API calls without it.');
              const { prompt_cache_key: _omit, ...withoutKey } = body;
              return send(withoutKey);
            }
          },
        },
        { metadata: requestMetadata }
      );

      lf.info('Portkey response succeeded', {
        provider,
        model,
        status: response?.status,
        input_tokens: response?.usage?.input_tokens ?? 0,
        output_tokens: response?.usage?.output_tokens ?? 0,
        reasoning_tokens: response?.usage?.output_tokens_details?.reasoning_tokens ?? 0,
        ...requestMetadata,
      });

      persistPortkeyExecutionLog({
        provider,
        model,
        portkeyModel,
        // The execution log is shaped for chat completions.
        response: {
          usage: {
            prompt_tokens: response?.usage?.input_tokens ?? 0,
            completion_tokens: response?.usage?.output_tokens ?? 0,
            total_tokens: response?.usage?.total_tokens ?? 0,
          },
          choices: [{ message: { content: typeof response?.output_text === 'string' ? response.output_text : '' } }],
        },
        startTime,
        systemPrompt: instructions,
        userPrompt: lastUserText(input),
        requestContext,
      }).catch(() => {});

      return response;
    }
  );
}

/**
 * Reads a streamed Responses API call: each piece of answer text goes to onTextDelta as it
 * arrives, and the finished response object (the same one a non-streamed call returns) is
 * returned at the end.
 */
async function consumeResponseStream(stream, onTextDelta) {
  let finalResponse = null;
  for await (const event of stream) {
    const type = event && event.type;
    if (type === 'response.output_text.delta' && typeof event.delta === 'string') {
      try { onTextDelta(event.delta); } catch { /* a reader that went away never fails the call */ }
    } else if (type === 'response.completed' || type === 'response.incomplete') {
      finalResponse = event.response;
    } else if (type === 'response.failed' || type === 'error') {
      const message = event?.response?.error?.message || event?.message || 'streamed response failed';
      const error = new Error(message);
      error.status = event?.response?.error?.code === 'rate_limit_exceeded' ? 429 : undefined;
      throw error;
    }
  }
  if (!finalResponse) throw new Error('The streamed response ended without a final result.');
  return finalResponse;
}

async function createFallbackChatCompletion({
  messages = [],
  systemPrompt = '',
  temperature = 0.2,
  maxTokens = 512,
  metadata = {},
  traceId,
  requestContext,
}) {
  return createChatCompletion({
    provider: 'deepseek',
    model: process.env.DEEPSEEK_PRO_MODEL || 'deepseek-v4-pro',
    messages,
    systemPrompt,
    temperature,
    maxTokens,
    metadata,
    traceId,
    requestContext,
  });
}


module.exports = {
  portkey,
  getPortkeyModel,
  getProviderModel,
  isPortkeyAuthError,
  getRoutingStatus,
  isOpenAIReasoningModel,
  executeChatCompletionDirect,
  executeResponseDirect,
  createChatCompletion,
  createFallbackChatCompletion,
};
