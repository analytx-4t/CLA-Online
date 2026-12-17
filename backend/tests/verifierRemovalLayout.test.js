const test = require('node:test');
const assert = require('node:assert');
const { applyVerification } = require('../answerVerifier');
const { locateCitedSentences } = require('../citations');

function run(answer, removedIndex) {
  const verdicts = locateCitedSentences(answer).map((c, i) => ({
    claim: { id: i + 1, ...c },
    verdict: i === removedIndex ? 'UNSUPPORTED' : 'SUPPORTED',
    sources: i === removedIndex ? [] : c.numbers,
  }));
  return applyVerification(answer, verdicts);
}

const KEPT = 'An insider is any person who is a connected person or who has access to unpublished price sensitive information [1].';

test('removing the last sentence of a section keeps the next heading on its own line', () => {
  const { answer, stats } = run(`## Summary\n\n${KEPT} The regulation applies to every listed company [2]\n\n## Analysis\n\nA connected person is defined in regulation 2(1)(d) [1]. A relative is deemed connected [1].`, 1);
  assert.strictEqual(stats.removed, 1);
  assert.ok(!answer.includes('every listed company'));
  assert.match(answer, /\n\n## Analysis\n/);
});

test('removing a list item keeps the items around it on separate lines', () => {
  const { answer } = run(`## Analysis\n\n- The first rule applies to companies [1]\n- The second rule applies to firms [2]\n- The third rule applies to trusts [3]`, 1);
  assert.match(answer, /companies \[Source 1\]\n- The third/);
});

test('a sentence removed in mid-paragraph leaves the paragraph whole', () => {
  const { answer } = run(`## Analysis\n\nThe first rule applies [1]. The second rule applies [2]. The third rule applies [3].`, 1);
  assert.match(answer, /\[Source 1\]\. The third rule applies/);
});
