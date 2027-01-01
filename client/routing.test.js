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

for (const path of ['/api/auth/google', '/api/admin/session']) {
  test(path + ' sends credentials only to the working API despite a stale route', async t => {
    const probes = [];
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      probes.push([url, options.body]);
      if (url === '/api/backend') return Response.json({ active: 'primary' });
      if (url.startsWith(origins.primary)) return new Response('Service Suspended', { status: 503 });
      return Response.json({ ready: true, active: 'secondary' });
    });
    const requests = [];
    const api = axios.create({ adapter: async config => {
      requests.push(config.url);
      return { config, status: 200, data: { success: true } };
    } });
    api.isCancel = axios.isCancel;
    installRouting(api);
    await api.post(origins.primary + path, { token: 'sample' });
    assert.deepEqual(requests, [origins.secondary + path]);
    assert.deepEqual(probes, [
      ['/api/backend', undefined], [origins.primary + '/health/ready', undefined],
      [origins.secondary + '/health/ready', undefined]
    ]);
  });

  test(path + ' retries once when login returns 503 despite a healthy readiness check', async t => {
    t.mock.method(globalThis, 'fetch', async url =>
      Response.json(url === '/api/backend' ? { active: 'primary' } : { ready: true }));
    const attempts = [];
    const api = axios.create({ adapter: async config => {
      attempts.push(config.url);
      if (config.url.startsWith(origins.primary)) {
        throw Object.assign(new Error('Unavailable'), { config, response: { status: 503 } });
      }
      return { config, status: 200, data: { success: true } };
    } });
    api.isCancel = axios.isCancel;
    installRouting(api);
    await api.post(origins.primary + path, { token: 'sample' });
    await api.get(origins.primary + '/api/user/me');
    assert.deepEqual(attempts, [
      origins.primary + path, origins.secondary + path, origins.secondary + '/api/user/me'
    ]);
  });
}

test('admin password rejection never triggers failover', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    calls.push(url);
    return Response.json({ active: 'secondary', ready: true });
  });
  const api = axios.create({ adapter: async config => {
    throw Object.assign(new Error('Invalid password'), { config, response: { status: 401, data: {} } });
  } });
  api.isCancel = axios.isCancel;
  installRouting(api);
  await assert.rejects(api.post(origins.primary + '/api/admin/session', {}), /Invalid password/);
  assert.deepEqual(calls, ['/api/backend', origins.secondary + '/health/ready']);
});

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

test('resolver 503 and preflight failure retry credential save once, then reuse backup', async t => {
  const storage = new Map();
  const oldStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => storage.get(key),
    setItem: (key, value) => storage.set(key, value)
  } });
  t.after(() => {
    if (oldStorage) Object.defineProperty(globalThis, 'localStorage', oldStorage);
    else delete globalThis.localStorage;
  });
  const probes = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === '/api/backend') return new Response('Unavailable', { status: 503 });
    probes.push([url, options.method ?? 'GET', options.body, options.headers]);
    if (url.startsWith(origins.primary)) throw new TypeError('Failed to fetch');
    return Response.json({ ready: true, active: 'primary' });
  });
  const attempts = [];
  function openPage() {
    const api = axios.create({ adapter: async config => {
      attempts.push([config.url, config.data, config.headers.Authorization]);
      if (config.url.startsWith(origins.primary)) throw Object.assign(new Error('Network Error'), { config });
      return { data: {}, config, status: 200 };
    } });
    api.isCancel = axios.isCancel;
    installRouting(api);
    return api;
  }
  const path = '/api/user/olt-credentials';
  const body = { username: 'sample', password: 'sample' };
  await openPage().post(origins.primary + path, body, { headers: { Authorization: 'Bearer test' } });
  await openPage().get(origins.primary + '/api/user/me');
  assert.deepEqual(attempts, [
    [origins.primary + path, JSON.stringify(body), 'Bearer test'],
    [origins.secondary + path, JSON.stringify(body), 'Bearer test'],
    [origins.secondary + '/api/user/me', undefined, undefined]
  ]);
  assert.deepEqual(probes, [
    [origins.primary + '/health/ready', 'GET', undefined, undefined],
    [origins.secondary + '/health/ready', 'GET', undefined, undefined],
    [origins.secondary + '/health/takeover', 'POST', undefined, undefined]
  ]);
});

