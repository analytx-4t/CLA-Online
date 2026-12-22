/**
 * reasoningAgent.js
 *
 * The Reasoning Agent (the "reasoning layer" of CLAOnline).
 *
 * Position in the /api/ask pipeline:
 *
 *   guardrails -> Query Expansion Agent -> first retrieval pass -> REASONING AGENT
 *              -> citation & currency verifier -> cited-only sources -> answer
 *
 * The agent runs on the system prompt the client validated, kept verbatim in
 * CLA_Reasoning_Layer_System_Prompt.txt (repo root). That prompt describes a research method in
 * which the model reasons first and then uses two search tools to confirm and complete its
 * reasoning. This module supplies:
 *
 *   - those two tools, under the names the prompt uses:
 *       Pinecone_Vector_Store_DB   the primary legal database (one content type per search)
 *       Pinecone_Vector_Store_DB1  the books index
 *   - the first retrieval pass (already ranked by authority and currency) as the opening
 *     research material, so the agent's own searches go to what that pass lacks
 *   - a running register of every passage the agent has seen, numbered [Source N] for the whole
 *     conversation, which is what the answer cites and what the verifier checks against
 *   - search, turn and time budgets, after which the agent is asked to write its answer
 *   - short runtime notes appended to the prompt that explain the passage numbering, the
 *     citation markers and the chat formatting. They do not change the prompt's method.
 *
 * The model call and the search are injected (`generate`, `search`) so the loop can be tested
 * without network access. When the agent fails, the caller falls back to the earlier
 * single-pass answer writer, so a provider outage never leaves the user without an answer.
 */

const fs = require('fs');
const path = require('path');
const { settings } = require('./config');
const { formatContextPassage, authorOf } = require('./citations');
const { tierKeyOf, kindsAskedFor } = require('./legalAuthority');

const TOOL_DB = 'Pinecone_Vector_Store_DB';
const TOOL_BOOKS = 'Pinecone_Vector_Store_DB1';
const TOOL_CATALOGUE = 'CLA_Catalogue';

// Content types the prompt names (A2), mapped to the tables of the cla-online-db index.
// The index has no separate notice table: notices are filed with notifications and circulars.
const CONTENT_TYPE_TABLES = {
  Legislation: ['Legislation'],
  Notification: ['Notifications'],
  Circular: ['Circular'],
  Notice: ['Notifications', 'Circular'],
  Caselaws: ['CaseLaws'],
  Commentary: ['CLASE_Commentary'],
  Article: ['Articles'],
  Query: ['Query'],
  Procedure: ['CLASE_Procedure_Details'],
  All: [],
};
const CONTENT_TYPES = Object.keys(CONTENT_TYPE_TABLES);

// Citation markers are one or two digits ([1] .. [99]); see citations.js.
const MAX_PASSAGES = 99;
const RESULTS_PER_SEARCH = 6;
// Time kept back for the final answer: once less than this is left, no new search turn starts.
const FINAL_ANSWER_RESERVE_MS = 55000;
// A single model call that runs past the budget by more than this is abandoned.
const CALL_GRACE_MS = 45000;
const MAX_QUERY_CHARS = 400;

const NO_AUTHORITY_TEXT = 'I could not find authority on this in the CLAOnline database. Please try rephrasing or narrowing your question.';

// Function tools in the OpenAI Responses API format (gpt-6-luna takes tools together with a
// reasoning effort only on that API; see executeResponseDirect in llm/portkey.js).
const TOOLS = [
  {
    type: 'function',
    name: TOOL_DB,
    description:
      'Primary legal database of CLAOnline: Acts, Rules, Regulations and Schedules (Legislation), '
      + 'notifications, circulars and notices, case law, commentary, procedure notes (with draft resolutions), articles and expert Q&A. '
      + 'Runs ONE search for one instrument or issue and returns the most similar passages, each numbered [Source N].',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description:
            'One instrument or issue, written in the language of the source: section / rule / regulation numbers, '
            + 'defined terms, statutory phrases and the regulator\'s own title wording.',
        },
        content_type: {
          type: 'string',
          enum: CONTENT_TYPES,
          description:
            'The table to search: Legislation, Notification, Circular, Notice, Caselaws, Commentary, Article, Query '
            + '(expert Q&A) or Procedure (procedural guides). Use All only when no single type fits.',
        },
      },
      required: ['query', 'content_type'],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    type: 'function',
    name: TOOL_BOOKS,
    description:
      'CLA books: the publisher\'s own treatises on company law (doctrines, concepts, governance, meetings, KMP, '
      + 'share capital, compliance, disputes, finance and audit). Search them for depth and explanation of a doctrine or '
      + 'concept and to cross-check, and as a fallback when the primary database has nothing on a point that should exist. '
      + 'Returns passages numbered [Source N].',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'One topic or provision to look up in the books.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    type: 'function',
    name: TOOL_CATALOGUE,
    description:
      'The complete index of the CLAOnline collection (every article, notification, circular, case and expert query, '
      + 'and the CLA books), filtered by author, by date range or by words in the title. Use it whenever the question needs '
      + 'a COMPLETE list rather than the most similar passages: "all amendments / notifications / circulars issued in '
      + 'December 2026", "what articles or books by Dr. X are in the database", "how many ...". Returns the total count, '
      + 'the matching entries and, for up to 40 of them, their opening passage numbered [Source N].',
    parameters: {
      type: 'object',
      properties: {
        content_types: {
          type: 'array',
          items: { type: 'string', enum: ['Article', 'Notification', 'Circular', 'Caselaws', 'Query', 'Book'] },
          description: 'Kinds of record to list; empty for all kinds.',
        },
        author: { type: ['string', 'null'], description: 'Author name, e.g. "K R Chandratre", or null.' },
        date_from: { type: ['string', 'null'], description: 'Earliest date, YYYY-MM-DD, or null.' },
        date_to: { type: ['string', 'null'], description: 'Latest date, YYYY-MM-DD, or null.' },
        title_contains: { type: ['string', 'null'], description: 'Words that must all appear in the title, or null.' },
      },
      required: ['content_types', 'author', 'date_from', 'date_to', 'title_contains'],
      additionalProperties: false,
    },
    strict: true,
  },
];

