const { getLLMProvider } = require('./llm/factory');
const { settings } = require('./config');

/**
 * Reads an incoming question against the conversation so far.
 *
 * A follow-up ("also tell case laws for it", "is there any residency requirement", "go back
 * to my first question", "no, it was a follow-up to my earlier question") is rewritten into a
 * self-contained legal question, which is what search, the safety check and the answer see.
 * The model sees every question of the chat (so the reader can go back to any of them) and the
 * recent answers.
 */

const RECENT_TURNS = 8;          // messages shown in full-ish
const USER_CHARS = 700;
const ASSISTANT_CHARS = 1100;
const MAX_QUESTIONS = 30;

function plainAnswer(text) {
  return String(text || '')
    .replace(/\[(\d{1,2})\](?!\()/g, '')
    .replace(/---SUGGESTIONS---[\s\S]*$/i, '')
    .replace(/\[([^\]]+)\]\(#ask\)/g, '$1')
    .replace(/[*_=`>#]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function clip(text, max) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

// Words that only make sense with an earlier turn: "it", "this", "also", "what about", ...
const DEPENDENT = /^(?:and|also|but|so|then|ok(?:ay)?|what about|how about|same|similarly|further|in that case|no[,.! ]|not that|i meant|i mean|that'?s not)\b|\b(?:it|its|this|that|these|those|such|them|they|the same|above|earlier|previous|before|first question|last question|my question|you said|your answer|the answer)\b/i;

/** Used when the model cannot be reached: link a short dependent question to the last one. */
function heuristicFollowUp(question, history) {
  const lastUser = [...history].reverse().find((h) => h.role === 'user');
  if (!lastUser) return null;
  const words = question.split(/\s+/).filter(Boolean).length;
  if (words > 18 || !DEPENDENT.test(question)) return null;
  return `${question.replace(/[?.!\s]+$/, '')} (in the context of: ${clip(lastUser.content, 300)})`;
}

async function loadHistory(db, sessionId) {
  const docs = await db.collection('chat_messages')
    .find({ session_id: sessionId })
    .sort({ sequence_number: 1, created_at: 1 })
    .limit(200)
    .toArray();
  return docs
    .filter((d) => d.content && !(d.metadata && d.metadata.pending))
    .map((d) => ({ role: d.role === 'assistant' ? 'assistant' : 'user', content: d.content || '' }));
}

function conversationBlock(history, earlierQuestions) {
  const questions = (earlierQuestions && earlierQuestions.length
    ? earlierQuestions
    : history.filter((h) => h.role === 'user').map((h) => h.content)).slice(-MAX_QUESTIONS);
  const recent = history.slice(-RECENT_TURNS);
  const parts = [];
  if (questions.length) {
    parts.push(`EVERY QUESTION ASKED IN THIS CHAT SO FAR (oldest first):\n${questions.map((q, i) => `Q${i + 1}. ${clip(q, 300)}`).join('\n')}`);
  }
  // The first exchange is kept even when it is long gone from the recent turns: readers go back to it.
  const first = history.findIndex((h) => h.role === 'user');
  if (first >= 0 && history.length > RECENT_TURNS && history[first + 1] && history[first + 1].role === 'assistant') {
    parts.push(`THE FIRST EXCHANGE:\nUser: ${clip(history[first].content, USER_CHARS)}\nAssistant: ${clip(plainAnswer(history[first + 1].content), ASSISTANT_CHARS)}`);
  }
  parts.push(`THE MOST RECENT TURNS:\n${recent.map((h) => (h.role === 'user'
    ? `User: ${clip(h.content, USER_CHARS)}`
    : `Assistant: ${clip(plainAnswer(h.content), ASSISTANT_CHARS)}`)).join('\n')}`);
  return parts.join('\n\n');
}

/** The other chats of the reader's project (chatStore.projectContext), as text. */
function projectBlock(project, { answerChars = 700, gistChars = 0, maxGists = 24 } = {}) {
  if (!project || !project.questions || !project.questions.length) return '';
  const parts = [`QUESTIONS ASKED IN THE OTHER CHATS OF THIS PROJECT ("${clip(project.name, 80)}"):\n${project.questions.map((q, i) => `- [chat "${clip(q.chat, 70)}"] ${clip(q.question, 220)}${gistChars && q.gist && i < maxGists ? `\n  Answered in short: ${clip(q.gist, gistChars)}` : ''}`).join('\n')}`];
  if (project.exchanges && project.exchanges.length) {
    parts.push(`THE EXCHANGES CLOSEST TO THE LATEST QUESTION:\n${project.exchanges.map((e) => `Chat "${clip(e.chat, 70)}"\nUser: ${clip(e.question, 400)}\nAssistant: ${clip(plainAnswer(e.answer), answerChars)}`).join('\n\n')}`);
  }
  return parts.join('\n\n');
}

async function contextualizeUserQuery({ question, chatHistory = [], earlierQuestions = null, db = null, sessionId = null, generate = null, project = null }) {
  const rawQuestion = String(question || '').trim();
  if (!rawQuestion) {
    return { standaloneQuery: rawQuestion, isFollowUp: false, originalQuestion: rawQuestion };
  }

  let history = Array.isArray(chatHistory) ? chatHistory.filter((h) => h && String(h.content || '').trim()) : [];
  if (history.length === 0 && sessionId && db) {
    try {
      history = await loadHistory(db, sessionId);
    } catch (err) {
      console.warn('[Contextualizer] Failed to load history from DB:', err.message);
    }
  }
  // The question being asked may already be saved as the last message.
  if (history.length && history[history.length - 1].role === 'user' && String(history[history.length - 1].content).trim() === rawQuestion) {
    history = history.slice(0, -1);
  }
  const otherChats = projectBlock(project);
  const hasHistory = history.some((h) => h.role === 'user');
  if (!hasHistory && !otherChats) {
    return { standaloneQuery: rawQuestion, isFollowUp: false, originalQuestion: rawQuestion, history: [] };
  }

  const prompt = `You read a chat between a user and an Indian corporate-law research assistant, and decide how the LATEST question relates to it.

${hasHistory ? conversationBlock(history, earlierQuestions) : 'THIS CHAT HAS NO EARLIER TURNS.'}${otherChats ? `\n\n${otherChats}\n\nThe chats of a project share one matter. The latest question can build on another chat of the project: resolve it against that chat when it says so ("the other chat", "earlier", "the company we discussed") or cannot be understood without it. This chat comes first when both would fit. A question that is complete in itself is NEW, even when the project has dealt with a similar topic.` : ''}

LATEST USER QUESTION:
"${rawQuestion}"

Decide:
- FOLLOW-UP: the latest question depends on the chat for its meaning. Typical signs: it is short or elliptical; it uses "it", "this", "that", "these", "such", "the above", "also", "and", "what about"; it asks about a requirement, exception, penalty, case law, procedure or form without naming the subject (e.g. "Is there any residency requirement under Indian law" right after a question about foreign nationals as directors means the residency requirement for directors of an Indian company, under section 149(3) of the Companies Act, 2013); or it points back to an earlier question or answer ("my first question", "going back to", "in your earlier answer", "you said", "are you sure", "why", "explain point 2"). Resolve it against the turn it refers to: the most recent one unless it names or clearly means an earlier one (use the numbered list of questions).
- CORRECTION: the user says the assistant misunderstood ("no, it was a follow-up to my earlier question", "that is not what I asked", "I meant for private companies"). Then the question to answer is the user's PREVIOUS question read in the sense the user now gives it: rewrite that previous question accordingly.
- CHALLENGE: the user questions or asks to clarify an earlier answer ("are you sure board approval is enough?", "why did you say X?"). Rewrite it as a question about the legal point in issue, naming the provision or topic.
- NEW: a self-contained question on a new topic. Return it unchanged.

The rewritten question must be one complete legal research question that a reader who never saw the chat would understand: name the statute, section, instrument, company type or concept from the chat. Never answer the question. Keep the user's own wording where it is already clear.

Respond with JSON only:
{"type": "follow_up" | "correction" | "challenge" | "new", "refersTo": <number of the question it builds on, or null>, "standaloneQuery": "...", "reasoning": "one short sentence"}`;

  try {
    const run = generate || (async (request) => {
      const provider = getLLMProvider('deepseek', settings.DEEPSEEK_FLASH_MODEL || 'deepseek-v4-flash');
      return provider.generate(request);
    });
    const response = await run({
      systemPrompt: prompt,
      messages: [{ role: 'user', content: 'Return the JSON object now.' }],
      temperature: 0.1,
    });

    const contentStr = String(
      response?.content ||
      response?.text ||
      response?.response ||
      response?.message?.content ||
      '{}'
    ).trim();

    const jsonMatch = contentStr.match(/\{[\s\S]*\}/);
    const parsed = JSON.parse(jsonMatch ? jsonMatch[0] : contentStr);

    const type = ['follow_up', 'correction', 'challenge', 'new'].includes(parsed.type)
      ? parsed.type
      : (parsed.isFollowUp ? 'follow_up' : 'new');
    const isFollowUp = type !== 'new';
    const standaloneQuery = String(parsed.standaloneQuery || rawQuestion).trim() || rawQuestion;

    console.log('[Contextualizer] Contextualization result:', {
      originalQuestion: rawQuestion,
      type,
      refersTo: parsed.refersTo ?? null,
      standaloneQuery,
      reasoning: parsed.reasoning || '',
    });

    return {
      standaloneQuery: isFollowUp ? standaloneQuery : rawQuestion,
      isFollowUp,
      followUpType: type,
      originalQuestion: rawQuestion,
      reasoning: parsed.reasoning || '',
      history,
    };
  } catch (err) {
    const fallback = heuristicFollowUp(rawQuestion, history);
    console.warn(`[Contextualizer] Model unavailable (${err.message}); ${fallback ? 'linked to the previous question' : 'question kept as asked'}.`);
    return fallback
      ? { standaloneQuery: fallback, isFollowUp: true, followUpType: 'follow_up', originalQuestion: rawQuestion, history }
      : { standaloneQuery: rawQuestion, isFollowUp: false, originalQuestion: rawQuestion, history };
  }
}

module.exports = { projectBlock, contextualizeUserQuery, heuristicFollowUp, conversationBlock };
