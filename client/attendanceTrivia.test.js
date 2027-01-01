import assert from 'node:assert/strict';
import test from 'node:test';
import { createTriviaDeck, readingTimeMs } from './src/attendanceTrivia.js';

test('reading time scales with length and includes five extra seconds', () => {
  assert.equal(readingTimeMs('a'.repeat(50)), 10000);
  assert.equal(readingTimeMs('a'.repeat(51)), 11000);
  assert.equal(readingTimeMs('a'.repeat(61)), 12000);
});

test('a full rotation shows each short item once, even when effects run twice', () => {
  const deck = createTriviaDeck();
  const first = deck.peek();
  const seen = new Set();
  for (let i = 0; i < 28; i++) {
    const item = deck.peek();
    assert.ok(item && item.length <= 70);
    assert.ok(!seen.has(item));
    seen.add(item);
    deck.markShown(item);
    const next = deck.peek();
    deck.markShown(item);
    assert.equal(deck.peek(), next);
  }
  assert.equal(deck.peek(), first);
});
