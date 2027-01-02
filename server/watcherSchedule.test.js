const test = require('node:test');
const assert = require('node:assert/strict');
const { createWatcherSchedule } = require('./watcherSchedule');

function fixture() {
    let saved;
    let now = 0;
    let runs = 0;
    const db = {
        async findOne() { return saved; },
        async findOneAndUpdate(key, update) {
            if (update.$setOnInsert) return saved ??= { ...key, ...update.$setOnInsert };
            const { enabled, nextRunAt } = update[0].$set;
            return saved = { ...key, enabled, nextRunAt: enabled ? saved?.nextRunAt ?? nextRunAt.$ifNull[1] : null };
        },
        async updateOne(filter, update) {
            if (Object.keys(filter).some(k => saved[k] !== filter[k])) return { modifiedCount: 0 };
            saved = { ...saved, ...update.$set };
            return { modifiedCount: 1 };
        }
    };
    return {
        backend: options => createWatcherSchedule({
            store: () => db, defaultEnabled: true, intervalMs: 1800000,
            now: () => now, isActive: async () => true,
            run: async () => { runs++; return 'ok'; }, ...options
        }),
        advance(ms) { now += ms; },
        runs: () => runs
    };
}

test('saved stop and start survive restart, failover and repeated requests', async () => {
    const f = fixture();
    const primary = f.backend();
    assert.equal((await primary.read()).enabled, true);
    await primary.setEnabled(false);
    f.advance(3600000);
    const secondary = f.backend();
    await secondary.tick();
    assert.equal(f.runs(), 0);
    assert.equal((await secondary.read()).nextRunAt, null);
    const started = await secondary.setEnabled(true);
    f.advance(89000);
    assert.deepEqual(await secondary.setEnabled(true), started);
    await secondary.tick();
    assert.equal(f.runs(), 0);
    f.advance(1000);
    await f.backend({ isActive: async () => false }).tick();
    assert.equal(f.runs(), 0);
    await Promise.all([secondary.tick(), f.backend({ defaultEnabled: false }).tick()]);
    assert.equal(f.runs(), 1);
    assert.equal(+(await secondary.read()).nextRunAt, 5490000);
});

test('stopping during an active check prevents retries', async () => {
    const f = fixture();
    const admin = f.backend();
    const worker = f.backend({ run: async () => {
        await admin.setEnabled(false);
        return 'failed';
    } });
    await worker.read();
    f.advance(90000);
    await worker.tick();
    assert.equal((await worker.read()).nextRunAt, null);
    assert.equal((await worker.read()).enabled, false);
});

test('an initially disabled schedule requires a boolean start and retains failure backoff', async () => {
    const f = fixture();
    const worker = f.backend({ defaultEnabled: false, run: async () => 'failed' });
    assert.equal((await worker.read()).enabled, false);
    await assert.rejects(worker.setEnabled('true'), TypeError);
    await worker.setEnabled(true);
    f.advance(90000);
    await worker.tick();
    assert.equal(+(await worker.read()).nextRunAt, 690000);
});
