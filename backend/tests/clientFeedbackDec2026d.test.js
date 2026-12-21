// Client feedback of 21 December 2026.
const test = require('node:test');
const assert = require('node:assert/strict');
const { plainMarkers, cleanReferences, presentAnswer } = require('../answerPresentation');
const { finalizeAnswer } = require('../citations');

test('a bracket naming the provision and the passage becomes the number alone', () => {
  assert.equal(plainMarkers('... where PAN is unavailable. [Regulation 3(5), Source 18]'), '... where PAN is unavailable. [Source 18]');
  assert.equal(plainMarkers('a [Source 3, Source 4] b (see Source 7).'), 'a [Source 3, Source 4] b [Source 7].');
  assert.equal(plainMarkers('In default. [Regulation 3(5), SEBI (PIT) Regulations, 2015 [2]; section 15HB, SEBI Act, 1992 [1][3]] Next.'), 'In default. [2][1][3] Next.');
});

test('bracketed references and weight tags go, the source numbers stay', () => {
  const cases = [
    ['No approval is needed. [Companies Act, 2013, s. 123(1)–(4)] [1]; [SS-3, clauses 2.1–2.4 (recommendatory)] [1]', 'No approval is needed. [1]'],
    ['- Companies Act, 2013, section 141 [Statute] [1]', '- Companies Act, 2013, section 141 [1]'],
    ['- *Rangappa v. Mohan*, 7 May 2010 [Judgment: Supreme Court] [10]', '- *Rangappa v. Mohan*, 7 May 2010 [10]'],
    ['- *Meetings & Governance* [Book: 2026 edition] [4]', '- *Meetings & Governance* [4]'],
  ];
  cases.push(['before a dividend is declared. **Statute** [2]', 'before a dividend is declared. [2]']);
  cases.push(['1. **Statute** The Act applies [2].', '1. **Statute** The Act applies [2].']);
  for (const [given, expected] of cases) assert.equal(cleanReferences(given), expected);
});

test('brackets that belong to the text are kept', () => {
  for (const kept of [
    '*Shah v. Mantri Technology (P.) Ltd. [now known as Buoyant Technology (P.) Ltd.]* [2]',
    '*Dashrath Rupsingh Rathod* [2014] 9 SCC 129 [3]',
    'for the purposes of the Takeover Code [regulation 2(1)(e)(ii)], who are presumed to be acting in concert [4].',
    'the words "86[section 5 of the Act] shall" [1]',
    'Try [what does section 185 require?](#ask)',
  ]) assert.equal(cleanReferences(kept), kept);
});

test('answers saved with positional markers read as numbered answers', () => {
  const sources = [{ source_table: 'Legislation', record_id: 1, title: 'A' }, { source_table: 'Legislation', record_id: 1, title: 'A' }, { source_table: 'CaseLaws', record_id: 9, title: 'B' }, { source_table: 'Query', record_id: 3, title: 'C' }];
  const { answer, sources: list } = presentAnswer('One [Source 1, 2]. Two [Source 3]. Three [Source 12].', sources);
  assert.equal(answer, 'One [1]. Two [2]. Three.');
  assert.deepEqual(list.map((s) => [s.number, s.title]), [[1, 'A'], [2, 'B']]);
});

test('a Sources list written inside a saved answer gives way to the numbered list', () => {
  const text = '## Conclusion\nIt applies [1].\n\n### Sources\n- *K. Bhaskaran v. Balan* [Judgment: Supreme Court] [1]\n\nThe information provided does not constitute legal advice.';
  assert.equal(presentAnswer(text, [{ number: 1, title: 'x' }]).answer, '## Conclusion\nIt applies [1].\n\nThe information provided does not constitute legal advice.');
});

test('a new answer: worded markers still map to the right source', () => {
  const chunks = [
    { source_table: 'CaseLaws', record_id: 5, doc_title: 'X v. Y', chunk_text: 'unrelated text about winding up petitions and creditors.' },
    { source_table: 'Legislation', record_id: 6, doc_title: 'Companies Act 2013', chunk_text: '123. Declaration of dividend. No dividend shall be declared or paid by a company for any financial year except out of the profits of the company after providing for depreciation.' },
  ];
  const { answer, sources } = finalizeAnswer('## Summary\nNo dividend shall be declared or paid except out of profits after providing for depreciation. [Companies Act, 2013, s. 123(1), Source 2]\n\n## Analysis\nDividend is declared or paid out of the profits of the company for the financial year after depreciation [Source 2].', chunks);
  assert.match(answer, /depreciation\. \[1\]/);
  assert.doesNotMatch(answer, /Source|s\. 123/);
  assert.equal(sources.length, 1);
  assert.match(sources[0].title, /Section 123/);
});