test('a student quota response does not probe or retry another backend', async t => {
  const resolver = t.mock.method(globalThis, 'fetch', async () => Response.json({ active: 'primary' }));
  const api = axios.create({ adapter: async config => {
    throw Object.assign(new Error('Account limit'), {
      config, response: { status: 429, data: { source: 'rate-limit' } }
    });
  } });
  api.isCancel = axios.isCancel;
  installRouting(api);
  await assert.rejects(api.get(origins.primary + '/api/todos'), /Account limit/);
  assert.equal(resolver.mock.callCount(), 1);
});

test('healthy server rate limit does not replay requests or switch', async t => {
  const urls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    urls.push(url);
    return url === '/api/backend' ? new Response(null, { status: 503 }) : Response.json({ ready: true });
  });
  const api = axios.create({ adapter: async config => {
    throw Object.assign(new Error('Rate limited'), { config, response: { status: 429 } });
  } });
  api.isCancel = axios.isCancel;
  installRouting(api);
  await assert.rejects(api.get(origins.primary + '/api/todos'), /Rate limited/);
  assert.deepEqual(urls, ['/api/backend', '/api/backend', origins.primary + '/health/ready']);
});

test('a rate-limited admin probe keeps the serving API for the next refresh', async t => {
  const resolver = t.mock.method(globalThis, 'fetch', async (_, options) =>
    Response.json({ active: options?.method === 'POST' ? 'primary' : 'secondary' }));
  const endpoint = '/api/admin/routing-status';
  const requests = [];
  const api = axios.create({ adapter: async config => {
    requests.push(config.url);
    if (requests.length === 1) {
      throw Object.assign(new Error('Rate limited'), { config, response: { status: 429 } });
    }
    return { config, status: 200, data: { servingInstance: 'secondary' } };
  } });
  api.isCancel = axios.isCancel;
  installRouting(api);
  await assert.rejects(api.post(origins.primary + endpoint, { probe: true }), /Rate limited/);
  await api.post(origins.primary + endpoint, { probe: false });
  assert.deepEqual(requests, [origins.secondary + endpoint, origins.secondary + endpoint]);
  assert.equal(resolver.mock.callCount(), 1);
});

test('an OLT relay failure does not switch backends or replay the attendance request', async t => {
  const resolver = t.mock.method(globalThis, 'fetch', async () => Response.json({ active: 'secondary' }));
  const api = axios.create({ adapter: async config => {
    assert.equal(config.url, origins.secondary + '/api/attendance/fetch');
    assert.equal(config.timeout, 180000);
    throw Object.assign(new Error('Relay unavailable'), {
      config, response: { status: 502, data: { source: 'olt-relay' } }
    });
  } });
  api.isCancel = axios.isCancel;
  installRouting(api);
  await assert.rejects(api.post(origins.primary + '/api/attendance/fetch', {}), /Relay unavailable/);
  assert.equal(resolver.mock.callCount(), 1);
});

test('Vercel without MongoDB credentials discovers once and can fail back', async t => {
  const { default: handler } = await import('./api/backend.js');
  const { env } = await import('node:process');
  const uri = env.MONGO_URI;
  delete env.MONGO_URI;
  t.after(() => { if (uri !== undefined) env.MONGO_URI = uri; });
  let online = 'secondary';
  let saved = 'primary';
  const probes = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    probes.push(url);
    if (!url.startsWith(origins[online])) return new Response(null, { status: 503 });
    if (options.method === 'POST') saved = online;
    return Response.json({ ready: true, active: saved });
  });
  function request(failed) {
    return handler({ method: failed ? 'POST' : 'GET', body: { failed } }, {
      setHeader() {}, json: data => data.active
    });
  }
  assert.equal(await request(), 'secondary');
  assert.equal(saved, 'secondary');
  assert.equal(await request(), 'secondary');
  assert.equal(probes.length, 3);
  online = 'primary';
  assert.equal(await request('secondary'), 'primary');
  assert.equal(saved, 'primary');
  assert.equal(await request(), 'primary');
  assert.equal(probes.length, 6);
});