let promptCache = null;

function promptFilePath() {
  return path.resolve(__dirname, '..', settings.REASONING_AGENT_PROMPT_FILE);
}

/** The client's Reasoning Layer System Prompt, exactly as validated. */
function loadReasoningPrompt() {
  const filePath = promptFilePath();
  const mtime = fs.statSync(filePath).mtimeMs;
  if (!promptCache || promptCache.filePath !== filePath || promptCache.mtime !== mtime) {
    const text = fs.readFileSync(filePath, 'utf8').replace(/^﻿/, '').replace(/\r\n?/g, '\n').trim();
    if (!text.includes('{{current_date}}')) {
      throw new Error(`${path.basename(filePath)} has no {{current_date}} placeholder; is it the Reasoning Layer prompt?`);
    }
    promptCache = { filePath, mtime, text };
  }
  return promptCache.text;
}

/** "16 November 2026", in Indian time: the date the prompt treats as today. */
function formatToday(now = new Date()) {
  return new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' }).format(now);
}

function runtimeNotes({ maxSearches, maxRounds }) {
  return `════════════════════════════════════════
RUNTIME NOTES FOR THIS DEPLOYMENT
════════════════════════════════════════
These notes explain how your tools and the chat interface work. They do not change Parts A to D.

R1. Tools. ${TOOL_DB} is Tool 1 and ${TOOL_BOOKS} is Tool 2; ${TOOL_CATALOGUE} lists the whole collection by author, date or title (see R4A). Each call runs one search; to run independent searches in parallel, make several tool calls in the same turn. For Tool 1, set content_type to the table you want. The first message already contains a first search pass over both tools for the question, so spend your searches on what that pass lacks: the definitions clause, the subordinate law, the replacing or consolidating instrument, later amendments, the remaining sub-paragraphs of an entry you rely on, a dedicated regulator rule, an appellate or larger-bench decision. You have about ${maxSearches} searches over ${maxRounds} turns. When they are spent you will be asked to write the answer.

R2. Passages. Every passage you receive, in the first message or from a tool, is labelled "[Source N]" with its type and title and, where known, an "Authority:" line (its weight) and a "Currency:" line (whether it is current law). Numbers are unique for the whole conversation. These numbered passages are the material retrieved in this conversation (A1). Use the Currency line in Step 6.

R2A. Amendments. A Legislation passage is the consolidated text of the instrument; its Currency line says whether a later amendment has been notified, and that amendment's passages are then supplied. Apply it: state the provision as amended by it, cite the amendment's passage, and say what changed under "Conflicts, currency and what changed". Otherwise the text is the current law. Never write up to what date a text is amended ("as amended up to ...", "amended till ...", "text carries amendments through ...", "current through ..."), never say that later amendments were not checked or verified, and never tell the reader to check for them. Give the date of an amendment only where that amendment matters to the answer, or where the question asks when the law was last amended.

R2B. Breadth of authority. The reader expects to see, besides the statute, the case law that interprets the provision, the circulars and notifications that apply it, and the commentary, procedure notes and articles that explain it. Where such a passage bears on the point, use it in the analysis and cite it (a judgment for how the provision is read, a circular for how it is applied, commentary or an article for practice), and search for it (Tool 1 with content_type Caselaws, Circular, Commentary, Procedure or Article) when the first pass has none on a point that should have it. Never take the wording, numbers or thresholds of a provision from secondary material.

R2BA. Commentary by a named author. A book or article passage carries an "Author:" in its heading. The reader wants that author's commentary set beside the law, under the author's name. Where such a passage bears on a point of the answer, give what the author adds to the bare provision (the reason for the rule, how it works in practice, a distinction, a caution, a case the author discusses), and name the author in that same sentence: "Dr. K R Chandratre, in *Legal Doctrines & Principles*, explains that ... [5]." Give the full name and the title in italics the first time, then "Dr. Chandratre". Never write "the book", "the author", "a commentator" or "the commentary" for a person who has a name. Put this commentary at the issue it explains, after the primary law, in as many sentences as it needs and no more; do not collect it in a section of its own or go through the books one by one. Credit an author only with what that author's own passage says, never with the text of the Act or with a court's holding: write "Dr. Chandratre points to *X v. Y* for ...". Many pages quote someone else: where the words you rely on stand in quotation marks in the passage, or it names their origin (a committee or study group report, a judgment, another writer), say whose they are: "Dr. Chandratre quotes the Study Group's report that ...". The Commentary passages (Guide to Companies Act 2013) are CLA's own work and name no author: call that "CLA's *Guide to Companies Act 2013*", and never put a person's name to it. Do not refer to an author as "he" or "she": repeat the name. If an author's view differs from the current Act or Rules, follow the Act and say so.

R2C. Later treatment of cases. Step 5A applies to every case you rely on. A passage may carry a "Later treatment:" line: it says that the case, or a case the passage relies on, was overruled in whole or in part, and by which judgment. Follow it: search for the later judgment (Caselaws) and cite that, and never present the overruled point as the law. A passage without such a line has not been checked: search "[case name] overruled" yourself before the answer rests on it.

R2D. The other chats of the project. When the first message holds "OTHER CHATS OF THIS PROJECT", they are earlier work on the same matter. Use them for the facts of the matter and to keep your answer consistent with what was said there; mention the other chat by its title where that helps the reader. They are never a source of law and have no number: state the law from the numbered passages, and if those show that an earlier answer was wrong or is out of date, say so.

R3. Citing. End every sentence or list item that states law taken from a passage with that passage's number in square brackets, for example "... by special resolution [3]." Cite only the passage that states the point; where two do, write [3][7]. The brackets hold the number and nothing else: never write "[Regulation 3(5), Source 18]", "[Companies Act, 2013, s. 123(3)] [2]", "[Statute]" or any other bracketed reference or weight tag. Every sentence that relies on a passage carries its number, including the last sentence of a paragraph. Never invent a number and never cite a passage you were not given. Cite pinpoint: name the provision itself in the sentence (section, sub-section, rule, regulation, paragraph) rather than the Act as a whole. Do NOT write a Sources section, a list of authorities or a bibliography: the chat shows the numbered sources, each with its pinpoint, under the answer, so any list in the answer only repeats them. A book or article is named by its author and title as R2BA says (the passage heading gives both), never by its file name.

R4. Format (this replaces the order of items in Part C; the content of each item is unchanged). Do NOT write a "Position" line and do NOT write a "Route map": they add nothing to the analysis. Write, in this order:
  "## Summary": the short answer in one to three sentences; the first sentence answers the question directly with the key condition.
  "## Analysis": the step-by-step analysis (Part C items 5 to 8), with a "### " sub-heading per issue (for example "### Governing provision", "### Parallel regimes and other requirements", "### Consequences of breach", "### Conflicts, currency and what changed"); leave out any item the question does not raise. Where two or more routes matter, deal with each route inside the analysis.
  "## Assumptions": only when the answer turns on a fact the question does not give, so that a different fact would change the outcome (for example, a legal exception would apply if the facts were otherwise): each such fact with the outcome for each branch, in a few lines. Never list as an assumption that the transaction is genuine or is what the question describes, a distinction or characterisation the Analysis already draws, or a general caveat. If there is no such fact, leave the "## Assumptions" heading out altogether.
  Then the "Please note" line if A7 allows it.
Make each point once. Do not restate in the Analysis what the Summary already says, beyond naming the conclusion an issue leads to, and do not repeat a rule, condition or citation in a later section. A LOOKUP question takes "## Summary" and a short "## Analysis" only. Put grids in Markdown tables. Do not use "#" headings.

R4A. Complete lists. When the question asks for everything of a kind (all amendments, notifications or circulars of a period, every work of an author, how many ...), use ${TOOL_CATALOGUE} and cover EVERY entry it returns that answers the question, grouped sensibly (by regulator, by type, by year), with the total count. Never present a partial list as complete; if the list is long, give every title in a compact list and the detail for the most significant ones. When the first message contains a "CATALOGUE" block, that block is the complete list: work from it.

R5. Close with the line "This is legal research, not legal advice." Then, on a new line, write ---SUGGESTIONS--- followed by three follow-up questions the user might ask next, one per line. The user clicks one to send it as their own message, so write each in the user's voice, as a question to you: "What are the titles and dates of the 8 circulars and 3 notifications?", never "Would you like the titles and dates ...?". Never offer anything or ask the user for facts.

R6. Attached documents, when present, are the user's own material: use them for facts only, never as a source of law, and give them no [N] number.

R7. If, after searching, no numbered passage addresses the core of the question at all, reply with exactly this sentence and nothing else: "${NO_AUTHORITY_TEXT}"

R8. Plan your searches so the budget covers every item the answer depends on (the governing entry, its conditions, exemptions and the replacing instrument first). If the budget ends before you find an item, A5 and A7 still apply: never write that "the available material", "the available text" or "the passages" do or do not contain something, and never write "I cannot conclude". Answer every branch you can from the passages and use, at most, the single specific "Please note" line at the end that A7 allows.`;
}

