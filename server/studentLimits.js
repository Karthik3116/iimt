const { createHmac } = require('node:crypto');
const { rateLimit, ipKeyGenerator, MemoryStore } = require('express-rate-limit');
const jwt = require('jsonwebtoken');

const HOUR = 60 * 60 * 1000;
const ACCOUNT_LIMIT = 200;

function apiLimits(secret) {
    const options = { windowMs: 15 * 60 * 1000, max: 150, standardHeaders: true, legacyHeaders: false };
    const perIp = rateLimit({
        ...options,
        message: { source: 'rate-limit', error: 'Too many requests from this IP. Try again later.' }
    });
    const perStudent = rateLimit({
        ...options,
        keyGenerator: req => req.user.id,
        message: { source: 'rate-limit', error: 'Too many requests from your account. Try again later.' }
    });

    // Only rejected Google credentials count against the failed-attempt limit.
    // Counting requests in flight would block a simultaneous campus sign-in.
    const failures = new MemoryStore();
    failures.init({ windowMs: HOUR });
    return async (req, res, next) => {
        if (req.method === 'POST' && /^\/auth\/google\/?$/i.test(req.path)) {
            const ip = ipKeyGenerator(req.ip, 128);
            const entry = await failures.get(ip);
            if (entry?.totalHits >= 100 && entry.resetTime > new Date()) {
                res.set('Retry-After', String(Math.ceil((entry.resetTime - Date.now()) / 1000)));
                return res.status(429).json({ error: 'Too many failed Google sign-ins from this network. Try again later.' });
            }
            res.once('finish', () => {
                if (res.statusCode === 401 || res.statusCode === 403) failures.increment(ip);
            });
            return next();
        }

        const auth = req.headers.authorization;
        if (auth?.startsWith('Bearer ') && !/^\/admin(\/|$)/i.test(req.path)) {
            try {
                const session = jwt.verify(auth.slice(7), secret);
                if (typeof session.id === 'string' && session.id) req.user = session;
            } catch {
                // Unverified requests retain the IP limit and cannot pick a student quota.
            }
        }
        return req.user ? perStudent(req, res, next) : perIp(req, res, next);
    };
}

// One atomic update per verified sign-in, shared by both Render backends.
// Remove expired entries and this student's old slot before appending. At
// capacity only a returning account can fit in the first 200 entries.
async function admitGoogleAccount(collection, secret, ip, googleId) {
    const hash = value => createHmac('sha256', secret).update(value).digest('hex');
    const network = hash('ip:' + ipKeyGenerator(ip, 128));
    const account = hash('google:' + googleId);
    const activeOthers = {
        $filter: {
            input: { $ifNull: ['$accounts', []] },
            as: 'entry',
            cond: { $and: [
                { $gt: ['$$entry.until', '$$NOW'] },
                { $ne: ['$$entry.key', account] }
            ] }
        }
    };
    const entry = { key: account, until: { $add: ['$$NOW', HOUR] } };
    return collection.findOneAndUpdate({ _id: network }, [
        { $set: { accounts: { $slice: [{ $concatArrays: [activeOthers, [entry]] }, ACCOUNT_LIMIT] } } },
        { $set: { expiresAt: { $max: '$accounts.until' } } }
    ], {
        upsert: true, returnDocument: 'after', includeResultMetadata: false,
        projection: {
            _id: 0,
            allowed: { $in: [account, '$accounts.key'] },
            nextExpiry: { $min: '$accounts.until' }
        }
    });
}

module.exports = { apiLimits, admitGoogleAccount };
