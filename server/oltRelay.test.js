const test = require('node:test');
const assert = require('node:assert/strict');
const { createOltRelay, isHealthyRelay } = require('./oltRelay');

const primary = 'https://iimt-docker.onrender.com/';
const secondary = 'https://iimt-docker-fallback.onrender.com/';
const suspended = { status: 503, data: '<title>Service Suspended</title>' };
const healthy = { status: 200, data: { ok: true, service: 'olt-camoufox-relay', version: 2 } };
const healthyV3 = { status: 200, data: { ok: true, service: 'olt-drission-relay', version: 3 } };
const healthyGeneric = { status: 200, data: { ok: true, service: 'olt-relay', version: 3 } };
const success = { status: 200, data: { success: true, results: {} } };
const request = { username: 'sample', password: 'test-only', term: 'Term-II', section: 'C' };

function fixture() {
    const probes = [], posts = [];
    const health = { [primary]: healthy, [secondary]: healthy };
    let route;
    const db = {
        async findOne(key) {
            assert.deepEqual(key, { _id: 'oltRelay' });
            return route;
        },
        async updateOne(filter, update) {
            assert.equal(filter._id, 'oltRelay');
            if (update.$setOnInsert) route ??= update.$setOnInsert;
            else if (filter.active === route.active) route = update.$set;
        }
    };
    const http = {
        async get(url, options) {
            probes.push(url);
            assert.equal(options.maxRedirects, 0);
            assert.equal(options.headers, undefined);
            return health[url];
        },
        async post(url, data, options) {
            posts.push({ url, data, options });
            return success;
        }
    };
    const start = (env = {}) => createOltRelay({ routingStore: () => db, http, env });
    return { probes, posts, start, http, health, saved: () => route };
}

test('suspended primary receives no credentials, and the choice survives restarts', async () => {
    const f = fixture();
    f.health[primary] = suspended;
    const relay = f.start({ OLT_RELAY_SECRET: 'shared' });
    assert.equal(await relay.fetchAttendance(request), success);
    assert.deepEqual(f.probes, [primary, secondary]);
    assert.equal(f.posts[0].url, secondary + 'api/olt-fetch');
    assert.deepEqual(f.posts[0].data, request);
    assert.equal(f.posts[0].options.headers['x-relay-secret'], 'shared');
    assert.equal(f.posts[0].options.maxRedirects, 0);
    assert.deepEqual(Object.keys(f.saved()).sort(), ['active', 'switchedAt']);
    assert.equal(f.saved().active, 'secondary');
    await relay.fetchAttendance(request);
    assert.equal(f.probes.length, 2);
    f.health[primary] = healthy;
    const restarted = f.start();
    assert.equal(restarted.active, null);
    assert.equal(await restarted.ping(), 'secondary');
    assert.equal(restarted.active, 'secondary');
    assert.deepEqual(f.probes, [primary, secondary, secondary]);
    f.health[secondary] = suspended;
    assert.equal(await restarted.ping(), 'primary');
    assert.equal(restarted.active, 'primary');
    assert.equal(f.saved().active, 'primary');
    await restarted.fetchAttendance(request);
    assert.equal(f.posts.at(-1).url, primary + 'api/olt-fetch');
});

test('a suspension during POST retries once on the other verified relay', async () => {
    const f = fixture();
    const post = f.http.post;
    f.http.post = async (...args) => {
        await post(...args);
        return args[0].startsWith(primary) ? suspended : success;
    };
    const relay = f.start({ OLT_RELAY_SECRET: 'first', OLT_RELAY_FALLBACK_SECRET: 'second' });
    assert.equal(await relay.fetchAttendance(request), success);
    assert.deepEqual(f.posts.map(p => p.options.headers['x-relay-secret']), ['first', 'second']);
    assert.equal(f.saved().active, 'secondary');
});

test('concurrent fetches share relay checks, never student data', async () => {
    const f = fixture();
    const relay = f.start();
    await Promise.all(['one', 'two'].map(username => relay.fetchAttendance({ ...request, username })));
    assert.deepEqual(f.probes, [primary]);
    assert.deepEqual(f.posts.map(p => p.data.username).sort(), ['one', 'two']);
});

test('busy, invalid credentials, OLT errors and timeouts do not replay a login', async () => {
    const f = fixture();
    const relay = f.start();
    for (const [status, code] of [[400, 'INVALID_CREDS'], [429, 'SERVER_BUSY'], [502, 'CLOUDFLARE_BLOCK'], [503, 'RELAY_ERROR']]) {
        const response = { status, data: { code } };
        f.http.post = async () => response;
        assert.equal(await relay.fetchAttendance(request), response);
    }
    f.http.post = async () => { throw Object.assign(new Error('timeout'), { code: 'ECONNABORTED' }); };
    await assert.rejects(relay.fetchAttendance(request), { code: 'ECONNABORTED' });
    assert.deepEqual(f.probes, [primary]);
});

test('no credential submission or new selection when both relays are unavailable', async () => {
    const f = fixture();
    f.health[primary] = suspended;
    f.health[secondary] = { status: 200, data: '<html>loading...</html>' };
    await assert.rejects(f.start().fetchAttendance(request), { code: 'RELAY_ERROR' });
    assert.equal(f.posts.length, 0);
    assert.equal(f.saved(), undefined);
});

test('supports v3, generic, and mixed-version relay health responses', async () => {
    const f = fixture();
    f.health[primary] = healthy;
    f.health[secondary] = healthyV3;
    const relay = f.start();
    assert.equal(await relay.ping(), 'primary');

    f.health[primary] = suspended;
    assert.equal(await relay.ping(), 'secondary');
    assert.equal(await relay.fetchAttendance(request), success);
    assert.equal(f.posts.at(-1).url, secondary + 'api/olt-fetch');

    f.health[primary] = healthyGeneric;
    f.health[secondary] = suspended;
    assert.equal(await relay.ping(), 'primary');
    assert.equal(relay.active, 'primary');
});

test('rejects unknown services, non-ok payloads, and HTML suspension pages', async () => {
    assert.equal(isHealthyRelay(healthy), true);
    assert.equal(isHealthyRelay(healthyV3), true);
    assert.equal(isHealthyRelay(healthyGeneric), true);

    for (const bad of [
        { status: 200, data: { ok: true, service: 'unknown-relay', version: 3 } },
        { status: 200, data: { ok: false, service: 'olt-drission-relay', version: 3 } },
        { status: 200, data: '<html>This service has been suspended</html>' },
        { status: 200, data: null },
        { status: 200, data: [] },
        { status: 503, data: { ok: true, service: 'olt-drission-relay', version: 3 } }
    ]) {
        assert.equal(isHealthyRelay(bad), false);
    }

    const f = fixture();
    f.health[primary] = { status: 200, data: { ok: true, service: 'unknown-relay', version: 3 } };
    f.health[secondary] = { status: 200, data: '<html>This service has been suspended</html>' };
    await assert.rejects(f.start().fetchAttendance(request), { code: 'RELAY_ERROR' });
    assert.equal(f.posts.length, 0);
    assert.equal(f.saved(), undefined);
});