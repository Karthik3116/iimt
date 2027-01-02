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
            const signup = async (ip) => {
                const start = performance.now();
                const id = crypto.randomUUID();
                const email = id + '@example.invalid';
                await traffic.create({ endpoint: '/api/auth/google', method: 'POST' });
                const slot = await admitGoogleAccount(windows.collection, key, ip, id);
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
            for (const n of [25, 50, 100, 200]) {
                const before = performance.now();
                if (res.destroyed || !await isActiveBackend() || performance.now() - before >= 3000) {
                    result.stop = 'preflight';
                    break;
                }
                // Each stage represents a fresh campus network, shared by everyone in that batch.
                const start = performance.now();
                const jobs = Array.from({ length: n }, () => signup('192.0.2.' + n));
                const health = wait(400).then(async () => {
                    const check = performance.now();
                    const active = await isActiveBackend();
                    return {active, readMs: Math.round(performance.now() - check), lagMs: Math.round(check-start-400)};
                }).catch(() => ({active:false}));
                const outcomes = await Promise.allSettled(jobs);
                const ms = outcomes.filter(o => o.status === 'fulfilled').map(o => o.value).sort((a,b) => a-b);
                const batch = Math.round(performance.now() - start);
                const probe = await health;
                const median = ms.length ? (ms[Math.floor((ms.length-1)/2)]+ms[Math.floor(ms.length/2)])/2 : null;
                result.stages.push({ n, success:ms.length, median, p95:ms[Math.ceil(ms.length*.95)-1], max:ms.at(-1), batch, probe });
                if (ms.length !== n) result.stop = 'signup failure';
                else if (batch >= 3000) result.stop = 'latency';
                else if (!probe.active || probe.readMs >= 3000 || probe.lagMs > 500) result.stop = 'health';
                if (result.stop || n === 200) break;
                await wait(8000);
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
