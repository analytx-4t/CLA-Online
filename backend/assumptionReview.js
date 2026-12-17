/**
 * assumptionReview.js
 *
 * The client wants an "Assumptions" section only when the answer really depends on it: a fact
 * the question does not give, where a different fact would change the answer (for example a
 * legal exception would apply). Restating the question's premise ("This is a genuine rights
 * offer ...") or a distinction the Analysis already draws is not an assumption.
 *
 * A fast model reads the question, the answer and each listed assumption and keeps only the
 * real ones; the section goes when none is left. If the model cannot be reached, the
 * deterministic rules of citations.pruneAssumptions() apply instead.
 */

const { pruneAssumptions } = require('./citations');

const TIMEOUT_MS = 10000;

const SYSTEM_PROMPT = `You review the "Assumptions" section of a legal research answer.

An item belongs there ONLY if all of these hold:
1. It is a fact about the user's situation that the question does not state.
2. The answer's conclusion actually depends on it: if the fact were different, the answer would be different (for example, an exception would apply, a different provision would govern, an approval would or would not be needed).
3. It is not simply what the question already says or presupposes (for example "this is a genuine rights offer" when the user asked about a rights offer), and not a restatement of a distinction, rule or qualification the Summary or Analysis already sets out.
4. It is not a general caveat ("the articles may provide otherwise", "subject to the facts") that does not bear on the question asked.

Reply with JSON only, no prose and no code fence: {"keep":[1,3]} listing the numbers of the items to keep (an empty list if none).`;

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

/** { start, afterHeading, end, items: [{ text, start, end }] } of the Assumptions section, or null. */
function locateAssumptions(answer) {
  const text = String(answer || '');
  const heading = text.match(/^##[ \t]+Assumptions?\b[^\n]*$/im);
  if (!heading) return null;
  const start = heading.index;
  const afterHeading = start + heading[0].length;
  const next = text.slice(afterHeading).search(/^##[ \t]+\S|^[^\n]*\b(?:not legal advice|does not constitute legal advice)\b/im);
  const end = next === -1 ? text.length : afterHeading + next;
  const items = [];
  const re = /(?:^|\n)([ \t]*(?:[-*\u2022]|\d+[.)])[ \t]+[^\n]+(?:\n(?![ \t]*(?:[-*\u2022]|\d+[.)])[ \t])[^\n]+)*|[^\n-][^\n]*(?:\n(?!\s*\n)[^\n]+)*)/g;
  const body = text.slice(afterHeading, end);
  let m;
  while ((m = re.exec(body)) !== null) {
    const raw = m[1];
    if (!raw.trim()) continue;
    const itemStart = afterHeading + m.index + m[0].indexOf(raw);
    items.push({ text: raw.trim(), start: itemStart, end: itemStart + raw.length });
  }
  return { start, afterHeading, end, items };
}

/** The answer with only the kept items (1-based numbers) in its Assumptions section. */
function keepAssumptions(answer, keep) {
  const text = String(answer || '');
  const section = locateAssumptions(text);
  if (!section || !section.items.length) return text;
  const kept = section.items.filter((_, i) => keep.has(i + 1));
  if (kept.length === section.items.length) return text;
  const before = text.slice(0, section.start).trimEnd();
  const after = text.slice(section.end).trimStart();
  const middle = kept.length ? `\n\n${text.slice(section.start, section.afterHeading)}\n\n${kept.map((item) => item.text).join('\n')}` : '';
  return `${before}${middle}${after ? `\n\n${after}` : ''}`.replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * @param {Object}   input
 * @param {string}   input.question
 * @param {string}   input.answer
 * @param {Function} input.generate  async ({ systemPrompt, messages, temperature, maxTokens }) => { content }
 * @returns {Promise<{ answer: string, stats: Object }>}
 */
async function reviewAssumptions({ question, answer, generate }) {
  const section = locateAssumptions(answer);
  if (!section || !section.items.length) return { answer, stats: { items: 0 } };
  const rest = `${String(answer).slice(0, section.start)}${String(answer).slice(section.end)}`.slice(0, 9000);
  const items = section.items.map((item, i) => `${i + 1}. ${item.text.replace(/^(?:[-*\u2022]|\d+[.)])\s+/, '')}`).join('\n');
  try {
    const response = await withTimeout(generate({
      systemPrompt: SYSTEM_PROMPT,
      messages: [{ role: 'user', content: `QUESTION\n${question || ''}\n\nTHE ANSWER WITHOUT ITS ASSUMPTIONS\n${rest}\n\nASSUMPTIONS LISTED\n${items}` }],
      temperature: 0,
      maxTokens: 200,
    }), TIMEOUT_MS);
    const raw = String((response && response.content) || '');
    const parsed = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1));
    if (!parsed || !Array.isArray(parsed.keep)) throw new Error('no "keep" list');
    const keep = new Set(parsed.keep.map(Number).filter((n) => Number.isInteger(n)));
    return { answer: keepAssumptions(answer, keep), stats: { items: section.items.length, kept: keep.size, method: 'model' } };
  } catch (error) {
    console.warn(`[Assumptions] Review failed, rules applied instead: ${error.message}`);
    return { answer: pruneAssumptions(answer), stats: { items: section.items.length, method: 'rules', error: error.message } };
  }
}

module.exports = { reviewAssumptions, locateAssumptions, keepAssumptions, SYSTEM_PROMPT };
