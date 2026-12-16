/**
 * Client feedback, second round (Dec 2026): source panel shows only the cited passages, with
 * numbered judgment paragraphs and the heading each passage sits under; books show the cited
 * lines only with title and author; follow-up questions are read against the whole chat.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { renderCitationPage, joinChunks } = require('../citationPage');
const { bookViewHtml } = require('../workspaceRoutes');
const { contextualizeUserQuery, heuristicFollowUp, conversationBlock } = require('../contextualizer');

const same = (chunk) => ({ ...chunk, full_text: chunk.text });
const caseDetails = {
  document: { title: 'BIR SINGH V. MUKESH KUMAR', source_table: 'CaseLaws', citation: '[2019] 149 CLA 141 (SC)', court: '(SC)', judge: 'R Banumathi#Indira Banerjee', doc_date: '2019-02-06T00:00:00' },
  chunks: [
    { id: 'CaseLaws|1|0', text: 'A person who signs a cheque remains liable unless he rebuts the presumption \n Where a signed blank cheque is voluntarily presented to a payee, the payee may fill up the amount. The onus would still be on the accused. Negotiable Instruments Act, 1881 � Sections 138 and 139 � Dishonour of cheque � Whether onus lies on accused � Held, yes [Paras 37 & 38].' },
    { id: 'CaseLaws|1|1', text: 'Synopsis \n The Supreme Court has allowed the appeals and the conviction of the respondent is confirmed.' },
    { id: 'CaseLaws|1|2', text: 'Comments \n Unrelated editorial comment that the answer did not cite at all.' },
  ].map(same),
};

test('a judgment shows only the cited passages, as numbered paragraphs, with court and bench', () => {
  const html = renderCitationPage(caseDetails, { citedIds: ['CaseLaws|1|0'], claim: 'The onus is on the accused to rebut the presumption.', fullUrl: '/api/citation?full=1' });
  assert.match(html, /Supreme Court of India/);
  assert.match(html, /R Banumathi, Indira Banerjee/);
  assert.match(html, /class="pnum"[^>]*>1</);
  assert.match(html, /class="pnum"[^>]*>2</);
  assert.match(html, /class="para-ref"[^>]*>Paras 37 &amp; 38</);
  assert.doesNotMatch(html, /Unrelated editorial comment/, 'text that was not cited is not shown');
  assert.doesNotMatch(html, /conviction of the respondent/);
  assert.match(html, /Read the full case report/);
  // The whole text on request, with the same numbering.
  const full = renderCitationPage(caseDetails, { citedIds: ['CaseLaws|1|0'], full: true });
  assert.match(full, /Unrelated editorial comment/);
  assert.match(full, /<h3 class="doc-heading">Synopsis<\/h3>/);
});

test('a cited part of an Act is shown under its section heading', () => {
  const details = {
    document: { title: 'Negotiable Instruments Act 1881', source_table: 'Legislation', instrument_type: 'Act' },
    chunks: [
      { id: 'L|1|0', text: '138. Dishonour of cheque for insufficiency of funds\nWhere any cheque drawn by a person is returned by the bank unpaid, such person shall be deemed to have committed an offence:\nProvided that nothing contained in this section shall apply unless—' },
      { id: 'L|1|1', text: '(b) the payee makes a demand for the payment by giving a notice in writing within thirty days. 139. Presumption in favour of holder\nIt shall be presumed that the holder of a cheque received it for the discharge of a debt.' },
    ],
  };
  const html = renderCitationPage(details, { citedIds: ['L|1|1'] });
  assert.match(html, /<span class="ctx-label">Section 138<\/span><span class="ctx-text">Dishonour of cheque for insufficiency of funds<\/span><span class="ctx-more">\(continued\)/);
  assert.match(html, /<span class="sec-no">Section 139<\/span>Presumption in favour of holder/);
  assert.doesNotMatch(html, /Where any cheque drawn/, 'the uncited part of section 138 is not shown');
});

test('overlapping chunks are joined back into the original text', () => {
  const { text, ranges } = joinChunks([
    { text: 'would attract presumption in the ab', full_text: 'would attract presumption in the ab' },
    { text: 'sence of any cogent evidence.', full_text: 'presumption in the absence of any cogent evidence.' },
  ]);
  assert.equal(text, 'would attract presumption in the absence of any cogent evidence.');
  assert.equal(ranges[1].start, 35);
});

test('a book source shows title, author, chapter, heading and only the cited lines', () => {
  const html = bookViewHtml({
    book: { title: 'Legal Doctrines & Principles', author: 'Dr. K R Chandratre', edition: '2026', publisher: 'Corporate Law Adviser' },
    fileName: 'Legal Doctrines & Principles_PRINT.pdf',
    excerpt: { label: '45', chapter: 'Doctrine of indoor management', heading: 'EXCEPTIONS', crops: [{ label: '45', width: 700, height: 120, png: 'AAAA' }] },
    query: 'the cited text', embed: true,
  });
  assert.match(html, /<h1>Legal Doctrines &amp; Principles<\/h1>/);
  assert.match(html, /Dr\. K R Chandratre/);
  assert.match(html, /Doctrine of indoor management/);
  assert.match(html, /EXCEPTIONS/);
  assert.match(html, /data:image\/png;base64,AAAA/);
  assert.doesNotMatch(html, /Previous page|Next page/, 'no paging through the book');
  // When the printed lines cannot be matched, the cited text is shown.
  const fallback = bookViewHtml({ book: null, fileName: 'X_PRINT.pdf', excerpt: { crops: [] }, query: 'A company is a legal person.', embed: true });
  assert.match(fallback, /<blockquote class="text">A company is a legal person\.<\/blockquote>/);
});

const chat = [
  { role: 'user', content: 'Can a foreign national be a director of an Indian company?' },
  { role: 'assistant', content: '## Overview\nYes, a foreign national can be a director [1].' },
  { role: 'user', content: 'Is there any residency requirement under indian law' },
  { role: 'assistant', content: '## Overview\nFEMA defines person resident in India [2].' },
];

test('the follow-up reader sees every question of the chat and the first exchange', () => {
  const long = [...chat, ...Array.from({ length: 10 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `turn ${i}` }))];
  const block = conversationBlock(long, null);
  assert.match(block, /Q1\. Can a foreign national be a director/);
  assert.match(block, /THE FIRST EXCHANGE:/);
  assert.doesNotMatch(block, /\[1\]/, 'citation markers are left out');
});

test('a correction is answered as the earlier question, in the sense the user now gives it', async () => {
  let seenPrompt = '';
  const result = await contextualizeUserQuery({
    question: 'no it was a follow up question to my earlier question',
    chatHistory: chat,
    generate: async ({ systemPrompt }) => {
      seenPrompt = systemPrompt;
      return { content: '{"type":"correction","refersTo":1,"standaloneQuery":"Is there a residency requirement for a director of an Indian company under section 149(3) of the Companies Act, 2013?"}' };
    },
  });
  assert.match(seenPrompt, /CORRECTION/);
  assert.equal(result.isFollowUp, true);
  assert.equal(result.followUpType, 'correction');
  assert.match(result.standaloneQuery, /section 149\(3\)/);
});

test('without the model, a short dependent question is still linked to the last one', async () => {
  const result = await contextualizeUserQuery({
    question: 'also tell case laws for it',
    chatHistory: [{ role: 'user', content: 'is section 138 a civil issue or a criminal' }, { role: 'assistant', content: 'Criminal.' }],
    generate: async () => { throw new Error('offline'); },
  });
  assert.equal(result.isFollowUp, true);
  assert.match(result.standaloneQuery, /section 138 a civil issue or a criminal/);
  assert.equal(heuristicFollowUp('What is the procedure for buy-back of shares under section 68 of the Companies Act?', chat), null);
});

test('Act text indexed without section numbers still names the section and spaces the chapter', () => {
  const chunks = [
    same({ id: 'L|1|0', text: 'CHAPTER IVSHARE CAPITAL AND DEBENTURES' }),
    same({ id: 'L|1|1', text: 'Definitions apply to this Chapter.' }),
    same({ id: 'L|1|2', text: 'Some other provision about kinds of share capital of a company limited by shares.' }),
    same({ id: 'L|1|3', text: 'Where at any time, a company having a share capital proposes to increase its subscribed capital by the issue of further shares, such shares shall be offered.' }),
  ];
  const html = renderCitationPage(
    { document: { source_table: 'Legislations', title: 'Companies Act 2013', instrument_type: 'Act' }, chunks },
    { citedIds: ['L|1|3'], title: 'Companies Act 2013, Section 62' },
  );
  assert.match(html, /meta-label">Section<\/span><span class="meta-value">Section 62/);
  assert.doesNotMatch(html, /IVSHARE/);
  assert.match(html, /ctx-label">Section 62/);
});

test('whole-chat download is plain readable text with numbered questions and sources', () => {
  const { chatToPlainText } = require('../answerExport');
  const text = chatToPlainText({ title: 'Directors', messages: [
    { role: 'user', content: 'Can a foreigner be a director?' },
    { role: 'assistant', content: '## Overview\nYes, **a foreign national** can be a director [1].\n\n- Needs a DIN', metadata: { sources: [{ number: 1, title: 'Companies Act 2013, Section 149' }] } },
    { role: 'user', content: 'Are you sure?' },
  ] });
  assert.match(text, /QUESTION 1\nCan a foreigner be a director\?/);
  assert.match(text, /QUESTION 2\nAre you sure\?/);
  assert.match(text, /OVERVIEW/);
  assert.match(text, /  • Needs a DIN/);
  assert.match(text, /\[1\] Companies Act 2013, Section 149/);
  assert.doesNotMatch(text, /\*\*|^#/m);
});