/** The full system prompt: the validated prompt with today's date, then the runtime notes. */
function buildSystemPrompt({ now = new Date(), maxSearches, maxRounds } = {}) {
  const prompt = loadReasoningPrompt().split('{{current_date}}').join(formatToday(now));
  return `${prompt}\n\n${runtimeNotes({ maxSearches, maxRounds })}`;
}

// ---------------------------------------------------------------------------
// Passage register
// ---------------------------------------------------------------------------

function passageKey(r) {
  if (r.embedding_id) return `id|${r.embedding_id}`;
  if (r.record_id !== undefined && r.record_id !== null) return `rec|${r.source_table}|${r.record_id}|${r.chunk_index ?? ''}|${r.page_number ?? ''}`;
  return `text|${String(r.chunk_text || r.content || '').slice(0, 120)}`;
}

/** Every passage shown to the agent, numbered in the order it was first seen (Source N = list[N - 1]). */
class PassageRegister {
  constructor(initial = []) {
    this.list = [];
    this.numberByKey = new Map();
    this.add(initial);
  }

  get full() {
    return this.list.length >= MAX_PASSAGES;
  }

  /** Adds new passages; returns [{ number, passage, isNew }] for every passage it was given that has a number. */
  add(passages) {
    const placed = [];
    for (const passage of passages || []) {
      if (!passage) continue;
      const key = passageKey(passage);
      if (this.numberByKey.has(key)) {
        placed.push({ number: this.numberByKey.get(key), passage: this.list[this.numberByKey.get(key) - 1], isNew: false });
        continue;
      }
      if (this.full) continue;
      this.list.push(passage);
      this.numberByKey.set(key, this.list.length);
      placed.push({ number: this.list.length, passage, isNew: true });
    }
    return placed;
  }
}

