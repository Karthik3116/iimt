const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const { performance } = require('node:perf_hooks');
const { setTimeout: wait } = require('node:timers/promises');

module.exports = (app, {
    mongoose, User, GoogleLoginWindow, AnalyticsEvent, TrafficLog, admitGoogleAccount,
    isActiveBackend, mheAdminAuthorized, mheAdminLimiter, backendRole
}) => {
    let started = false;
    let report = null;
    app.post('/api/admin/temporary-signup-check', mheAdminLimiter, async (req, res) => {
        res.set('Cache-Control', 'no-store');
        if (!process.env.ADMIN_PASSWORD || !backendRole) return res.sendStatus(403);
        if (!mheAdminAuthorized(req, res)) return;
        if (req.body.run !== true || started) return res.json({ backendRole, started, report });
        if (Date.now() > Date.parse('2027-01-02T21:34:00Z') || !await isActiveBackend()) return res.sendStatus(409);
        if (started) return res.json({ backendRole, started, report });
        started = true;
        const prefix = 'tmp_signup_' + crypto.randomUUID().replaceAll('-', '') + '_';
        const key = crypto.randomBytes(32);
        const models = [];
        const result = { stages: [], cleaned: false };
        try {
            for (const base of [User, GoogleLoginWindow, AnalyticsEvent, TrafficLog]) {
                const name = prefix + base.modelName;
                const model = mongoose.model(name, base.schema.clone(), name);
                models.push(model);
                await model.init();
            }
            const [users, windows, events, traffic] = models;
            const signup = async () => {
                const start = performance.now();
                const id = crypto.randomUUID();
                const email = id + '@example.invalid';
                await traffic.create({ endpoint: '/api/auth/google', method: 'POST' });
                const slot = await admitGoogleAccount(windows.collection, key, '192.0.2.1', id);
                if (!slot.allowed) throw new Error('quota');
                const { value: user, lastErrorObject } = await users.findOneAndUpdate(
                    { email }, { $setOnInsert: { name: 'Simulated Student', picture: '' }, $set: { lastActive: new Date() } },
                    { upsert: true, returnDocument: 'after', includeResultMetadata: true });
                if (!user || lastErrorObject.updatedExisting) throw new Error('insert');
                await events.create({ userEmail: email, eventType: 'auth', eventName: 'new_signup' });
                const token = jwt.sign({ id: user._id, email, name: user.name }, key, { expiresIn: '60d' });
                JSON.stringify({ user: user.toObject(), token });
                return Math.round(performance.now() - start);
            };
            for (const n of [1, 3, 5, 10]) {
                if (!await isActiveBackend()) break;
                const start = performance.now();
                const outcomes = await Promise.allSettled(Array.from({ length: n }, signup));
                const ms = outcomes.filter(o => o.status === 'fulfilled').map(o => o.value).sort((a,b) => a-b);
                result.stages.push({ n, ms, batch: Math.round(performance.now() - start) });
                if (ms.length !== n || ms.at(-1) >= 3000 || n === 10) break;
                await wait(2000);
            }
            result.counts = await Promise.all(models.map(m => m.countDocuments()));
        } catch (e) {
            result.error = e.name;
        } finally {
            key.fill(0);
            for (const m of models) {
                if (!m.collection.name.startsWith(prefix)) throw Error('Unexpected test collection');
                await m.collection.drop().catch(e => { if (e.code !== 26) result.cleanupFailed = true; });
                mongoose.deleteModel(m.modelName);
            }
            result.cleaned = !result.cleanupFailed;
            report = result;
        }
        res.json({ backendRole, started, report });
    });
};
