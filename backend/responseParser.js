function cleanResponseText(text) {
  if (!text) return '';

  return String(text)
    .replace(/\uFFFD/g, '')
    .replace(/â€™/g, "'")
    .replace(/â€˜/g, "'")
    .replace(/â€œ/g, '"')
    .replace(/â€/g, '"')
    .replace(/â€“/g, '–')
    .replace(/â€”/g, '—')
    .replace(/â€‘/g, '-')
    .replace(/â€¯/g, ' ')
    .replace(/Â/g, '')
    .trim();
}

function normalizeFollowUpQuestions(payload) {
  const normalizeList = (value) => {
    if (Array.isArray(value)) {
      return value
        .map(item => (item == null ? null : toUserVoice(item)))
        .filter(Boolean);
    }

    if (typeof value === 'string') {
      return value
        .split(/\r?\n/)
        .map(item => toUserVoice(item))
        .filter(Boolean);
    }

    return [];
  };

  if (Array.isArray(payload)) {
    return normalizeList(payload);
  }

  if (typeof payload === 'string') {
    return normalizeList(payload);
  }

  if (payload && typeof payload === 'object') {
    const keys = [
      'follow_up_questions',
      'followUpQuestions',
      'followup_questions',
      'suggestions',
      'suggested_questions',
      'suggestedQuestions',
      'recommended_questions',
      'recommendedQuestions',
      'followUps'
    ];

    for (const key of keys) {
      const value = payload[key];
      if (value !== undefined && value !== null) {
        const normalized = normalizeList(value);
        if (normalized.length) {
          return normalized;
        }
      }
    }
  }

  return [];
}

/**
 * A suggested follow-up in the user's voice. The reader clicks it to send it as their own
 * question, so "Would you like the titles of the 8 circulars?" (the assistant offering) becomes
 * "Can you give me the titles of the 8 circulars?". A question that asks the reader for facts
 * ("Is your company listed?") cannot be sent by the reader and is dropped (null).
 */
function toUserVoice(question) {
  let q = String(question || '').replace(/\s+/g, ' ').replace(/^["'“‘]+|["'”’]+$/g, '').trim();
  if (!q) return null;
  const mine = (text) => text.replace(/\byour\b/gi, 'my').replace(/\byours\b/gi, 'mine').replace(/\byourself\b/gi, 'myself');
  const ask = (text) => `${text.replace(/[?.!]+$/, '').trim()}?`;
  let m;
  if ((m = q.match(/^(?:would|do|did) you (?:like|want|wish) me to (.+)$/i)) || (m = q.match(/^(?:shall|should|can|may) I (.+)$/i))) {
    return ask(`Can you ${mine(m[1])}`);
  }
  if ((m = q.match(/^(?:would|do) you (?:like|want|wish) to (?:know|understand|learn|find out) (.+)$/i))) {
    return ask(`Can you tell me ${mine(m[1])}`);
  }
  if ((m = q.match(/^(?:would|do) you (?:like|want|wish) to (?:see|view|get|have|receive|look at|review) (.+)$/i))) {
    return ask(`Can you show me ${mine(m[1])}`);
  }
  if ((m = q.match(/^(?:would|do) you (?:like|want|wish) to (\w+) (.+)$/i))) {
    return ask(`Can you help me ${m[1].toLowerCase()} ${mine(m[2])}`);
  }
  if ((m = q.match(/^(?:would|do) you (?:like|want|need) (.+)$/i))) {
    return ask(`Can you give me ${mine(m[1])}`);
  }
  // Asks the reader for a fact of their case: not something the reader can send.
  if (/^(?:is|are|was|were|does|do|did|has|have|had|will)\s+your\b/i.test(q) || /^(?:are|were|have|had|did|do)\s+you\b/i.test(q)) return null;
  if (/^(?:what|which|how|when|where|who)\b[^?]*\b(?:your|you)\b/i.test(q) && !/\b(?:can|could|would) you\b/i.test(q)) {
    // "What is your company's turnover?" asks the reader; "What do you mean by ...?" does not.
    if (/\byour\b/i.test(q)) return null;
  }
  return q;
}

/**
 * Splits a model answer into the answer text and its follow-up suggestions.
 *
 * @param {string} rawAnswer
 * @param {Object} [options] { keepSourcesSection }: keep the answer's own Sources section (a
 *   Reasoning Agent answer lists its sources with pinpoints and weight tags as part of its format).
 */
function parseAnswerAndSuggestions(rawAnswer, { keepSourcesSection = false } = {}) {
  let answer = cleanResponseText(rawAnswer);
  let suggestions = [];

  // The model sometimes spaces the tag ("--- SUGGESTIONS ---"); every spelling ends the answer.
  const markerRegex = /(?:\*\*|__)?\s*-{2,}\s*SUGGESTIONS\s*-{2,}\s*(?:\*\*|__)?/i;
  const match = markerRegex.exec(answer);

  if (match) {
    const suggestionText = answer.slice(match.index + match[0].length);

    answer = answer.slice(0, match.index).trim();
    answer = answer.replace(/\n\s*---\s*$/g, '').replace(/\n\s*\*\*\s*$/g, '').trim();

    suggestions = suggestionText
      .split(/\r?\n/)
      .map(line => cleanResponseText(line)
        .replace(/^[-*]\s*/, '')
        .replace(/^\d+[.)]\s*/, '')
        .replace(/^\*\*(.*?)\*\*$/, '$1')
        .trim())
      .filter(Boolean)
      .slice(0, 3);
  }

  // Strip any trailing manual "Sources:" section from text response
  // (The UI frontend renders the interactive Source Citations panel automatically)
  // Only a line that is just the heading ("Sources", "**Sources Used:**") starts that
  // section; a sentence that merely begins with the word "Sources" is part of the answer.
  if (!keepSourcesSection) {
    answer = answer.replace(/\n+[ \t]*(?:#{1,6}[ \t]*)?(?:\*\*|__)?[ \t]*Sources(?:[ \t]+Used)?[ \t]*:?[ \t]*(?:\*\*|__)?[ \t]*:?[ \t]*(?:\n[\s\S]*)?$/i, '').trim();
  }

  return {
    answer,
    suggestions: normalizeFollowUpQuestions(suggestions)
  };
}

module.exports = {
  toUserVoice,
  cleanResponseText,
  normalizeFollowUpQuestions,
  parseAnswerAndSuggestions
};
