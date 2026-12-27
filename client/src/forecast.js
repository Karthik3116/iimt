// All cutoffs are exclusive. Index 0 is a full IST day, never a partial day.
const DAY = 86400000;
const shift = (key, days) => new Date(Date.parse(key + 'T00:00:00Z') + days * DAY).toISOString().slice(0, 10);
const sum = xs => xs.reduce((s, x) => s + x, 0);
const avg = xs => sum(xs) / xs.length;
const dot = (x, y) => sum(x.map((v, j) => v * y[j]));
const median = xs => {
  const a = [...xs].sort((x, y) => x - y);
  return (a[Math.floor(a.length / 2)] + a[Math.floor((a.length - 1) / 2)]) / 2;
};
export const models = ['Same weekday', 'Recent mean', 'Weekday median', 'Damped trend', 'Ridge regression'];
export const minimumDays = 14;

// Direct multi-horizon features: predict a target using only the information
// available at the forecast origin, including when the target is 8 days ahead.
function features(y, origin, lead) {
  const target = origin + lead - 1;
  const weekdays = [];
  for (let i = target - 7; i >= 0 && weekdays.length < 5; i -= 7) {
    if (i < origin) weekdays.push(y[i]);
  }
  const level = avg(y.slice(origin - 7, origin));
  const change = level - avg(y.slice(origin - 14, origin - 7));
  return [weekdays[0], level, median(weekdays), change, y[origin - 1]];
}

// Fit a separate regularized linear model per horizon. Standardize using
// training rows only. The positive ridge penalty keeps the system invertible.
function ridge(rows, input) {
  const means = input.map((_, j) => avg(rows.map(r => r.x[j])));
  const scales = means.map((m, j) => Math.sqrt(avg(rows.map(r => (r.x[j] - m) ** 2))) || 1);
  const normalize = x => x.map((v, j) => (v - means[j]) / scales[j]);
  const x = rows.map(r => normalize(r.x));
  const y = rows.map(r => r.actual);
  const intercept = avg(y);
  const cols = input.map((_, j) => x.map(row => row[j]));
  const matrix = cols.map((col, i) => [
    ...cols.map((other, j) => dot(col, other) + (i === j ? 4 : 0)),
    dot(col, y.map(v => v - intercept))
  ]);
  for (let j = 0; j < matrix.length; j++) {
    const pivot = matrix[j][j];
    matrix[j] = matrix[j].map(v => v / pivot);
    for (let i = 0; i < matrix.length; i++) {
      if (i === j) continue;
      const factor = matrix[i][j];
      matrix[i] = matrix[i].map((v, k) => v - factor * matrix[j][k]);
    }
  }
  return intercept + dot(normalize(input), matrix.map(row => row.at(-1)));
}

function predict(y, origin, lead, past) {
  const x = features(y, origin, lead);
  const [weekday, level, typical, change] = x;
  const naive = [weekday, level, typical, Math.max(0, weekday + change * 0.7)];
  if (past.length >= 14) naive.push(Math.max(0, ridge(past.slice(-56), x)));

  // Weight models by their recent out-of-sample errors at this exact lead.
  // Shrink a new model's weight until it has enough scored predictions.
  const recent = past.slice(-28);
  const errors = naive.map((_, j) => recent.filter(r => r.estimates[j] != null)
    .map(r => Math.abs(r.estimates[j] - r.actual)));
  const floor = 0.5 + level * 0.02;
  const scores = errors.map((e, j) => e.length < 4 ? (j === 4 ? 0 : 1)
    : Math.min(1, e.length / 10) / (floor + avg(e)) ** 2);
  const weights = scores.map(s => s / sum(scores));
  const v = Math.round(dot(naive, weights));

  // Empirical absolute errors for the blended forecast, not a Gaussian
  // assumption or in-sample residuals. Withhold small-sample bands.
  const residuals = recent.map(r => Math.abs(r.actual - r.v)).sort((a, b) => a - b);
  const radius = residuals.length >= 10 ? residuals[Math.ceil(0.8 * (residuals.length + 1)) - 1] : null;
  return { x, estimates: naive, weights, v, lo: radius == null ? null : Math.max(0, v - radius),
    hi: radius == null ? null : v + radius };
}

function evaluate(rows) {
  const tests = rows.slice(-28);
  const n = tests.length;
  if (!n) return null;
  const errors = tests.map(r => r.v - r.actual);
  const mae = avg(errors.map(Math.abs));
  const baseline = avg(tests.map(r => Math.abs(r.estimates[0] - r.actual)));
  const actual = sum(tests.map(r => r.actual));
  const intervals = tests.filter(r => r.lo != null);
  return {
    n, mae, baseline, bias: avg(errors),
    wape: actual ? 100 * sum(errors.map(Math.abs)) / actual : null,
    skill: baseline ? 100 * (1 - mae / baseline) : null,
    covered: intervals.filter(r => r.actual >= r.lo && r.actual <= r.hi).length,
    bands: intervals.length,
    tests: tests.map(({ key, actual, v, lo, hi }) => ({ key, actual, v, lo, hi }))
  };
}

