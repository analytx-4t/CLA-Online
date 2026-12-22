/**
 * Client feedback, 22 Dec 2026: commentary taken from the books is brought into the answer, and
 * the name of its author stands beside it.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { finalizeAnswer, nameAuthors, matchCreditedTitles, authorOf, namesAuthor, formatContextPassage } = require('../citations');
const { planVerification, applyVerification } = require('../answerVerifier');
const { rankByAuthority, selectContext } = require('../legalAuthority');
const { sourceLine } = require('../answerExport');

const text = 'An outsider dealing with the company may assume that its internal formalities were observed, unless put on inquiry by the circumstances of the transaction, in which case the protection of the doctrine is lost and the outsider must investigate the authority of the officer.';
const book = (over = {}) => ({ source_table: 'CLA Books', is_book: true, file_name: 'Legal Doctrines & Principles_PRINT.pdf', doc_title: 'Legal Doctrines & Principles', author: 'Dr. K R Chandratre', edition: '2026', page_number: 40, record_id: 'b1', embedding_id: 'b1', authority_tier: 'book', chunk_body: text, ...over });
const act = (over = {}) => ({ source_table: 'Legislation', doc_title: 'Companies Act 2013', record_id: 1, embedding_id: 'a1', provision_ref: 'Section 176', authority_tier: 'legislation', chunk_body: 'Acts done by a person as a director shall be valid notwithstanding a defect in the appointment.', ...over });
const S = (n, extra) => ({ number: n, title: `T${n}`, ...extra });
const B = (n, t = 'Legal Doctrines & Principles') => S(n, { is_book: true, author: 'Dr. K R Chandratre', book_title: t });

test('the model is given the author of books and articles, and none for the Guide', () => {
  assert.match(formatContextPassage(book(), 1), /Author: Dr\. K R Chandratre/);
  assert.match(formatContextPassage({ source_table: 'Articles', author: 'P M BAKSHI', doc_title: 'Lifting the corporate veil', chunk_body: 'x' }, 2), /Author: P M Bakshi/);
  assert.doesNotMatch(formatContextPassage({ source_table: 'CLASE_Commentary', author: 'Someone', doc_title: 'Guide', chunk_body: 'x' }, 3), /Author/);
  assert.equal(authorOf(act({ author: 'X Y' })), null);
});

test('an author the writer left out is named at the first citation of each work', () => {
  const out = nameAuthors('The outsider is protected. [1]\n- Suspicion ends it [1].\nMeetings differ [2].', [B(1), B(2, 'Meetings & Governance')]);
  assert.equal(out, 'The outsider is protected (Dr. K R Chandratre, *Legal Doctrines & Principles*). [1]\n- Suspicion ends it (Dr. K R Chandratre) [1].\nMeetings differ (Dr. K R Chandratre, *Meetings & Governance*) [2].');
});

test('the wording of the Act is not credited to the author', () => {
  assert.equal(nameAuthors('Acts are valid despite a defect [1][2].', [S(1, { type_label: 'Legislation' }), B(2)]),
    'Acts are valid despite a defect (see also Dr. K R Chandratre, *Legal Doctrines & Principles*) [1][2].');
});

test('nothing is added where the sentence names the author, or no author is cited', () => {
  const named = 'Dr. K R Chandratre, in *Legal Doctrines & Principles*, explains that outsiders are protected [1]. The rule is old [1].\nDr. Chandratre adds that suspicion ends it [1].';
  assert.equal(nameAuthors(named, [B(1)]), named);
  assert.equal(nameAuthors('The Board shall meet [1].', [S(1, {})]), 'The Board shall meet [1].');
  assert.equal(nameAuthors('| Rule | Law [1] |', [B(1)]), '| Rule | Law [1] |');
  assert.ok(!namesAuthor('Chandratrerao', book()));
});

test('a title is corrected to the work the sentence cites', () => {
  const article = S(1, { source_table: 'Articles', author: 'Dr. K R Chandratre', title: 'Provisions of Section 188' });
  const law = 'Corporate Compliance & Law';
  assert.equal(matchCreditedTitles(`Dr. K R Chandratre, in *${law}*, asks two questions [1].`, [article, B(2, law)]), 'Dr. K R Chandratre, in *Provisions of Section 188*, asks two questions [1].');
  const right = `Dr. K R Chandratre, in *${law}*, discusses *Seksaria v. CIT* [2].`;
  assert.equal(matchCreditedTitles(right, [article, B(2, law)]), right);
});

test('finalizeAnswer names the author and keeps the numbering', () => {
  const { answer, sources } = finalizeAnswer('## Summary\nAn outsider dealing with the company may assume that its internal formalities were observed [2].\n\n## Analysis\nThe protection of the doctrine is lost when the outsider is put on inquiry [2].', [act(), book()]);
  assert.match(answer, /observed \(Dr\. K R Chandratre, \*Legal Doctrines & Principles\*\) \[1\]/);
  assert.match(answer, /on inquiry \(Dr\. K R Chandratre\) \[1\]/);
  assert.equal(sources[0].author, 'Dr. K R Chandratre');
});

test('the checker sees the author, and a view credited to one is checked and cited', () => {
  const sentence = 'Dr. K R Chandratre explains that an outsider may assume internal formalities were observed.';
  const { claims, userMessage } = planVerification(sentence, [act(), book()]);
  assert.match(userMessage, /Author: Dr\. K R Chandratre/);
  assert.equal(claims.length, 1);
  const { answer } = applyVerification(sentence, [{ claim: claims[0], verdict: 'SUPPORTED', sources: [] }], [act(), book()]);
  assert.match(answer, /\[Source 2\]/);
});

test('on-point book commentary keeps its place beside a crowd of statute; chapter stubs do not', () => {
  const statutes = Array.from({ length: 20 }, (_, i) => ({ ...act({ record_id: i, embedding_id: `a${i}`, doc_title: `Companies (Rules No ${i}) Rules, 2014`, provision_ref: null }), cohere_relevance_score: 0.95 }));
  const list = [...statutes, { ...book(), cohere_relevance_score: 0.34 }, { ...book({ record_id: 'b2', embedding_id: 'b2', page_number: 1, chunk_body: 'Chapter 7 Company Secretary Contents Page No.' }), cohere_relevance_score: 0.9 }, { ...book({ record_id: 'b3', embedding_id: 'b3', page_number: 90 }), cohere_relevance_score: 0.1 }];
  const { context } = selectContext(rankByAuthority(list, {}), { question: 'When can the corporate veil be lifted?' });
  assert.deepEqual(context.filter((c) => c.is_book).map((c) => c.record_id), ['b1']);
});

test('the source list names the author of an article', () => {
  assert.match(sourceLine({ title: 'Lifting the corporate veil', author: 'P M Bakshi', type_label: 'Article' }), /by P M Bakshi/);
});
