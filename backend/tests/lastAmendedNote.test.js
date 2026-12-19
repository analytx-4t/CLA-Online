/** "Last amended" note (client, 19 Dec 2026): wording, two-year rule, latest date in the database. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { lastAmendedNote } = require('../amendmentNote');
const { finalizeAnswer, stripAmendedTill } = require('../citations');

const NOW = new Date('2026-12-19T06:00:00Z');
const law = (last_amended, latest_amendments = [], extra = {}) => ({ source_table: 'Legislation', last_amended, latest_amendments, ...extra });

test('the note states the last amendment, only when it is within two years', () => {
  assert.equal(lastAmendedNote([law('2026-01-20')], NOW), 'Text as last amended on 20 January 2026');
  assert.equal(lastAmendedNote([law('2024-12-19')], NOW), 'Text as last amended on 19 December 2024');
  assert.equal(lastAmendedNote([law('2024-12-18')], NOW), null);
  assert.equal(lastAmendedNote([law(null)], NOW), null);
});

test('the date is the latest amendment in the database, not only the one in the text', () => {
  const later = [{ date: '2026-07-07', date_text: '1st July 2026' }, { date: '2025-02-01', date_text: '' }];
  assert.equal(lastAmendedNote([law('2024-11-28', later)], NOW), 'Last amended on 1 July 2026');
  assert.equal(lastAmendedNote([law(null, later)], NOW), 'Last amended on 1 July 2026');
});

test('no note when the amendments were not looked up, for a replaced law, or for other sources', () => {
  assert.equal(lastAmendedNote([{ source_table: 'Legislation', last_amended: '2026-01-20' }], NOW), null);
  assert.equal(lastAmendedNote([law('2026-01-20', [], { currency_status: 'superseded' })], NOW), null);
  assert.equal(lastAmendedNote([{ source_table: 'Circular', last_amended: '2026-01-20', latest_amendments: [] }], NOW), null);
});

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

test('the note reaches the source list of an answer', () => {
  const chunk = { embedding_id: 'Legislation|1|1', record_id: 1, doc_title: 'SEBI (Buy-Back of Securities) Regulations, 2018', chunk_text: 'Regulation 4. The maximum limit of any buy-back shall be twenty-five per cent of the paid-up capital and free reserves.', ...law('2024-11-28', [{ date_text: '1st July 2026' }]) };
  const { answer, sources } = finalizeAnswer('## Summary\nThe maximum limit of any buy-back is twenty-five per cent of the paid-up capital and free reserves [1].\n\n## Analysis\nRegulation 4 fixes the maximum limit by reference to paid-up capital and free reserves [1]. The text is amended through 28 November 2024.', [chunk]);
  assert.equal(sources[0].last_amended_note, 'Last amended on 1 July 2026');
  assert.doesNotMatch(answer, /amended through/);
});
