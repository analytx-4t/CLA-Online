/**
 * Client feedback, third round (17 Dec 2026, "CLA Feedback 2"): sources highlight only the words
 * an answer relies on and show only the paragraphs holding them; citations numbered from [1] in
 * order of appearance; assumptions only when real; follow-ups in the user's voice; loading lines
 * about the question; the new disclaimer.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { locateSpan, lexicalSpans, extractSupportSpans, claimsFrom } = require('../highlightSpans');
const { pruneAssumptions, renumberByAppearance, withCurrentDisclaimer, DISCLAIMER_TEXT } = require('../citations');
const { toUserVoice, parseAnswerAndSuggestions } = require('../responseParser');
const { notesFromQuestion, notesFromPassages } = require('../progressNotes');
const { chatToPlainText } = require('../answerExport');

const RULE_14 = '1. For the purposes of sub-section (2) and sub-section (3) of section 42, a company shall not make an offer or invitation to subscribe to securities through private placement unless the proposal has been previously approved by the shareholders of the company, by a special resolution for each of the offers or invitations:';

test('a copied span is found in the paragraph despite case, quotes, dashes and line breaks', () => {
  const [range] = locateSpan(RULE_14, 'previously approved by the shareholders of the company, by a  special\nresolution');
  assert.equal(RULE_14.slice(range.start, range.end), 'previously approved by the shareholders of the company, by a special resolution');
  const quoted = 'the expression ‘Preferential Offer’ means an issue of shares';
  assert.equal(locateSpan(quoted, "expression 'Preferential Offer' means").length, 1);
  assert.deepEqual(locateSpan(RULE_14, 'words that are nowhere in it at all'), []);
});

test('a span the model mended slightly is still found, word by word', () => {
  const text = 'the offer shall be made by notice specifying the number of shares offered and limiting a time not being less than fifteen days 23[or such lesser number of days as may be prescribed] and not exceeding thirty days';
  const [range] = locateSpan(text, 'limiting a time not being less than fifteen days and not exceeding');
  assert.ok(range, 'found');
  assert.match(text.slice(range.start, range.end), /^limiting a time not being less than fifteen days/);
});

test('without a model, the closest clauses are marked, not the whole paragraph', () => {
  const ranges = lexicalSpans(RULE_14, ['A private placement needs the prior approval of the shareholders by special resolution.']);
  assert.ok(ranges.length >= 1);
  const marked = ranges.map((r) => RULE_14.slice(r.start, r.end)).join(' | ');
  assert.match(marked, /private placement|special resolution/);
  const share = ranges.reduce((sum, r) => sum + r.end - r.start, 0) / RULE_14.length;
  assert.ok(share < 0.8, `only part of the paragraph is marked (${share.toFixed(2)})`);
});

test('the model picks the words; its spans become ranges of each paragraph; a failing model falls back', async () => {
  const paragraphs = ['Some unrelated paragraph about commission.', RULE_14];
  const model = async () => ({ content: '{"spans":[{"p":2,"text":"through private placement unless the proposal has been previously approved by the shareholders"},{"p":2,"text":"by a special resolution"}]}' });
  const result = await extractSupportSpans({ claims: 'Private placement needs prior shareholder approval by special resolution.', paragraphs, models: [model] });
  assert.equal(result.method, 'model');
  assert.deepEqual(result.ranges[0], []);
  assert.deepEqual(result.ranges[1].map((r) => RULE_14.slice(r.start, r.end)), [
    'through private placement unless the proposal has been previously approved by the shareholders',
    'by a special resolution',
  ]);
  const touching = await extractSupportSpans({ claims: 'Private placement needs prior shareholder approval by special resolution.', paragraphs: [RULE_14],
    models: [async () => ({ content: '{"spans":[{"p":1,"text":"previously approved by the shareholders of the company"},{"p":1,"text":"by a special resolution"}]}' })] });
  assert.equal(touching.ranges[0].length, 1, 'spans only ", " apart read as one mark');

  const broken = async () => { throw new Error('down'); };
  const fallback = await extractSupportSpans({ claims: 'A private placement needs prior approval of shareholders by special resolution.', paragraphs: [RULE_14], models: [broken] });
  assert.equal(fallback.method, 'lexical');
  assert.ok(fallback.ranges[0].length >= 1);
});

test('claims arrive one per line and are cleaned', () => {
  assert.deepEqual(claimsFrom('First claim about section 62 [3]\n\nFirst claim about section 62 [3]\nshort'), ['First claim about section 62']);
});

test('citations are renumbered in the order the text first cites them', () => {
  const { answer, sources } = renumberByAppearance('## Summary\n\nNo [3].\n\n## Analysis\n\nRights route [3]. Rule 13 [1]. Rule 14 [1][2].', [
    { number: 1, title: 'Rule 13' }, { number: 2, title: 'Rule 14' }, { number: 3, title: 'Section 62' },
  ]);
  assert.match(answer, /No \[1\]\./);
  assert.match(answer, /Rule 13 \[2\]\. Rule 14 \[2\]\[3\]\./);
  assert.deepEqual(sources.map((s) => `${s.number}:${s.title}`), ['1:Section 62', '2:Rule 13', '3:Rule 14']);
});

test('the disclaimer has the client wording, once, at the end', () => {
  const answer = withCurrentDisclaimer('## Summary\n\nYes [1].\n\nThis is legal research, not legal advice. Please verify against the primary source.');
  assert.ok(answer.endsWith(DISCLAIMER_TEXT));
  assert.equal(answer.match(/legal advice/g).length, 1);
  assert.match(DISCLAIMER_TEXT, /^The information provided by CLAonline is for legal research purposes only and does not constitute legal advice\. Users should verify all content against the relevant primary sources before relying on it\.$/);
});

test('the client example: "this is a genuine rights offer ... not a preferential allotment" is not an assumption', () => {
  const answer = [
    '## Summary', '', 'No. A private company does not need a shareholders’ resolution merely to make a genuine pro rata rights offer under section 62(1)(a) [1].', '',
    '## Analysis', '', 'Section 62(1)(a) sets out the rights-offer route: the offer is made to existing equity shareholders in proportion to their paid-up share capital [1]. If the company is instead making a selective or preferential allotment, rather than a pro rata rights offer, the special-resolution route applies [2].', '',
    '## Assumptions', '',
    '- This is a genuine rights offer to existing equity shareholders in proportion to their holdings—not a selective or preferential allotment.',
    '- If the articles exclude renunciation, the promoter cannot renounce to the investor.',
  ].join('\n');
  const out = pruneAssumptions(answer);
  assert.doesNotMatch(out, /This is a genuine rights offer/);
  assert.match(out, /^## Assumptions$/m);
  assert.match(out, /If the articles exclude renunciation/, 'a real branch stays');

  const none = pruneAssumptions(answer.replace(/\n- If the articles[^\n]*/, ''));
  assert.doesNotMatch(none, /## Assumptions/, 'an emptied section goes with its heading');
});