// ---------------------------------------------------------------------------
// Tool calls
// ---------------------------------------------------------------------------

function parseArguments(raw) {
  if (raw && typeof raw === 'object') return raw;
  try {
    return JSON.parse(String(raw || '{}'));
  } catch {
    return {};
  }
}

/** A tool call as a search request for the search back end, or an error message for the model. */
function toSearchRequest(call) {
  const name = call?.name;
  const args = parseArguments(call?.arguments);
  if (name === TOOL_CATALOGUE) {
    const kinds = { Article: 'Articles', Notification: 'Notifications', Circular: 'Circular', Caselaws: 'CaseLaws', Query: 'Query', Book: 'Book' };
    const tables = (Array.isArray(args.content_types) ? args.content_types : []).map((t) => kinds[t] || t).filter(Boolean);
    const params = { tables, limit: 200 };
    for (const key of ['author', 'date_from', 'date_to', 'title_contains']) {
      if (args[key] && String(args[key]).trim()) params[key] = String(args[key]).trim().slice(0, 120);
    }
    if (!params.author && !params.date_from && !params.date_to && !params.title_contains && !tables.includes('Book')) {
      return { error: 'Give at least an author, a date range or title words (or content_types ["Book"] for the books).' };
    }
    const label = [params.author, params.date_from && `${params.date_from}..${params.date_to || ''}`, params.title_contains, tables.join('/')].filter(Boolean).join(' ');
    return { request: { tool: 'catalogue', params, label }, label: `catalogue: ${label}` };
  }
  const query = String(args.query || '').replace(/\s+/g, ' ').trim().slice(0, MAX_QUERY_CHARS);
  if (!query) return { error: 'The search needs a non-empty "query".' };
  if (name === TOOL_BOOKS) return { request: { tool: 'books', query, top_k: RESULTS_PER_SEARCH }, label: `books: ${query}` };
  if (name !== TOOL_DB) return { error: `Unknown tool "${name}". Use ${TOOL_DB}, ${TOOL_BOOKS} or ${TOOL_CATALOGUE}.` };
  const contentType = CONTENT_TYPES.find((t) => t.toLowerCase() === String(args.content_type || 'All').trim().toLowerCase()) || 'All';
  return {
    request: { tool: 'db', query, tables: CONTENT_TYPE_TABLES[contentType], top_k: RESULTS_PER_SEARCH },
    label: `${contentType}: ${query}`,
  };
}

