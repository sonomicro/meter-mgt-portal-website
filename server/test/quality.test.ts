import assert from 'node:assert/strict';
import { test } from 'node:test';
import { qualityInterval } from '../src/webhook/quality.js';

const note = (cycles: number, errors: number, warmup: number, scoreSum: number, resetCount: number | null = 1) => ({
  cycles,
  error_cycles: errors,
  warmup_cycles: warmup,
  score_sum: scoreSum,
  reset_count: resetCount,
  sub_amp_sum: cycles * 90,
  missed_blocks: 3,
});

test('first note: its own totals are the interval', () => {
  const r = qualityInterval(note(100, 2, 10, 8100), null);
  assert.equal(r.cycles, 100);
  assert.equal(r.meanScore, 90); // 8100 over 90 scored (warm-up excluded)
  assert.equal(r.errorPct, 2);
  assert.equal(r.sub.amp, 90); // sub-scores include warm-up cycles
  assert.equal(r.sub.lock, null); // not reported
  assert.equal(r.missedBlocks, 3);
});

test('next note: difference to the previous one', () => {
  const r = qualityInterval(note(200, 7, 10, 17100), note(100, 2, 10, 8100));
  assert.equal(r.cycles, 100);
  assert.equal(r.meanScore, 90);
  assert.equal(r.errorPct, 5);
  assert.equal(r.missedBlocks, 0);
});

test('reboot (cycles went down) restarts from zero', () => {
  const r = qualityInterval(note(50, 1, 5, 4500), note(200, 7, 10, 17100));
  assert.equal(r.cycles, 50);
  assert.equal(r.meanScore, 100);
  assert.equal(r.errorPct, 2);
});

test('soak reset (reset_count changed) restarts from zero', () => {
  const r = qualityInterval(note(300, 9, 10, 26100, 2), note(200, 7, 10, 17100, 1));
  assert.equal(r.cycles, 300);
});

test('no new cycles: no values', () => {
  const r = qualityInterval(note(200, 7, 10, 17100), note(200, 7, 10, 17100));
  assert.equal(r.cycles, null);
  assert.equal(r.meanScore, null);
  assert.equal(r.errorPct, null);
});