test('suggested follow-ups are in the user\'s voice', () => {
  assert.equal(toUserVoice('Would you like the titles and dates of the 8 circulars and 3 notifications?'), 'Can you give me the titles and dates of the 8 circulars and 3 notifications?');
  assert.equal(toUserVoice('Would you like me to explain the penalty for non-compliance?'), 'Can you explain the penalty for non-compliance?');
  assert.equal(toUserVoice('Do you want to know how stamp duty applies to your rights issue?'), 'Can you tell me how stamp duty applies to my rights issue?');
  assert.equal(toUserVoice('Is your company listed?'), null);
  assert.equal(toUserVoice('What are the penalties under section 42?'), 'What are the penalties under section 42?');
  assert.equal(toUserVoice('Can you explain section 62(1)(c)?'), 'Can you explain section 62(1)(c)?');
  const parsed = parseAnswerAndSuggestions('## Summary\n\nYes [1].\n---SUGGESTIONS---\nWould you like the list of forms?\nIs your company listed?\nWhat is the time limit for filing PAS-3?');
  assert.deepEqual(parsed.suggestions, ['Can you give me the list of forms?', 'What is the time limit for filing PAS-3?']);
});

test('loading lines name what is being researched for this question', () => {
  const fromQuestion = notesFromQuestion('Does a private company need a special resolution for a rights issue under section 62?', { primaryAct: 'Companies Act, 2013', keywords: ['rights issue'] });
  assert.equal(fromQuestion[0], 'Looking at Section 62 of the Companies Act, 2013');
  assert.ok(fromQuestion.includes('Searching statutes, notifications, circulars, case law, commentaries, procedures, articles and books on rights issue'));

  const shown = new Set();
  const notes = notesFromPassages([
    { source_table: 'Legislation', doc_title: 'Companies (Share Capital and Debentures) Rules, 2014', provision_ref: 'Rule 13' },
    { source_table: 'CLA Books', is_book: true, doc_title: 'Share Capital & Securities Law' },
    { source_table: 'CaseLaws', doc_title: 'BIR SINGH V. MUKESH KUMAR' },
    { source_table: 'Legislation', doc_title: 'Companies (Share Capital and Debentures) Rules, 2014', provision_ref: 'Rule 13' },
  ], shown, { topProvision: 'Section 62' });
  assert.deepEqual(notes, [
    'Reviewing Rule 13 of the Companies (Share Capital and Debentures) Rules, 2014',
    'Reviewing the commentary on Section 62',
    'Reading the judgment in Bir Singh v. Mukesh Kumar',
  ]);
  assert.deepEqual(notesFromPassages([{ source_table: 'CaseLaws', doc_title: 'BIR SINGH V. MUKESH KUMAR' }], shown), [], 'a line is shown once');
});

