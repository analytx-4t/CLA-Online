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

test('the cited-only view of a judgment shows only the paragraphs holding the words relied on, as numbered paragraphs, with court and bench', () => {
  const html = renderCitationPage(caseDetails, { citedIds: ['CaseLaws|1|0'], claim: 'The onus is on the accused to rebut the presumption.', full: false });
  assert.match(html, /Supreme Court of India/);
  assert.match(html, /R Banumathi, Indira Banerjee/);
  assert.match(html, /class="pnum"[^>]*>3</);
  assert.match(html, /<mark class="claim-match">The onus would still be on the accused\.?<\/mark>/);
  assert.doesNotMatch(html, /blank cheque is voluntarily presented/, 'a paragraph with nothing highlighted is not shown');
  assert.doesNotMatch(html, /Unrelated editorial comment/, 'text that was not cited is not shown');
  assert.doesNotMatch(html, /conviction of the respondent/);
  assert.doesNotMatch(html, /Read the full/, 'there is no full-text view');
});

test('by default a non-book source shows its whole text, top to bottom, opened at the cited passage', () => {
  const html = renderCitationPage(caseDetails, { citedIds: ['CaseLaws|1|0'], claim: 'The onus is on the accused to rebut the presumption.' });
  assert.match(html, /Unrelated editorial comment/, 'the rest of the record is shown');
  assert.match(html, /conviction of the respondent/);
  assert.match(html, /<section class="passage cited" id="cited-focus">/);
  assert.match(html, /<mark class="claim-match">The onus would still be on the accused\.?<\/mark>/);
  assert.ok(html.indexOf('cited-focus') < html.indexOf('Unrelated editorial comment'));
});

test('a cited part of an Act is shown under its section heading, with only the words relied on marked', () => {
  const details = {
    document: { title: 'Negotiable Instruments Act 1881', source_table: 'Legislation', instrument_type: 'Act' },
    chunks: [
      { id: 'L|1|0', text: '138. Dishonour of cheque for insufficiency of funds\nWhere any cheque drawn by a person is returned by the bank unpaid, such person shall be deemed to have committed an offence:\nProvided that nothing contained in this section shall apply unless—' },
      { id: 'L|1|1', text: '(b) the payee makes a demand for the payment by giving a notice in writing within thirty days. 139. Presumption in favour of holder\nIt shall be presumed that the holder of a cheque received it for the discharge of a debt.' },
    ],
  };
  const html = renderCitationPage(details, { citedIds: ['L|1|1'], claim: 'The payee must give a written notice of demand within thirty days.', full: false });
  assert.match(html, /<span class="sec-no">Section 138<\/span>Dishonour of cheque for insufficiency of funds/);
  assert.match(html, /<mark class="claim-match">[^<]*notice in writing within thirty days/);
  assert.doesNotMatch(html, /Where any cheque drawn/, 'a paragraph with nothing highlighted is not shown');
  assert.doesNotMatch(html, /It shall be presumed/);

  const presumption = renderCitationPage(details, { citedIds: ['L|1|1'], claim: 'It is presumed that the holder received the cheque for the discharge of a debt.', full: false });
  assert.match(presumption, /<span class="sec-no">Section 139<\/span>Presumption in favour of holder/);
  assert.doesNotMatch(presumption, /the payee makes a demand/);
});

test('a rule heading run into the text is found, with its amendment footnote ("3[14. Private placement.")', () => {
  const details = {
    document: { title: 'Companies (Prospectus and Allotment of Securities) Rules, 2014', source_table: 'Legislation', instrument_type: 'Rules' },
    chunks: [
      { id: 'L|2|0', text: '9B. 13[Issue of securities in dematerialised form by private companies:-\n(1) Every private company, other than a small company, shall issue the securities only in dematerialised form.' },
      { id: 'L|2|1', text: '(f) a copy of the contract for the payment of commission is delivered to the Registrar at the time of delivery of the prospectus for registration. 3[14. Private placement. 1. For the purposes of sub-section (2) and sub-section (3) of section 42, a company shall not make an offer or invitation to subscribe to securities through private placement unless the proposal has been previously approved by the shareholders of the company, by a special resolution for each of the offers or invitations:\nProvided that in the explanatory statement annexed to the notice, the following disclosure shall be made.' },
    ],
  };
  const html = renderCitationPage(details, { citedIds: ['L|2|1'], title: 'Companies (Prospectus and Allotment of Securities) Rules, 2014, Rule 14', claim: 'A private placement needs prior approval of the shareholders by special resolution.', full: false });
  assert.match(html, /<span class="sec-no">Rule 14<\/span>Private placement/);
  assert.doesNotMatch(html, /dematerialised/, 'the demat rule above it is not shown or named');
  assert.doesNotMatch(html, /payment of commission/, 'the end of rule 13 is not shown');
  assert.match(html, /<mark class="claim-match">/);
});

