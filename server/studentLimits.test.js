const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const express = require('express');
const jwt = require('jsonwebtoken');
const { apiLimits, admitGoogleAccount } = require('./studentLimits');

async function fixture(t) {
    const secret = randomUUID();
    const app = express();
    app.use('/api', apiLimits(secret));
    app.get('/api/user/me', (req, res) => res.sendStatus(req.user ? 200 : 401));
    app.post('/api/auth/google', (req, res) => res.sendStatus(req.query.invalid ? 401 : 200));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    const base = 'http://127.0.0.1:' + server.address().port;
    return {
        token: id => jwt.sign({ id, session: randomUUID() }, secret),
        profile: token => fetch(base + '/api/user/me', { headers: { Authorization: 'Bearer ' + token } }),
        login: (suffix = '') => fetch(base + '/api/auth/google' + suffix, { method: 'POST' })
    };
}

test('on one IP, each verified student has 150 requests per 15 minutes across all their sessions', async t => {
    const { token, profile, login } = await fixture(t);
    const first = token('first');
    for (let i = 0; i < 150; i++) {
        assert.equal((await profile(first)).status, 200);
    }
    const limited = await profile(token('first'));
    assert.equal(limited.status, 429);
    assert.equal((await limited.json()).source, 'rate-limit');
    assert.equal((await profile(token('second'))).status, 200);
    assert.equal((await login()).status, 200);
});

test('unverified sessions share the anonymous IP quota, separate from login and verified requests', async t => {
    const { token, profile, login } = await fixture(t);
    for (let i = 0; i < 150; i++) {
        assert.equal((await profile('invalid-' + i)).status, 401);
    }
    assert.equal((await profile('invalid')).status, 429);
    assert.equal((await profile(token('student'))).status, 200);
    assert.equal((await login()).status, 200);
});

test('successful Google logins do not consume the 100 failed-attempt allowance', async t => {
    const { login } = await fixture(t);
    for (let i = 0; i < 201; i++) assert.equal((await login()).status, 200);
    for (let i = 0; i < 100; i++) assert.equal((await login('?invalid=1')).status, 401);
    assert.equal((await login('?invalid=1')).status, 429);
});

// Run against a disposable local MongoDB only. Never use the app's database URI.
test('both backends share 200 distinct Google accounts per IP in a rolling hour', {
    skip: !process.env.MONGO_LIMIT_TEST_PORT
}, async t => {
    const { MongoClient } = require('mongoose').mongo;
    const port = Number(process.env.MONGO_LIMIT_TEST_PORT);
    const uri = 'mongodb://127.0.0.1:' + port + '/test';
    const clients = [new MongoClient(uri), new MongoClient(uri)];
    const name = 'signin_test_' + randomUUID();
    const secret = randomUUID();
    const stores = clients.map(client => client.db().collection(name));
    t.after(async () => {
        try { await stores[0].drop(); } finally { await Promise.all(clients.map(c => c.close())); }
    });
    const login = (i, ip = '192.0.2.1', store = stores[i % 2]) =>
        admitGoogleAccount(store, secret, ip, 'google-account-' + i);
    const results = await Promise.all(Array.from({ length: 201 }, (_, i) => login(i)));
    assert.equal(results.filter(r => r.allowed).length, 200);
    const returning = results.findIndex(r => r.allowed);
    const rejected = results.findIndex(r => !r.allowed);
    assert.ok(results[rejected].nextExpiry instanceof Date);
    assert.ok((await login(returning, '::ffff:192.0.2.1', stores[1 - returning % 2])).allowed);
    assert.equal((await login(rejected)).allowed, false);
    const bucket = await stores[0].findOne({});
    assert.equal(bucket.accounts.length, 200);
    assert.doesNotMatch(JSON.stringify(bucket), /192\.0\.2\.1|google-account-/);
    assert.ok((await login(rejected, '192.0.2.2')).allowed);
    await stores[0].updateOne({ _id: bucket._id }, { $set: { 'accounts.0.until': new Date(0) } });
    assert.ok((await login(rejected)).allowed);
    assert.equal((await login(202)).allowed, false);
});