test('a whole-chat download numbers an older answer\'s sources in order of appearance, with the new disclaimer', () => {
  const text = chatToPlainText({ title: 'Rights issue', messages: [
    { role: 'user', content: 'Does a rights issue need a special resolution?' },
    { role: 'assistant', content: 'No [2]. See also [1].\n\nThis is legal research, not legal advice.', metadata: { sources: [{ number: 1, title: 'Rule 13', source_table: 'Legislation' }, { number: 2, title: 'Section 62', source_table: 'Legislation' }] } },
  ] });
  assert.match(text, /No \[1\]\. See also \[2\]\./);
  assert.match(text, /\[1\] Section 62/);
  assert.match(text, /does not constitute legal advice/);
});

test('a rule is never said to be "of the Companies Act"; capitals become title case', () => {
  const notes = notesFromQuestion('rights offer under section 62 and rule 13', {
    primaryAct: 'Companies Act, 2013; COMPANIES (SHARE CAPITAL AND DEBENTURES) RULES, 2014',
  });
  assert.deepEqual(notes, [
    'Looking at Section 62 of the Companies Act, 2013',
    'Reviewing Rule 13 of the Companies (Share Capital and Debentures) Rules, 2014',
  ]);
  assert.deepEqual(notesFromQuestion('rule 13', { primaryAct: 'Companies Act, 2013' }), ['Reviewing Rule 13', 'Looking at the Companies Act, 2013']);
});

