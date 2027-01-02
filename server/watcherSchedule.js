// The two Render processes share one schedule. Only the serving backend runs it.
function createWatcherSchedule({ store, isActive, run, defaultEnabled, intervalMs, now = Date.now }) {
    const key = { _id: 'assignmentWatcher' };
    const initial = enabled => ({ enabled, nextRunAt: enabled ? new Date(now() + 90000) : null });

    async function read() {
        const db = store();
        const saved = await db.findOne(key);
        if (saved) return saved;
        return db.findOneAndUpdate(key, { $setOnInsert: initial(defaultEnabled) },
            { upsert: true, returnDocument: 'after', includeResultMetadata: false });
    }

    async function setEnabled(enabled) {
        if (typeof enabled !== 'boolean') throw new TypeError('Expected a boolean');
        // Replaying an admin request must not postpone the next check.
        return store().findOneAndUpdate(key, [{ $set: {
            enabled,
            nextRunAt: enabled ? { $ifNull: ['$nextRunAt', initial(true).nextRunAt] } : null
        } }], { upsert: true, returnDocument: 'after', includeResultMetadata: false });
    }

    async function tick() {
        if (!await isActive()) return;
        const { enabled, nextRunAt } = await read();
        if (!enabled || nextRunAt > now()) return;

        // Claim this occurrence atomically. If the process disappears, the next
        // interval remains scheduled for the replacement backend.
        const claimedUntil = new Date(now() + intervalMs);
        const claim = await store().updateOne({ ...key, enabled: true, nextRunAt },
            { $set: { nextRunAt: claimedUntil } });
        if (!claim.modifiedCount) return;

        const outcome = await run();
        const delay = outcome === 'busy' ? 300000 : outcome === 'failed' ? 600000 : intervalMs;
        // A stop or restart during the scrape supersedes its retry schedule.
        await store().updateOne({ ...key, enabled: true, nextRunAt: claimedUntil },
            { $set: { nextRunAt: new Date(now() + delay) } });
    }

    return { read, setEnabled, tick };
}

module.exports = { createWatcherSchedule };