function toolResultText(placed, { registerFull }) {
  if (!placed.length) {
    return registerFull
      ? 'No further passages can be added in this conversation. Write the answer from the passages you have.'
      : 'No passages found for this search. Try the instrument\'s exact title, the provision number, the statutory phrase or another content type.';
  }
  return placed
    .map(({ number, passage, isNew }) => (isNew
      ? formatContextPassage(passage, number)
      : `[Source ${number}] (already provided above)`))
    .join('\n\n---\n\n');
}

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)} s`)), ms);
    }),
  ]);
}

// ---------------------------------------------------------------------------
// The opening message
// ---------------------------------------------------------------------------

function describeExpansion(expansion = {}) {
  const lines = [];
  const add = (label, value) => {
    const text = Array.isArray(value) ? value.filter(Boolean).join(', ') : String(value || '').trim();
    if (text && !/^none$/i.test(text)) lines.push(`${label}: ${text}`);
  };
  add('Expanded query', expansion.expandedQuery);
  add('Governing instrument', expansion.primaryAct);
  add('Provisions indicated', expansion.inferredSections);
  add('Key terms', expansion.keywords);
  add('Defined terms', expansion.definedTerms);
  add('Relevant date', expansion.currencyRequirement);
  add('Suggested filters', expansion.suggestedFilters);
  return lines.join('\n');
}

// How to answer a question that continues the conversation (the earlier turns are above).
const FOLLOW_UP_GUIDANCE = {
  follow_up: 'This question continues the conversation above. Answer the point it adds; do not repeat what earlier answers already said, but refer back to them where that helps ("as noted above, ...").',
  correction: 'The user says the previous answer misread their question. Begin with one short sentence acknowledging that, then answer the question as they now mean it.',
  challenge: 'The user is questioning or asking you to clarify an earlier answer. Begin by responding to that directly in one or two sentences: confirm the earlier statement, correct it, or qualify it, and say which. Then give only the law that settles the point, with citations. Do not rewrite the whole earlier answer.',
};

const ON_POINT_KINDS = {
  caselaw: 'Case law', circular: 'Circular', commentary: 'Commentary', procedure: 'Procedure note',
  book: 'Book', article: 'Article', query: 'Expert query',
};

/**
 * The passages beyond the statute that scored as on point. Left to itself the model cites the
 * Act alone even when the database's own procedure note or a circular answers the question, so
 * they are named after the passages, where the instruction is read last.
 */
function onPointSources(openingPlaced) {
  const scoreOf = (p) => Number(p.relevance ?? p.backend_relevance_score) || 0;
  const top = openingPlaced.reduce((max, { passage }) => Math.max(max, scoreOf(passage)), 0);
  const lines = openingPlaced
    // A book passage reaches the first pass only when it is on point (legalAuthority.js, BOOK_KEEP).
    .filter(({ passage }) => ON_POINT_KINDS[tierKeyOf(passage)] && (tierKeyOf(passage) === 'book' ? scoreOf(passage) >= 0.3 : scoreOf(passage) >= Math.max(0.4, top * 0.7)))
    .map(({ number, passage }) => `- [${number}] ${ON_POINT_KINDS[tierKeyOf(passage)]}: ${passage.doc_title || passage.law_title || 'Untitled'}${authorOf(passage) ? `, by ${authorOf(passage)}` : ''}`);
  if (!lines.length) return '';
  return `ALSO ON POINT, BESIDES THE STATUTE (see R2B):\n${lines.join('\n')}\nRead each of these before you write. Where one confirms, explains or applies a point in your answer, or sets out a practical step, say what it adds and cite it at that sentence beside the primary law, for example "... by special resolution [1][10]." Where a person wrote it, the sentence names that person (R2BA). Leave out any that does not bear on the question, and never cite one for something it does not say.`;
}

/**
 * The first-pass passages written by a named person, and that the answer is expected to carry
 * their commentary. Listed last and apart: among the other sources they were read and left out.
 */
function authoredCommentary(openingPlaced) {
  const lines = openingPlaced
    .filter(({ passage }) => tierKeyOf(passage) === 'book' && authorOf(passage))
    .map(({ number, passage }) => `- [${number}] ${authorOf(passage)}, *${passage.doc_title || 'Untitled'}*`);
  if (!lines.length) return '';
  return `COMMENTARY BY NAMED AUTHORS (see R2BA):\n${lines.join('\n')}\nThe reader expects the author's commentary beside the law. In the Analysis, at the issue it explains, give in one to three sentences what the most useful of these passages adds to the statute and the cases, naming the author and the title in the sentence and citing its number. This holds also where the Act or a judgment already settles the point. Leave it out only if none of these passages is about the question.`;
}

// What to do with the kind of source the question names.
const ASKED_FOR_GUIDANCE = {
  commentary: 'The question asks for the COMMENTARY. Set out what the commentary and book passages explain (the purpose of the provision, how its parts work, the points and cases they discuss), naming whose commentary it is each time (R2BA: "Dr. K R Chandratre explains ...", "CLA\'s *Guide to Companies Act 2013* notes ...") and citing them at each sentence, with the statute beside them for the text of the law. Do not answer from the statute alone. If the passages below hold only part of the commentary, search for the rest (Commentary, then the books).',
  procedure: 'The question asks for a PROCEDURE. Give the steps in the order they are taken, as a numbered list: each step with what is done and by whom, the provision, the approval or resolution, the form and the time limit, citing the passage for each. Start from the CLA procedure notes below (they name the provisions the procedure runs under and hold the draft resolutions) and take the steps from the Act and Rules; search for the form, the time limit or the rule that a step still lacks (Procedure, Legislation, then the books). The reader expects to find CLA\'s own procedure note among the sources: at the step it belongs to, say what the note provides (the provisions it lists for this procedure, or the draft Board or members\' resolution it holds) and cite its number there. Leave out only a note on a different procedure.',
};