test('overlapping chunks are joined back into the original text', () => {
  const { text, ranges } = joinChunks([
    { text: 'would attract presumption in the ab', full_text: 'would attract presumption in the ab' },
    { text: 'sence of any cogent evidence.', full_text: 'presumption in the absence of any cogent evidence.' },
  ]);
  assert.equal(text, 'would attract presumption in the absence of any cogent evidence.');
  assert.equal(ranges[1].start, 35);
});

test('a book source shows the whole section it comes from, opened at the highlight on the cited page', () => {
  const html = bookViewHtml({
    book: { title: 'Legal Doctrines & Principles', author: 'Dr. K R Chandratre', edition: '2026', publisher: 'Corporate Law Adviser' },
    fileName: 'Legal Doctrines & Principles_PRINT.pdf',
    view: { label: '45', chapter: 'Doctrine of indoor management', heading: 'EXCEPTIONS', window: [
      { page: 44, label: '44', cited: false, width: 900, height: 1200, png: 'PPPP' },
      { page: 45, label: '45', cited: true, width: 900, height: 1200, first_hit: 0.4, png: 'AAAA' },
      { page: 46, label: '46', cited: false, width: 900, height: 1200, png: 'NNNN' },
    ] },
    query: 'the cited text', embed: true,
  });
  assert.match(html, /<h1>Legal Doctrines &amp; Principles<\/h1>/);
  assert.match(html, /Dr\. K R Chandratre/);
  assert.match(html, /1\. Lifting of Corporate veil/);
  // The rest of the section loads as the reader scrolls; the chapter's other sections are listed.
  assert.match(html, /loading="lazy"[^>]*src="\/api\/book-page\.png\?[^"]*page=60&amp;cited=45"/);
  assert.match(html, /Other sections of this chapter \(5\)/);
  assert.match(html, /data:image\/png;base64,PPPP[\s\S]*data:image\/png;base64,AAAA[\s\S]*data:image\/png;base64,NNNN/);
  assert.match(html, /Cited page/);
  assert.match(html, /data-hit="0\.4"/);
  // When the page cannot be rendered, the cited text is shown.
  const fallback = bookViewHtml({ book: null, fileName: 'X_PRINT.pdf', view: { window: [] }, query: 'A company is a legal person.', embed: true });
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
  assert.match(html, /meta-label">Provision<\/span><span class="meta-value">Section 62/);
  assert.doesNotMatch(html, /IVSHARE/);
  assert.match(html, /sec-no">Section 62/);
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

test('numbered points separated by blank lines keep their numbers in the chat and the PDF export', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '../../frontend/javascript/chatbot_interface.js'), 'utf8');
  const fn = src.slice(src.indexOf('function renderMarkdown('), src.indexOf('// While an answer is being written'));
  const render = new Function('inline', 'DISCLAIMER_RE', `${fn}; return renderMarkdown;`)((t) => t, /^$/);
  assert.equal(render('1. One\n\n2. Two\n\n3. Three\n\nEnd'), '<ol><li>One</li><li>Two</li><li>Three</li></ol>\n<p>End</p>');
  assert.match(render('1. One\n  - a\n\n2. Two'), /<ol><li>One<\/li><\/ol>\n<ul><li>a<\/li><\/ul>\n<ol start="2"><li>Two/);
  assert.equal(render('Para one\n\nPara two'), '<p>Para one</p>\n<p>Para two</p>');
});

test('citation numbers in the Word and PDF exports link to their entry in the Sources list', async () => {
  const { answerToPrintHtml, answerToDocx } = require('../answerExport');
  const input = { question: 'Q', answer: 'A director needs a DIN [1].', sources: [{ number: 1, title: 'Companies Act 2013, Section 152' }] };
  const html = answerToPrintHtml({ ...input, autoPrint: false });
  assert.match(html, /<a href="#src-1">\[1\]<\/a>/);
  assert.match(html, /<li id="src-1">/);
  const xml = await (await require('jszip').loadAsync(await answerToDocx(input))).file('word/document.xml').async('string');
  assert.match(xml, /<w:hyperlink w:anchor="src_1"/);
  assert.match(xml, /<w:bookmarkStart w:id="1" w:name="src_1"\/>/);
});

test('a "Numbered as sub-section" note is a footnote, and its number in the text links to it', () => {
  const details = { document: { title: 'Negotiable Instruments Act 1881', source_table: 'Legislation', instrument_type: 'Act' }, chunks: [
    same({ id: 'L|9|0', text: '142. Cognizance of offences\n5[(1)] Notwithstanding anything contained in the Code, no court shall take cognizance of any offence except upon a complaint in writing.\n5. Numbered as sub-section (1) by the Negotiable Instruments (Amendment) Act, 2015 vide Act 26 of 2015 w.e.f 15-06-2015.' }),
  ] };
  const html = renderCitationPage(details, { citedIds: ['L|9|0'], claim: 'A court takes cognizance only upon a complaint in writing.' });
  assert.match(html, /href="#fn-5"/);
  assert.match(html, /id="fn-5"/);
});