// ---- Sources: the right provision -------------------------------------------------------------

test('a chunk that opens in section 140 and is cited for section 142 is listed as section 142', () => {
  const r = { source_table: 'Legislation', record_id: 9, doc_title: 'Negotiable Instruments Act 1881', embedding_id: 'L|9|1', chunk_text: '140. Defence which may not be allowed in any prosecution under section 138. It shall not be a defence. 142. Cognisance of offences. (1) Notwithstanding anything contained in the Code no court shall take cognisance of any offence punishable under section 138 except upon a complaint; territorial jurisdiction, branch of the bank' };
  const { sources } = finalizeAnswer('## Summary\nThe complaint is filed in the court with territorial jurisdiction over the branch of the bank under section 142(2) [Source 1].', [r]);
  assert.equal(sources[0].title, 'Negotiable Instruments Act 1881, Section 142');
});

test('a time limit is sourced to the passage about the sentence, not to any passage with the same number of days', () => {
  const { guardFigures } = require('../answerVerifier');
  const results = [
    { authority_tier: 'legislation', doc_title: 'Companies Act 2013', chunk_text: 'Section 62. Offer of further shares to equity shareholders in proportion; special resolution.' },
    { authority_tier: 'legislation', doc_title: 'Companies Act 2013', chunk_text: 'Section 89. Declaration of beneficial interest shall be made within a period of thirty days from the change.' },
    { authority_tier: 'legislation', doc_title: 'Prospectus and Allotment Rules', chunk_text: 'Rule 12. Return of allotment in Form PAS-3 shall be filed with the Registrar within thirty days of allotment of shares.' },
  ];
  const [v] = guardFigures([{ verdict: 'SUPPORTED', sources: [1], claim: { sentence: 'The Board allots the shares and files Form PAS-3 within 30 days of allotment.', numbers: [1] } }], results);
  assert.equal(v.sources[0], 3);
});

// ---- Which kinds of source are searched and used ----------------------------------------------

test('a question about the procedure or the commentary asks for that kind of source', () => {
  const { kindsAskedFor } = require('../legalAuthority');
  assert.ok(kindsAskedFor('What is the procedure for declaring dividend?').has('procedure'));
  assert.ok(kindsAskedFor('Give me the commentary on section 62').has('commentary'));
  assert.equal(kindsAskedFor('Is a private company allowed to accept deposits?').size, 0);
});

test('a commentary question is answered from the whole section', () => {
  const { withWholeCommentary, commentarySection } = require('../commentaryTexts');
  const id = Object.keys(require('../../embedding/commentary_texts.json').records)[0];
  const slice = { source_table: 'CLASE_Commentary', record_id: id, chunk_text: 'slice' };
  const out = withWholeCommentary([slice, { ...slice }, { source_table: 'Legislation', chunk_text: 'x' }]);
  assert.equal(out.length, 2);
  assert.ok(out[0].chunk_text.length > 200 && !/[\uE000-\uE7FF]/.test(out[0].chunk_text));
  assert.ok(commentarySection(id).chapter.sections.length >= 1);
  assert.equal(commentarySection('constructor'), null);
});

test('every footnote reference of a complete commentary section has its note', () => {
  const { records } = require('../../embedding/commentary_texts.json');
  for (const [id, { text }] of Object.entries(records)) {
    if (records[id].complete === false) continue; // cut off in the export
    const notes = new Set([...text.matchAll(/[\uE400-\uE7FF]/g)].map((m) => m[0].charCodeAt(0) - 0xE400));
    for (const m of text.matchAll(/[\uE000-\uE3FF]/g)) assert.ok(notes.has(m[0].charCodeAt(0) - 0xE000), `record ${id}`);
  }
});

test('a cited book page belongs to a whole section', () => {
  const { sectionAt, chaptersOf } = require('../bookSections');
  const books = Object.keys(require('../../embedding/book_sections.json'));
  assert.ok(books.length);
  const chapter = chaptersOf(books[0]).find((c) => (c.sections || []).length);
  const s = chapter.sections[0];
  const at = sectionAt(books[0], s.start);
  assert.ok(at.section.start <= s.start && at.section.end >= s.start);
  assert.equal(sectionAt('no such book.pdf', 3), null);
});

// ---- Overruled cases --------------------------------------------------------------------------

test('the live prompt tells the agent to check every case for later treatment', () => {
  const prompt = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'CLA_Reasoning_Layer_System_Prompt.txt'), 'utf8');
  assert.match(prompt, /Step 5A: Check every case for later treatment BEFORE you rely on it \(mandatory\)/);
  assert.match(prompt, /check whether that case, or any part of it, has been overruled or no longer applies/);
});