/** The first-pass passages of the kinds the question asks for, with how to use them. */
function askedForSources(question, openingPlaced) {
  const asked = kindsAskedFor(question);
  const parts = [];
  for (const [kind, guidance] of Object.entries(ASKED_FOR_GUIDANCE)) {
    if (!asked.has(kind)) continue;
    const kinds = kind === 'commentary' ? ['commentary', 'book'] : [kind];
    const lines = openingPlaced
      .filter(({ passage }) => kinds.includes(tierKeyOf(passage)))
      .map(({ number, passage }) => `- [${number}] ${ON_POINT_KINDS[tierKeyOf(passage)]}: ${passage.doc_title || passage.law_title || 'Untitled'}${authorOf(passage) ? `, by ${authorOf(passage)}` : ''}`);
    parts.push(`${guidance}${lines.length ? `\n${lines.join('\n')}` : ''}`);
  }
  return parts.join('\n\n');
}

function buildOpeningMessage({ question, standaloneQuestion, expansion, openingPlaced, attachmentContext, catalogueListing, followUpType = null, projectContext = '' }) {
  const parts = [`QUESTION:\n${question}`];
  if (standaloneQuestion && standaloneQuestion.trim() !== String(question || '').trim()) {
    parts.push(`THE QUESTION READ WITH THE EARLIER CONVERSATION:\n${standaloneQuestion}`);
  }
  if (followUpType && FOLLOW_UP_GUIDANCE[followUpType]) {
    parts.push(`HOW TO ANSWER: ${FOLLOW_UP_GUIDANCE[followUpType]}`);
  }
  if (projectContext) {
    parts.push(`OTHER CHATS OF THIS PROJECT (background only; see R2D):\n${projectContext}`);
  }
  const analysis = describeExpansion(expansion);
  if (analysis) {
    parts.push(`QUERY ANALYSIS (from the Query Expansion Agent; a lead for what to search, never a source of law):\n${analysis}`);
  }
  if (catalogueListing) {
    parts.push(`${catalogueListing}\n\nThis listing is complete for what the question asks (see R4A). The opening passages of the listed entries are in the first search pass below, numbered as sources.`);
  }
  parts.push(openingPlaced.length
    ? `FIRST SEARCH PASS (both tools, ranked by authority and currency):\n\n${toolResultText(openingPlaced, { registerFull: false })}`
    : 'FIRST SEARCH PASS: no passages were found. Search with the tools before answering.');
  const onPoint = catalogueListing ? '' : onPointSources(openingPlaced);
  if (onPoint) parts.push(onPoint);
  const askedFor = catalogueListing ? '' : askedForSources(standaloneQuestion || question, openingPlaced);
  if (askedFor) parts.push(askedFor);
  const authored = catalogueListing ? '' : authoredCommentary(openingPlaced);
  if (authored) parts.push(authored);
  if (attachmentContext) {
    parts.push(`ATTACHED DOCUMENT CONTEXT (the user's own material; see R6):\n${attachmentContext}`);
  }
  return parts.join('\n\n');
}

// ---------------------------------------------------------------------------
// The agent loop
// ---------------------------------------------------------------------------

function defaultGenerate(request) {
  // Required lazily: the provider modules connect to Portkey when they load.
  const { getLLMProvider } = require('./llm/factory');
  const provider = getLLMProvider(settings.REASONING_AGENT_PROVIDER, settings.REASONING_AGENT_MODEL);
  if (typeof provider.respond !== 'function') {
    throw new Error(`REASONING_AGENT_PROVIDER "${settings.REASONING_AGENT_PROVIDER}" has no Responses API support; use "openai".`);
  }
  return provider.respond(request);
}

function addUsage(total, usage = {}) {
  for (const key of ['input_tokens', 'output_tokens', 'reasoning_tokens', 'cached_tokens']) {
    if (Number.isFinite(usage[key])) total[key] = (total[key] || 0) + usage[key];
  }
}

