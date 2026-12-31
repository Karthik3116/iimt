import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMenuSource } from './src/menuSource.js';

test('tab switches share a pending load and reuse a fresh menu', async () => {
  let calls = 0, resolve;
  const source = createMenuSource(() => {
    calls++;
    return new Promise(done => { resolve = done; });
  });
  const started = source.refresh();
  const unsubscribe = source.subscribe(() => {});
  unsubscribe();
  await source.refresh();
  const menu = { days: [], updatedAt: Date.now() };
  resolve(menu);
  await started;
  await source.refresh();
  assert.equal(calls, 1);
  assert.deepEqual(source.snapshot(), { menu, loading: false, failed: false });
});

test('expired menus refresh in place and access denial clears cached data', async () => {
  const menu = { days: [], updatedAt: Date.now() - 610000 };
  let error;
  const source = createMenuSource(async () => {
    if (error) throw error;
    return menu;
  });
  await source.refresh();
  error = new Error('Offline');
  const refresh = source.refresh();
  assert.equal(source.snapshot().loading, true);
  assert.equal(source.snapshot().menu, menu);
  await refresh;
  assert.deepEqual(source.snapshot(), { menu, loading: false, failed: true });
  error = { response: { status: 403 } };
  await source.refresh(true);
  assert.equal(source.snapshot().menu, null);
});

test('a late response cannot restore menu data after sign-out', async () => {
  const source = createMenuSource(async () => ({ days: [], updatedAt: Date.now() }));
  const started = source.refresh();
  source.cancel();
  await started;
  assert.equal(source.snapshot().menu, null);
});