test('the assumptions review keeps only what the model says are real assumptions; rules apply if it fails', async () => {
  const { reviewAssumptions } = require('../assumptionReview');
  const answer = [
    '## Summary', 'No resolution is needed for a rights offer [1].', '',
    '## Assumptions',
    '- This is a genuine rights offer to existing shareholders in proportion to their holdings, not a preferential allotment.',
    '- The articles do not restrict the board; if they require shareholder approval, a resolution is needed.', '',
    'The information provided by CLAonline is for legal research purposes only and does not constitute legal advice.',
  ].join('\n');
  let seen = '';
  const kept = await reviewAssumptions({ question: 'rights offer?', answer, generate: async (req) => { seen = req.messages[0].content; return { content: '{"keep":[2]}' }; } });
  assert.match(seen, /1\. This is a genuine rights offer/);
  assert.doesNotMatch(kept.answer, /genuine rights offer/);
  assert.match(kept.answer, /## Assumptions\n\n- The articles do not restrict/);
  assert.match(kept.answer, /does not constitute legal advice\.$/);

  const none = await reviewAssumptions({ question: 'q', answer, generate: async () => ({ content: '{"keep":[]}' }) });
  assert.doesNotMatch(none.answer, /Assumptions/);
  assert.match(none.answer, /\[1\]\.\n\nThe information provided/);

  const failed = await reviewAssumptions({ question: 'q', answer, generate: async () => { throw new Error('down'); } });
  assert.equal(failed.stats.method, 'rules');
  assert.doesNotMatch(failed.answer, /genuine rights offer/);
});

test('a sentence about Rule 13 does not also cite the opening rules of the same instrument', () => {
  const { finalizeAnswer } = require('../citations');
  const results = [
    { source_table: 'Legislation', record_id: 1324, embedding_id: 'Legislation|1324|0', doc_title: 'Companies (Share Capital and Debentures) Rules, 2014', provision_start: '1', text: 'In exercise of the powers conferred under section 469 the Central Government makes the following rules. 1. Short title and commencement. (1) These rules may be called the Companies (Share Capital and Debentures) Rules, 2014.' },
    { source_table: 'Legislation', record_id: 1330, embedding_id: 'Legislation|1330|0', doc_title: 'Companies (Share Capital and Debentures) Rules, 2014', provision_ref: 'Rule 13', text: '13. Issue of shares on preferential basis. (1) For the purposes of clause (c) of sub-section (1) of section 62, if authorised by a special resolution, shares may be issued by any company including private companies and unlisted public companies.' },
  ];
  const out = finalizeAnswer('## Summary\nRule 13 applies to private companies and unlisted public companies issuing shares on a preferential basis [1][2].', results);
  assert.equal(out.sources.length, 1);
  assert.match(out.sources[0].title, /Rule 13/);
  assert.match(out.answer, /preferential basis \[1\]\./);
});

test('a section heading run into the end of the paragraph before it ("... notification. 2.Definitions.") is found', () => {
  const { paragraphs } = require('../citationPage');
  const text = '1. Short title, extent, commencement and application.\n(1) This Act may be called the Companies Act, 2013.\n(f) such body corporate as the Central Government may specify in the notification. 2.Definitions.\n1[(1) “abridged prospectus” means a memorandum containing such salient features of a prospectus ;]';
  const paras = paragraphs(text, 'legislation');
  const heads = paras.filter((p) => p.kind === 'section').map((p) => p.heading && p.heading.number);
  assert.deepEqual(heads, ['1', '2']);
});

test('a no-answer reply saved before the change is shown and downloaded without its first two lines', () => {
  const { stripNoAnswerLead, TIP } = require('../noAnswer');
  const old = "I couldn't find authority on this in the CLA database.\n\nI searched statutes, rules and regulations, case law and Dr. K R Chandratre’s books.\n\nYou could try asking: [What articles were published in December?](#ask)\n\n" + TIP;
  assert.equal(stripNoAnswerLead(old), `You could try asking: [What articles were published in December?](#ask)\n\n${TIP}`);
  assert.equal(stripNoAnswerLead('I could not find authority on this in the CLAOnline database. Please try rephrasing or narrowing your question.'), TIP);
  const answer = 'Section 62 requires a special resolution [1].';
  assert.equal(stripNoAnswerLead(answer), answer, 'an ordinary answer is untouched');
  const text = chatToPlainText({ title: 't', messages: [{ role: 'user', content: 'q' }, { role: 'assistant', content: old, metadata: { sources: [] } }] });
  assert.doesNotMatch(text, /couldn't find|I searched|\(#ask\)/);
  assert.match(text, /You could try asking: What articles were published in December\?/);
});
