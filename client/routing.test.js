import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveBackend } from './api/backend.js';

test('sticky routing, recovery and dual failure', async () => {
  let state;
  const db = {
    findOne: async () => state,
    async updateOne(filter, update) {
      if (update.$setOnInsert) state ??= update.$setOnInsert;
      else {
        assert.equal(filter.revision, state.revision);
        Object.assign(state, update.$set);
        state.revision += update.$inc?.revision ?? 0;
      }
      return { modifiedCount: 1 };
    }
  };
  const unexpected = () => assert.fail('unexpected health check');
  assert.equal(await resolveBackend(db, undefined, unexpected), 'primary');
  assert.equal(await resolveBackend(db, 'primary', name => name === 'secondary'), 'secondary');
  assert.equal(await resolveBackend(db, undefined, unexpected), 'secondary');
  assert.equal(await resolveBackend(db, 'primary', unexpected), 'secondary');
  state.checkAfter = new Date(0);
  assert.equal(await resolveBackend(db, 'secondary', () => false), 'secondary');
  state.checkAfter = new Date(0);
  assert.equal(await resolveBackend(db, 'secondary', name => name === 'primary'), 'primary');
  state.checkAfter = new Date(0);
  assert.equal(await resolveBackend(db, 'primary', () => true), 'primary');
});

import axios from 'axios';
import { installRouting } from './src/routing.js';
import { origins } from './src/origins.js';

test('parallel API failures share one check and retry on the backup', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    calls++;
    return Response.json({ active: options.method ? 'secondary' : 'primary' });
  });
  const api = axios.create({ adapter: async config => {
    if (config.url.startsWith(origins.primary)) throw Object.assign(new Error('offline'), { config });
    return { data: {}, config, status: 200 };
  } });
  api.isCancel = axios.isCancel;
  installRouting(api);
  const url = origins.primary + '/api/todos';
  const responses = await Promise.all([api.get(url), api.get(url)]);
  for (const result of responses) assert.equal(result.config.url, origins.secondary + '/api/todos');
  await api.get(url);
  assert.equal(calls, 2);
});
