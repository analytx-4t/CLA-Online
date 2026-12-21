// The client asked (21 Dec 2026) that nothing about up to when a text is amended be shown: neither
// the note beside a source nor the wording in an answer.
const test = require('node:test');
const assert = require('node:assert/strict');
const { stripAmendedTill, finalizeAnswer } = require('../citations');
const { presentAnswer } = require('../answerPresentation');

test('"amended till" wording from real answers is removed, with nothing else', () => {
  const cases = [
    ['Please note: the cited SEBI Regulations text is recorded as amended through 28 November 2024; amendments after that date have not been verified here, which may affect the listed-company method requirements.', ''],
    ['- Negotiable Instruments Act, 1881, sections 138, 139 and 142(2), dated 9 December 1881; text amended through 1 September 2018 [1]', '- Negotiable Instruments Act, 1881, sections 138, 139 and 142(2), dated 9 December 1881 [1]'],
    ['- SEBI (Substantial Acquisition of Shares and Takeovers) Regulations, 2011, regulation 4; current text amended up to 2025-12-03 [6]', '- SEBI (Substantial Acquisition of Shares and Takeovers) Regulations, 2011, regulation 4 [6]'],
    ['- Foreign Exchange Management (Non-Debt Instruments) Rules, 2019, Rule 21, as amended up to 2026-06-12 [3]', '- Foreign Exchange Management (Non-Debt Instruments) Rules, 2019, Rule 21 [3]'],
    ['- *Companies Act, 2013*, consolidated text; records amendments through 22 January 2021 [1]', '- *Companies Act, 2013* [1]'],
    ['The limit is 25% [1]. The cited consolidated LODR text carries amendments through 20 January 2026; amendments after that date are not verified here.', 'The limit is 25% [1].'],
    ['The retrieved Act and Rules passages are dated through 2020–2025, and the operative text has not been verified beyond those dates.', ''],
    ['- Adjudicating Authority Rules, 2016, Rules 4–8 and Schedule; text carries amendments through 24 September 2020 [Rules] [1]', '- Adjudicating Authority Rules, 2016, Rules 4–8 and Schedule [Rules] [1]'],
    ['Regulation 4, as amended up to 28 November 2024, sets the limit at 25% [1].', 'Regulation 4 sets the limit at 25% [1].'],
  ];
  for (const [given, expected] of cases) assert.equal(stripAmendedTill(given), expected);
});

test('statements about what an amendment did, or when, are kept', () => {
  for (const kept of [
    'Section 16 was amended to shorten the period for complying with a direction from six months to three months [2].',
    'The Regulations were last amended on 1 July 2026, effective 1 August 2026 [2].',
    'The 2026 amendment did not change the 25% ceiling [2].',
    'Regulation 3, as amended in 2026, requires a secretarial auditor [2].',
    'The company must verify the signatures within 15 days [1].',
    'The scheme is available through 31 March 2027 [1].',
    '### Conflicts, currency and what changed',
  ]) assert.equal(stripAmendedTill(kept), kept);
});

test('no source carries a "last amended" note, new or saved', () => {
  const chunk = { embedding_id: 'Legislation|1|1', record_id: 1, source_table: 'Legislation', last_amended: '2026-01-20', doc_title: 'SEBI (Buy-Back of Securities) Regulations, 2018', chunk_text: 'Regulation 4. The maximum limit of any buy-back shall be twenty-five per cent of the paid-up capital and free reserves.' };
  const { answer, sources } = finalizeAnswer('## Summary\nThe maximum limit of any buy-back is twenty-five per cent of the paid-up capital and free reserves [1].\n\n## Analysis\nRegulation 4 fixes the maximum limit by reference to paid-up capital and free reserves [1]. The text is amended through 28 November 2024.', [chunk]);
  assert.equal('last_amended_note' in sources[0], false);
  assert.doesNotMatch(answer, /amended through/);
  const saved = presentAnswer('The limit is 25% [1].', [{ number: 1, title: 'Regulations', last_amended_note: 'Last amended on 1 July 2026' }]);
  assert.equal('last_amended_note' in saved.sources[0], false);
});