export function trainForecast(series, today) {
  // Missing dates can be outages or an unobserved period. Never teach the
  // model that a missing day, or the partial current day, had zero demand.
  const y = [];
  for (let d = 1; d <= 89; d++) {
    const v = series.get(shift(today, -d));
    if (!Number.isFinite(v) || v < 0) break;
    y.unshift(v);
  }
  const days = y.length;
  const result = { days, points: [], today: null };
  if (days < minimumDays) return result;
  for (let lead = 1; lead <= 8; lead++) {
    const rows = [];
    for (let origin = minimumDays; origin + lead <= days; origin++) {
      // Other, overlapping forecasts whose targets have not happened yet
      // may not participate in fitting, weighting or interval estimation.
      const matured = rows.filter(r => r.target < origin);
      const target = origin + lead - 1;
      rows.push({ ...predict(y, origin, lead, matured), target, actual: y[target], key: shift(today, target - days) });
    }
    const { v, lo, hi, weights } = predict(y, days, lead, rows);
    const point = { key: shift(today, lead - 1), v, lo, hi, weights, validation: evaluate(rows) };
    if (lead === 1) result.today = point;
    else result.points.push(point);
  }
  result.previous = avg(y.slice(-7));
  result.next = avg(result.points.map(p => p.v));
  result.peak = result.points.reduce((a, b) => b.v > a.v ? b : a);
  return result;
}

export function forecastMetrics(ins, keys, dau, events) {
  const today = keys.at(-1);
  const users = new Map(), activity = new Map(), requests = new Map();
  const aggregate = Array.isArray(ins.daily);
  if (aggregate) {
    for (const row of ins.daily) {
      users.set(row.date, row.users);
      activity.set(row.date, row.events);
    }
  } else {
    // On older servers exclude the oldest, possibly clipped, day.
    const start = ins.truncated ? keys.findIndex((_, i) => events[i] > 0) + 1 : 0;
    keys.forEach((date, i) => {
      if (i >= start && events[i] > 0) {
        users.set(date, dau[i]);
        activity.set(date, events[i]);
      }
    });
  }
  for (const { hour, hits } of ins.traffic || []) {
    const date = hour.slice(0, 10);
    if (date >= keys[0] && date < today) requests.set(date, (requests.get(date) || 0) + hits);
  }
  return {
    aggregate, users: trainForecast(users, today), events: trainForecast(activity, today),
    requests: trainForecast(requests, today)
  };
}

// Weekly activity cohorts. Fit on the earlier week, score on the next,
// then refit with both weeks to predict the return count for today's cohort.
function cohort(users, end) {
  const rows = [];
  for (const { dayCounts } of users) {
    const recent = dayCounts.slice(end - 7, end);
    const active = recent.filter(Boolean).length;
    if (!active) continue;
    const prev = dayCounts.slice(end - 14, end - 7);
    rows.push({
      x: [1, active / 7, recent.findLastIndex(Boolean) / 6,
        prev.filter(Boolean).length / 7, Math.log1p(sum(recent)) / 5],
      returned: end + 7 <= dayCounts.length - 1
        ? Number(dayCounts.slice(end, end + 7).some(Boolean)) : null
    });
  }
  return rows;
}

function fitReturn(rows) {
  const rate = (1 + sum(rows.map(r => r.returned))) / (2 + rows.length);
  const w = [Math.log(rate / (1 - rate)), 0, 0, 0, 0];
  const predict = row => 1 / (1 + Math.exp(-dot(w, row.x)));
  for (let step = 0; step < 120; step++) {
    const grad = w.map((v, j) => j ? 0.015 * v : 0);
    for (const row of rows) {
      const delta = (predict(row) - row.returned) / rows.length;
      for (let j = 0; j < w.length; j++) grad[j] += delta * row.x[j];
    }
    for (let j = 0; j < w.length; j++) w[j] -= grad[j];
  }
  return { rate, predict };
}

export function weeklyReturns(users, events, truncated) {
  const end = events.length - 1;
  if (truncated || end < 28 || events.slice(end - 28, end).some(n => !n)) return null;
  const train = cohort(users, end - 14);
  const test = cohort(users, end - 7);
  const current = cohort(users, end);
  if (Math.min(train.length, test.length, current.length) < 20) return null;
  const model = fitReturn(train);
  const loss = predict => avg(test.map(row => (predict(row) - row.returned) ** 2));
  const brier = loss(model.predict);
  const baseline = loss(() => model.rate);
  const useModel = brier < baseline;
  const final = fitReturn([...train, ...test]);
  return {
    size: current.length, heldOut: test.length, brier, baseline, useModel,
    previous: test.length, returned: sum(test.map(row => row.returned)),
    expected: Math.round(sum(current.map(row => useModel ? final.predict(row) : final.rate)))
  };
}