/**
 * Runs the Reasoning Agent for one question.
 *
 * @param {Object}   input
 * @param {string}   input.question            The question as the user asked it.
 * @param {string}   [input.standaloneQuestion] The question rewritten to stand alone (follow-ups).
 * @param {Object}   [input.expansion]         Output of expandLegalQuery().
 * @param {Array}    [input.initialPassages]   The first retrieval pass, in authority order.
 * @param {Array}    [input.history]           Earlier turns: [{ role, content }].
 * @param {string}   [input.projectContext]    What the other chats of the project hold (background).
 * @param {string}   [input.attachmentContext] Text of documents the user attached.
 * @param {Function} input.search              async (requests[]) => results[][] (one list per request).
 * @param {Function} [input.generate]          async (request) => { content, toolCalls, outputItems, finishReason,
 *                                             usage, model, provider }: one Responses API turn
 *                                             (OpenAIProvider.respond).
 * @param {Object}   [input.requestContext]    Passed to the provider for tracing.
 * @param {Object}   [input.limits]            Overrides: { maxRounds, maxSearches, timeBudgetMs, maxOutputTokens, reasoningEffort }.
 * @param {Function} [input.onProgress]        Called after each turn with a short status line and
 *                                              { passages } (the passages that turn read for the first time).
 * @returns {Promise<{answer: string, passages: Array, trace: Object}>}
 */
async function runReasoningAgent({
  question,
  standaloneQuestion = '',
  expansion = {},
  initialPassages = [],
  history = [],
  followUpType = null,
  projectContext = '',
  attachmentContext = '',
  catalogueListing = '',
  search,
  generate = defaultGenerate,
  onTextDelta = null,
  requestContext,
  limits = {},
  onProgress = () => {},
  now = () => Date.now(),
}) {
  if (typeof search !== 'function') throw new Error('runReasoningAgent needs a search function.');

  const maxRounds = limits.maxRounds ?? settings.REASONING_AGENT_MAX_TOOL_ROUNDS;
  const maxSearches = limits.maxSearches ?? settings.REASONING_AGENT_MAX_SEARCHES;
  const timeBudgetMs = limits.timeBudgetMs ?? settings.REASONING_AGENT_TIME_BUDGET_MS;
  const maxOutputTokens = limits.maxOutputTokens ?? settings.REASONING_AGENT_MAX_OUTPUT_TOKENS;
  const reasoningEffort = limits.reasoningEffort ?? settings.REASONING_AGENT_EFFORT;

  const startedAt = now();
  const deadline = startedAt + timeBudgetMs;
  const systemPrompt = buildSystemPrompt({ maxSearches, maxRounds });
  const register = new PassageRegister();
  const openingPlaced = register.add(initialPassages);

  // The conversation, as Responses API input items: earlier turns, the opening message, then each
  // model turn's output items (reasoning, function calls) and the function call outputs.
  const input = [];
  // The first exchange (readers go back to it) and the most recent turns.
  const turns = Array.isArray(history) ? history : [];
  const kept = turns.length > 8 ? [...turns.slice(0, 2), ...turns.slice(-6)] : turns;
  for (const turn of kept) {
    const content = String(turn?.content || '').trim();
    if (content) input.push({ role: turn.role === 'assistant' ? 'assistant' : 'user', content: content.slice(0, 1500) });
  }
  input.push({
    role: 'user',
    content: buildOpeningMessage({ question, standaloneQuestion, expansion, openingPlaced, attachmentContext, catalogueListing, followUpType, projectContext }),
  });

  const trace = {
    model: null,
    provider: null,
    rounds: 0,
    searches: [],
    rejectedToolCalls: 0,
    initialPassages: openingPlaced.length,
    usage: {},
    finishReason: null,
    forcedFinalTurn: false,
    timeMs: 0,
    // Per turn: time in the model call and in the searches it asked for (latency monitoring).
    turns: [],
  };

  let answerRequested = false;
  for (let round = 0; ; round += 1) {
    const outOfTime = now() > deadline - FINAL_ANSWER_RESERVE_MS;
    const finalTurn = answerRequested || round >= maxRounds || trace.searches.length >= maxSearches || outOfTime || register.full;
    if (finalTurn && round > 0 && !trace.forcedFinalTurn && input[input.length - 1]?.type === 'function_call_output') {
      trace.forcedFinalTurn = true;
      input.push({
        role: 'user',
        content: 'The research budget for this question is spent. Write the final answer now, from the numbered passages above, in the Part C format.',
      });
    }

    const callBudget = Math.max(deadline - now(), 0) + CALL_GRACE_MS;
    const turnStartedAt = now();
    const response = await withTimeout(generate({
      systemPrompt,
      // A snapshot: the conversation keeps growing after this call returns.
      input: [...input],
      tools: TOOLS,
      // On the final turn the tools stay defined (the conversation contains tool calls) but may not be used.
      toolChoice: finalTurn ? 'none' : 'auto',
      reasoningEffort,
      maxTokens: maxOutputTokens,
      requestContext,
      // The answer is streamed to the reader as it is written. A turn that ends in tool calls
      // instead of an answer is discarded by the caller (onTextDelta(null) resets the stream).
      onTextDelta: onTextDelta || undefined,
      // Every question shares the system prompt and tools: one cache key keeps them in one prompt cache.
      promptCacheKey: 'cla-reasoning-agent',
    }), callBudget, 'Reasoning Agent model call');

    const turn = { modelMs: now() - turnStartedAt, searchMs: 0, searches: 0 };
    trace.turns.push(turn);
    trace.rounds += 1;
    trace.model = response?.model || trace.model;
    trace.provider = response?.provider || trace.provider;
    trace.finishReason = response?.finishReason || null;
    addUsage(trace.usage, response?.usage);

    const toolCalls = Array.isArray(response?.toolCalls) ? response.toolCalls : [];
    const content = String(response?.content || '').trim();

    if (toolCalls.length && !finalTurn) {
      if (onTextDelta && content) onTextDelta(null);
      // The model's own output items go back in unchanged: the encrypted reasoning items carry
      // its reasoning into the next turn, and each function call must precede its output.
      if (Array.isArray(response.outputItems) && response.outputItems.length) {
        input.push(...response.outputItems);
      } else {
        input.push(...toolCalls.map((call) => ({ type: 'function_call', call_id: call.callId, name: call.name, arguments: call.arguments })));
      }

      const remaining = Math.max(maxSearches - trace.searches.length, 0);
      const planned = toolCalls.map((call, index) => {
        const parsed = toSearchRequest(call);
        if (!parsed.error && index >= remaining) {
          return { call, error: 'Search budget reached: this search was not run. Answer from the passages you have.' };
        }
        return { call, ...parsed };
      });
      const runnable = planned.filter((p) => p.request);
      let batches = [];
      if (runnable.length) {
        const searchStartedAt = now();
        try {
          batches = await search(runnable.map((p) => p.request));
        } catch (error) {
          console.warn(`[Reasoning Agent] Search failed: ${error.message}`);
          batches = runnable.map(() => null);
        }
        turn.searchMs = now() - searchStartedAt;
        turn.searches = runnable.length;
      }

      let batchIndex = 0;
      const readNow = [];
      for (const item of planned) {
        let text;
        if (item.error) {
          trace.rejectedToolCalls += 1;
          text = item.error;
        } else {
          const results = batches[batchIndex];
          batchIndex += 1;
          if (results === null || results === undefined) {
            text = 'The search could not be completed. Try again with a different query, or answer from the passages you have.';
          } else {
            const placed = register.add(results);
            readNow.push(...placed.filter((p) => p.isNew).map((p) => p.passage));
            trace.searches.push({ query: item.label, results: results.length, newPassages: placed.filter((p) => p.isNew).length });
            text = toolResultText(placed, { registerFull: register.full });
            if (results.listing) text = `${results.listing}\n\nOPENING PASSAGES OF THE LISTED ENTRIES:\n\n${text}`;
          }
        }
        input.push({ type: 'function_call_output', call_id: item.call.callId, output: text });
      }

      onProgress(`Researching the law · ${trace.searches.length} searches · ${register.list.length} passages read`, { passages: readNow });
      continue;
    }

    if (!content) {
      if (!answerRequested && trace.finishReason !== 'length') {
        // An empty turn: ask once, explicitly, for the answer itself.
        answerRequested = true;
        trace.forcedFinalTurn = true;
        input.push({ role: 'user', content: 'Write the final answer now, from the numbered passages above, in the Part C format.' });
        continue;
      }
      throw new Error(`Reasoning Agent returned no answer (finish reason: ${trace.finishReason || 'unknown'}).`);
    }
    if (trace.finishReason === 'length') {
      throw new Error('Reasoning Agent answer was cut off at the output token limit.');
    }

    trace.timeMs = now() - startedAt;
    trace.passages = register.list.length;
    return { answer: content, passages: register.list, trace };
  }
}

