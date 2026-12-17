/**
 * noAnswer.js
 *
 * When nothing on point is found the reader gets a reply that is not a dead end: one rephrased
 * question they can click to ask (or edit), and a tip. The client asked (2026-12-17) that the
 * reply not say "I couldn't find authority ..." nor list what was searched, so it reads:
 *   You could try asking: "<rephrased question, specific to the user's query>"
 *   Tip: naming the statute, the regulation or the type of transaction usually helps.
 * HEADLINE is still how an answer is recognised as a no-answer inside the pipeline
 * (citations.isNoAnswer); it is never shown. stripNoAnswerLead() removes it, and the list of
 * what was searched, from replies saved before this change.
 */

const HEADLINE = "I couldn't find authority on this in the CLA database.";
const TIP = 'Tip: naming the statute, the regulation or the type of transaction usually helps.';
const AREAS_SEARCHED = 'statutes, rules and regulations, notifications, circulars, case law, articles, expert queries and Dr. K R Chandratre’s books';

const REPHRASE_PROMPT = `You help a user of CLA Online, an Indian corporate law research database (Companies Act, SEBI regulations, FEMA, IBC, competition law, case law, circulars, notifications and CLA books). Their question found no authority. Rewrite it ONCE as a sharper research question that is more likely to find authority: name the statute or regulation and the provision or type of transaction where that is clear from the question, keep the user's meaning, keep it to one sentence under 30 words, and end it with a question mark. If the question is not about Indian corporate or commercial law, rewrite it as the closest corporate-law question. Reply with the question only.`;

function cleanSuggestion(text, question) {
  let s = String(text || '').split('\n').map((l) => l.trim()).find(Boolean) || '';
  s = s.replace(/^["'“”‘’\s]+|["'“”‘’\s]+$/g, '').replace(/^(?:you could try asking|try|question)\s*:\s*/i, '').trim();
  if (!s || s.length < 12 || s.length > 260) return null;
  if (!/[?]$/.test(s)) s = `${s.replace(/[.!]+$/, '')}?`;
  if (s.toLowerCase() === String(question || '').trim().toLowerCase()) return null;
  return s;
}

/**
 * @param {Object}   options
 * @param {string}   options.question   the question as asked (or its standalone form)
 * @param {Function} [options.generate] LLM call ({systemPrompt, messages, ...}) -> {content}
 * @param {string[]} [options.instruments] statutes the question was understood to be about
 * @returns {Promise<{answer: string, no_answer: {suggestion: string|null, searched: string}}>}
 */
async function buildNoAnswerReply({ question, generate = null, instruments = [] }) {
  let suggestion = null;
  if (generate && question) {
    try {
      const response = await Promise.race([
        generate({
          systemPrompt: REPHRASE_PROMPT,
          messages: [{ role: 'user', content: String(question).slice(0, 1000) }],
          temperature: 0.2,
          maxTokens: 120,
        }),
        new Promise((resolve) => setTimeout(() => resolve(null), 12000)),
      ]);
      suggestion = cleanSuggestion(response && (response.content || response.text), question);
    } catch (error) {
      console.warn('[No answer] Could not draft a rephrased question:', error?.message || error);
    }
  }

  const named = (instruments || []).filter(Boolean).slice(0, 3);
  const searched = named.length
    ? `${AREAS_SEARCHED}, focusing on ${named.join(', ')}`
    : AREAS_SEARCHED;

  const lines = [];
  if (suggestion) lines.push(`You could try asking: [${suggestion}](#ask)`, '');
  lines.push(TIP);
  return { answer: lines.join('\n'), no_answer: { suggestion, searched } };
}

/** A no-answer reply without its "I couldn't find authority ..." and "I searched ..." lines. */
function stripNoAnswerLead(text) {
  const t = String(text || '');
  if (!/could(?:n['’]t| not) find (?:any )?authority/i.test(t) || t.length > 1200) return t;
  const out = t
    .replace(/^[ \t]*I could(?:n['’]t| not) find (?:any )?authority[^\n]*\n?/gim, '')
    .replace(/^[ \t]*I searched [^\n]*\n?/gim, '')
    .replace(/^\s+/, '')
    .replace(/\n{3,}/g, '\n\n');
  return out.trim() || TIP;
}

module.exports = { buildNoAnswerReply, cleanSuggestion, stripNoAnswerLead, HEADLINE, TIP };
