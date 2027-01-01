import test from 'node:test';
import assert from 'node:assert/strict';
import { absenceInfo } from './src/absenceLimits.js';

test('manual thresholds use course credits, independent of how many sessions have run', () => {
  for (const [name, credits, limit] of [
    ['Business Ethics', 1, 1], ['Marketing Management-II', 1.5, 1],
    ['Macro Organizational Behaviour', 2, 2], ['Marketing Management -I', 3, 3],
    ['Financial Markets, Institutions, and Instruments', 3, 3]
  ]) {
    assert.deepEqual(absenceInfo(name, { attended: 1, total: 1 }),
      { credits, limit, missed: 0, state: 'within' });
  }
  assert.equal(absenceInfo('Unlisted course', { attended: 1, total: 1 }), null);
});

test('absence indicators warn one short of the limit and retain the full count above it', () => {
  for (const [missed, state] of [[1, 'within'], [2, 'warning'], [3, 'limit'], [4, 'over']]) {
    assert.deepEqual(absenceInfo('Strategy', { attended: 10 - missed, total: 10 }),
      { credits: 3, limit: 3, missed, state });
  }
});

test('unpublished, invalid and failed reports show no invented absence count', () => {
  for (const partial of [{ total: 0 }, { attended: 6 }, { attended: -1 }, { attended: null },
    { notStarted: true }, { timedOut: true }, { unreadable: true }, { unmatched: true }]) {
    assert.deepEqual(absenceInfo('Human Resources Management', { total: 5, attended: 0, ...partial }),
      { credits: 1.5, limit: 1, missed: null, state: 'pending' });
  }
});