test('an overruled case, and a passage that relies on it, carry the warning; the overruling case does not', () => {
  const { laterTreatmentOf } = require('../laterTreatment');
  assert.match(laterTreatmentOf({ source_table: 'CaseLaws', doc_title: 'K Bhaskaran v. Sankaran Vaidhyan Balan', chunk_text: '' }), /overruled.*Dashrath/);
  assert.match(laterTreatmentOf({ source_table: 'CaseLaws', doc_title: 'X v. Y', chunk_text: 'as held in K Bhaskaran v. Sankaran Vaidhyan Balan' }), /no longer holds/);
  assert.doesNotMatch(laterTreatmentOf({ source_table: 'CaseLaws', doc_title: 'Dashrath Rupsingh Rathod v. State of Maharashtra', chunk_text: 'K Bhaskaran v. Sankaran Vaidhyan Balan is overruled' }), /Bhaskaran.*was overruled/);
  assert.equal(laterTreatmentOf({ source_table: 'CaseLaws', doc_title: 'A v. B', chunk_text: 'nothing' }), '');
});

// ---- Projects ---------------------------------------------------------------------------------

test('a first question in a project chat is read with the other chats of the project', async () => {
  const { contextualizeUserQuery, projectBlock } = require('../contextualizer');
  const project = { name: 'Alpha', questions: [{ chat: 'Dividend', question: 'Can Zenith Tools Private Limited pay a dividend?' }], exchanges: [{ chat: 'Dividend', question: 'Can Zenith Tools Private Limited pay a dividend?', answer: 'Yes [1].' }] };
  assert.match(projectBlock(project), /Zenith Tools/);
  assert.equal(projectBlock(null), '');
  let seen = '';
  const generate = async ({ systemPrompt }) => { seen = systemPrompt; return { content: JSON.stringify({ type: 'follow_up', standaloneQuery: 'Can Zenith Tools Private Limited pay an interim dividend?' }) }; };
  const r = await contextualizeUserQuery({ question: 'Can the same company also pay an interim dividend?', project, generate });
  assert.match(seen, /Zenith Tools/);
  assert.match(r.standaloneQuery, /Zenith Tools/);
  seen = '';
  const alone = await contextualizeUserQuery({ question: 'What is a small company?', generate });
  assert.equal(seen, '');
  assert.equal(alone.standaloneQuery, 'What is a small company?');
});

test('a sentence that relies on the CLA procedure note keeps its number beside the statute', () => {
  const { planVerification, parseVerdicts, applyVerification } = require('../answerVerifier');
  const results = [
    { authority_tier: 'legislation', source_table: 'Legislation', doc_title: 'Companies Act 2013', chunk_text: 'Section 123. The Board recommends the dividend and the members declare it.' },
    { authority_tier: 'procedure', source_table: 'CLASE_Procedure_Details', doc_title: 'Board Resolution for recommendation of dividend', chunk_text: 'RESOLVED THAT the Board recommends a dividend per equity share for the financial year, draft Board resolution' },
  ];
  for (const markers of ['[Source 1][Source 2]', '[Source 1]', '']) {
    const answer = `## Summary\nThe Board recommends the dividend; the CLA procedure note provides a draft Board resolution for the financial year ${markers}.`;
    const claims = planVerification(answer, results);
    const verdicts = parseVerdicts(JSON.stringify({ claims: [{ id: 1, verdict: 'SUPPORTED', sources: [1] }] }), claims.claims || claims, results.length);
    const out = applyVerification(answer, verdicts, results).answer;
    assert.match(out, /\[Source 1\]\[Source 2\]/);
  }
});

test('the other chats of a project come with a short summary of each answer', () => {
  const { projectBlock } = require('../contextualizer');
  const project = { name: 'A', questions: [{ chat: 'Loan', question: 'May it lend?', gist: 'No, section 185 bars it.' }], exchanges: [] };
  assert.match(projectBlock(project, { gistChars: 320 }), /Answered in short: No, section 185 bars it\./);
  assert.doesNotMatch(projectBlock(project), /Answered in short/);
});

test('a list item inside a rule is not taken for a rule of that number', () => {
  const r = { source_table: 'Legislation', record_id: 5, doc_title: 'CSR Policy Rules, 2014', chunk_text: '2.Any surplus arising out of the CSR activities shall not form part of the business profit of the company', provision_start: '7', provision_inside: [] };
  const { sources } = finalizeAnswer('## Summary\nSurplus arising out of CSR activities does not form part of the business profit of the company [Source 1].', [r]);
  assert.match(sources[0].title, /Rule 7$/);
});