// ---------------------------------------------------------------------------
// Answer sections
// ---------------------------------------------------------------------------

const SOURCES_HEADING_RE = /^\s*(?:#{1,6}\s*)?(?:\*\*|__)?\s*sources(?:\s+(?:used|relied\s+on|cited))?\s*:?\s*(?:\*\*|__)?\s*:?\s*$/i;

/**
 * Splits a Reasoning Agent answer at its Sources heading. The body holds the legal analysis
 * (what the citation verifier checks); the tail holds the Sources list and the closing lines,
 * which state no new law and are kept as written.
 */
function splitAtSources(answer) {
  const text = String(answer || '');
  const lines = text.split('\n');
  const index = lines.findIndex((line) => SOURCES_HEADING_RE.test(line));
  if (index === -1) return { body: text, tail: '' };
  return { body: lines.slice(0, index).join('\n').trimEnd(), tail: lines.slice(index).join('\n') };
}

module.exports = {
  TOOL_DB,
  TOOL_BOOKS,
  TOOL_CATALOGUE,
  TOOLS,
  CONTENT_TYPE_TABLES,
  MAX_PASSAGES,
  NO_AUTHORITY_TEXT,
  loadReasoningPrompt,
  buildSystemPrompt,
  formatToday,
  PassageRegister,
  toSearchRequest,
  buildOpeningMessage,
  runReasoningAgent,
  splitAtSources,
};
