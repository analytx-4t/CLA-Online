// December 2026 client feedback: answer format, pinpoint sources, no-answer reply, case-name
// lookup, list questions, exports.
const test = require('node:test');
const assert = require('node:assert/strict');
const { enforceAnswerFormat } = require('../answerFormat');
const { finalizeAnswer, isNoAnswer, bookSourceTitle } = require('../citations');
const { buildNoAnswerReply, cleanSuggestion } = require('../noAnswer');
const { detectCaseNames, detectCatalogueIntent } = require('../catalogue');
const { answerToDocx, answerToPrintHtml, answerBlocks } = require('../answerExport');
const { cacheKey } = require('../askDelivery');
const { provisionalTitle } = require('../chatStore');

test('answers open with the Summary, drop Position and Route map, and keep Assumptions after the analysis', () => {
  const draft = [
    '**Position:** Settled subject to facts',
    '**Short answer:** Yes, a special resolution is needed [1].',
    '### Route map',
    '- Route 1: section 62(1)(c)',
    '### Assumptions and pivot facts',
    '- The company is a private company.',
    '### Analysis of section 62',
    'The offer must go to existing shareholders in proportion to their holdings [1].',
    '### Sources',
    '- Companies Act, 2013, section 62 [Statute] [1]',
    'This is legal research, not legal advice.',
  ].join('\n');
  const { answer } = enforceAnswerFormat(draft);
  assert.ok(answer.startsWith('## Summary'));
  assert.ok(!/Position|Route map|### Sources/.test(answer));
  assert.ok(answer.indexOf('## Analysis') < answer.indexOf('## Assumptions'));
});

test('a legislation chunk is cited by its provision, not by the whole Act', () => {
  const chunks = [
    { embedding_id: 'L|1|5', source_table: 'Legislation', record_id: 1, doc_title: 'Competition Act, 2002', chunk_body: '6. Regulation of combinations. (1) No person or enterprise shall enter into a combination which causes an appreciable adverse effect on competition.', backend_relevance_score: 0.7 },
    { embedding_id: 'L|1|9', source_table: 'Legislation', record_id: 1, doc_title: 'Competition Act, 2002', chunk_body: '(2) Any person proposing to enter into a combination shall give notice to the Commission disclosing the details of the proposed combination.', backend_relevance_score: 0.6 },
  ];
  const draft = 'A combination with an appreciable adverse effect on competition is void [Source 1]. Notice of a proposed combination is given to the Commission under section 6 [Source 2].';
  const { sources } = finalizeAnswer(draft, chunks);
  assert.deepEqual(sources.map((s) => s.title).sort(), ['Competition Act, 2002, Section 6']);
});

test('books are cited with their author', () => {
  assert.equal(bookSourceTitle({ doc_title: 'Legal Doctrines & Principles', author: 'Dr. K R Chandratre' }), 'Publication by Dr. K R Chandratre titled “Legal Doctrines & Principles”');
});

test('the no-answer reply offers a clickable rephrasing and a tip, without "couldn\'t find" or what was searched', async () => {
  const reply = await buildNoAnswerReply({
    question: 'what about the thing with the shares',
    generate: async () => ({ content: '"What approvals does the Companies Act, 2013 require for a transfer of shares in a private company?"' }),
    instruments: ['Companies Act, 2013'],
  });
  // Client, 2026-12-17: no "I couldn't find authority ..." line and no list of what was searched.
  assert.ok(reply.answer.startsWith('You could try asking: [What approvals'));
  assert.doesNotMatch(reply.answer, /could(?:n't| not) find|I searched/i);
  assert.match(reply.answer, /You could try asking: \[What approvals .*\?\]\(#ask\)/);
  assert.match(reply.answer, /Tip: naming the statute/);
  assert.match(reply.no_answer.searched, /Companies Act, 2013/);
  assert.equal(cleanSuggestion('same question?', 'same question?'), null);
});

test('case names in a question are found for word-for-word lookup', () => {
  assert.deepEqual(detectCaseNames('give me this case - Bentley Stevens v Jones'), ['Bentley Stevens v Jones', 'Stevens v Jones']);
  assert.deepEqual(detectCaseNames('Is Foss v Harbottle still good law in India?'), ['Foss v Harbottle']);
  assert.deepEqual(detectCaseNames('What is a rights issue?'), []);
});

test('list questions go to the catalogue', () => {
  const now = new Date('2026-12-16T10:00:00+05:30');
  assert.equal(detectCatalogueIntent('What are the amendments in December 2026?', now).kind, 'period');
  assert.equal(detectCatalogueIntent('what resources of Dr Chandratre is in your database', now).kind, 'author');
  assert.equal(detectCatalogueIntent('Which books are available in your database?', now).kind, 'books');
  assert.equal(detectCatalogueIntent('Who is an insider under the PIT Regulations?', now), null);
});

test('answers export to Word and to a print view with their sources', async () => {
  const answer = '## Summary\n\nYes, by **special resolution** [1].\n\n- First point [1]\n\nThis is legal research, not legal advice.';
  const sources = [{ number: 1, title: 'Companies Act 2013, Section 62', type_label: 'Legislation' }];
  const buffer = await answerToDocx({ question: 'Q?', answer, sources });
  assert.equal(buffer.slice(0, 2).toString(), 'PK');
  const html = answerToPrintHtml({ question: 'Q?', answer, sources, autoPrint: false });
  assert.match(html, /Times New Roman/);
  assert.match(html, /\[1\]<\/span> Companies Act 2013, Section 62/);
  assert.deepEqual(answerBlocks(answer).map((b) => b.kind), ['h2', 'p', 'li', 'p']);
});

test('repeat questions share a cache key; chats get a readable provisional title', () => {
  assert.equal(cacheKey('What is a Rights Issue?'), cacheKey('what is a rights issue'));
  assert.equal(provisionalTitle('What is a rights issue?'), 'What is a rights issue');
});

test('an unnumbered chunk cited only beside one section of the same Act joins that section; marker runs are tidied', () => {
  const chunks = [
    { embedding_id: 'L|7|1', source_table: 'Legislation', record_id: 7, doc_title: 'Companies Act 2013', chunk_body: '(2) Special notice under section 115 shall be required of any resolution to remove a director and the director concerned shall be entitled to be heard on the resolution at the meeting.', backend_relevance_score: 0.6 },
    { embedding_id: 'L|7|2', source_table: 'Legislation', record_id: 7, doc_title: 'Companies Act 2013', chunk_body: '169. Removal of directors. (1) A company may, by ordinary resolution, remove a director before the expiry of the period of his office after giving him a reasonable opportunity of being heard.', backend_relevance_score: 0.7 },
    { embedding_id: 'N|3|1', source_table: 'Notifications', record_id: 3, doc_title: 'Notification on director removal', chunk_body: 'A notification about director removal and the special notice requirement.', backend_relevance_score: 0.5 },
  ];
  const draft = 'Section 169 permits removal of a director by ordinary resolution after special notice and a reasonable opportunity of being heard [Source 1][Source 2]. A notification on director removal sets out the special notice requirement [3] [3].';
  const { answer, sources } = finalizeAnswer(draft, chunks);
  assert.deepEqual(sources.map((s) => s.title).filter((t) => /Companies Act/.test(t)), ['Companies Act 2013, Section 169']);
  assert.ok(!/\]\s+\[/.test(answer), answer);
});

test('legislation chunks without numbers are cited by the section their heading lookup found', () => {
  const { applyProvisionHints, chunksNeedingProvision } = require('../citations');
  const act = { source_table: 'Legislation', record_id: 187, doc_title: 'Companies Act 2013', file_name: 'Companies_Act_CHAPTER_4.htm' };
  const chunks = [
    { ...act, embedding_id: 'Legislation|187|39', chunk_index: 39, chunk_body: '(2) No company shall purchase its own shares unless the buy-back is authorised by its articles and a special resolution has been passed.', backend_relevance_score: 0.7 },
    { ...act, embedding_id: 'Legislation|187|42', chunk_index: 42, chunk_body: '(6) Where a company proposes to buy-back its own shares it shall file a declaration of solvency with the Registrar.', backend_relevance_score: 0.6 },
    { ...act, embedding_id: 'Legislation|187|44', chunk_index: 44, chunk_body: '(11) If a company makes any default it shall be punishable. Transfer of certain sums to capital redemption reserve account. (1) Where a company purchases its own shares out of free reserves a sum equal to the nominal value shall be transferred to the capital redemption reserve account.', backend_relevance_score: 0.5 },
  ];
  const draft = 'A buy-back needs authority in the articles and a special resolution [1]. A declaration of solvency is filed with the Registrar [2]. Under section 69 the nominal value goes to the capital redemption reserve account [3].';
  const needed = chunksNeedingProvision(draft, chunks);
  assert.deepEqual(needed.map((n) => n.chunk_index), [39, 42, 44]);
  applyProvisionHints(chunks, { 'Legislation|187|39': { start: '68', inside: [] }, 'Legislation|187|42': { start: '68', inside: [] }, 'Legislation|187|44': { start: '68', inside: ['69'] } });
  const { sources } = finalizeAnswer(draft, chunks);
  assert.deepEqual(sources.map((s) => s.title).sort(), ['Companies Act 2013, Section 68', 'Companies Act 2013, Section 69']);
});
