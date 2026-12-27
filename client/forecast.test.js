import { test } from 'node:test';
import assert from 'node:assert/strict';
import { trainForecast, forecastMetrics, weeklyReturns } from './src/forecast.js';

const date = i => new Date(Date.UTC(2026, 10, 1 + i)).toISOString().slice(0, 10);
const history = (n, value) => new Map(Array.from({ length: n }, (_, i) => [date(i), value(i)]));

test('only completed days participate, crossing month and year boundaries', () => {
  const data = history(70, () => 80);
  data.set(date(61), 10000000);
  const result = trainForecast(data, date(61));
  assert.equal(result.days, 61);
  assert.equal(result.today.v, 80);
  assert.equal(result.points.length, 7);
  result.points.forEach((point, i) => {
    assert.equal(point.key, date(62 + i));
    assert.deepEqual([point.lo, point.v, point.hi], [80, 80, 80]);
    assert.equal(point.validation.mae, 0);
    assert.equal(point.validation.skill, null);
    assert.equal(point.validation.covered, point.validation.bands);
  });
});

test('each backtest reproduces its original prediction without leaking later observations', () => {
  const data = history(82, i => 10 + (i % 7) * 8 + i % 4 + (i > 61 ? 500 : 0));
  const first = trainForecast(data, date(60));
  const later = trainForecast(data, date(82));
  first.points.forEach((p, i) => {
    const testRow = later.points[i].validation.tests.find(t => t.key === p.key);
    assert.deepEqual([testRow.lo, testRow.v, testRow.hi], [p.lo, p.v, p.hi]);
  });
});

test('sparse, missing and zero days never produce invented ranges or percentage errors', () => {
  const data = history(42, () => 0);
  const full = trainForecast(data, date(42));
  assert.equal(full.points[0].validation.wape, null);
  data.delete(date(27));
  const short = trainForecast(data, date(42));
  assert.equal(short.days, 14);
  assert.equal(short.points[0].lo, null);
  assert.equal(short.points[0].validation, null);
  data.delete(date(40));
  assert.equal(trainForecast(data, date(42)).points.length, 0);
});

test('adaptive weights track a repeating week with rising demand', () => {
  const data = history(89, i => 20 + i * 2 + i % 7 * 10);
  for (const p of trainForecast(data, date(89)).points) {
    assert.ok(p.validation.mae < p.validation.baseline);
    assert.equal(p.weights.length, 5);
    assert.ok(Math.abs(p.weights.reduce((a, b) => a + b) - 1) < 1e-8);
    assert.ok(p.lo >= 0 && p.lo <= p.v && p.hi >= p.v);
  }
});

test('daily totals survive truncation, request hours combine, partial days stay out', () => {
  const keys = Array.from({ length: 30 }, (_, i) => date(i));
  const daily = keys.map(key => ({ date: key, users: 41, events: 281 }));
  const traffic = keys.flatMap(d => [{ hour: d + 'T01', hits: 11 }, { hour: d + 'T11', hits: 9 }]);
  const counts = keys.map((_, i) => Number(i >= 15));
  const fallback = forecastMetrics({ truncated: true }, keys, counts, counts);
  assert.equal(fallback.users.days, 13);
  const f = forecastMetrics({ daily, traffic, truncated: true }, keys, counts, counts);
  assert.equal(f.users.today.v, 41);
  assert.equal(f.events.today.v, 281);
  assert.equal(f.requests.today.v, 20);
});

test('weekly return model scores an unseen week and ignores activity today', () => {
  const events = Array(30).fill(100);
  const users = Array.from({ length: 60 }, (_, i) => ({
    dayCounts: Array.from({ length: 30 }, (_, d) =>
      i < 30 ? 5 : Number((i % 2 === 0 ? d < 15 : d >= 15 && d < 22) && d % 7 === 1))
  }));
  const returns = weeklyReturns(users, events, false);
  assert.equal(returns.heldOut, 45);
  assert.equal(returns.returned, 30);
  assert.ok(returns.brier < returns.baseline);
  users.forEach(u => { u.dayCounts[29] = 0; });
  assert.deepEqual(weeklyReturns(users, events, false), returns);
  assert.equal(weeklyReturns(users, events, true), null);
  assert.equal(weeklyReturns(users.slice(0, 12), events, false), null);
});
