require("dotenv").config();
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const { createOltRelay } = require('./oltRelay');
const ExcelJS = require('exceljs');
const mongoose = require('mongoose');
const { OAuth2Client } = require('google-auth-library');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { chromium } = require('playwright');

// Security middlewares
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const mongoSanitize = require('express-mongo-sanitize');
const xss = require('xss-clean');

const app = express();

// --- SECURITY MIDDLEWARE ---

app.set('trust proxy', 1);

app.use(helmet());
app.use(cors({
    origin: process.env.FRONTEND_URL || '*',
    methods: ['GET', 'POST'],
    credentials: true
}));
app.use(express.json({ limit: '15kb' }));
app.use(express.urlencoded({ extended: true, limit: '15kb' }));

app.use((req, res, next) => {
    Object.defineProperty(req, 'query', {
        configurable: true,
        enumerable: true,
        writable: true,
        value: req.query
    });
    next();
});

app.use(mongoSanitize());

// Skip xss-clean on routes that carry raw passwords so characters like < or > are not mutated
const PASSWORD_ROUTES = new Set([
    '/api/user/olt-credentials',
    '/api/assignments/fetch',
    '/api/admin/data',
    '/api/admin/routing-status',
    '/api/admin/user-details',
    '/api/admin/insights',
    '/api/admin/mhe-watch/status',
    '/api/admin/mhe-watch/test-mail',
    '/api/admin/mhe-watch/run'
]);
const xssMiddleware = xss();
app.use((req, res, next) => {
    if (PASSWORD_ROUTES.has(req.path)) return next();
    return xssMiddleware(req, res, next);
});

const globalLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 150,
    message: { error: "Too many requests from this IP, please try again after 15 minutes." },
    standardHeaders: true,
    legacyHeaders: false,
});
app.use('/api', globalLimiter);

const strictLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    max: 15,
    message: { error: "Too many authorization attempts from this IP, please try again after an hour." }
});

// --- 1. MONGODB CONNECTION, ROUTING & SCHEMAS ---
const MONGO_URI = process.env.MONGO_URI;
const backendUrls = {
    primary: (process.env.PRIMARY_API_URL || 'https://iimt-7iy6.onrender.com').replace(/\/+$/, ''),
    secondary: (process.env.SECONDARY_API_URL || 'https://iimt-yfro.onrender.com').replace(/\/+$/, '')
};

const backendRole = (
    process.env.BACKEND_ROLE ||
    Object.keys(backendUrls).find(
        name => backendUrls[name] === process.env.RENDER_EXTERNAL_URL?.replace(/\/+$/, '')
    ) ||
    ''
).toLowerCase() || undefined;

const routingStore = () => mongoose.connection.db.collection('backendRouting');
const routeKey = { _id: 'active' };

// Initialize OLT relay right after routingStore so it is always ready for health/admin routes
const oltRelay = createOltRelay({ routingStore });

function getDockerUrls() {
    return {
        primary: (
            oltRelay?.urls?.primary ||
            process.env.PRIMARY_DOCKER_URL ||
            process.env.OLT_RELAY_PRIMARY_URL ||
            process.env.OLT_RELAY_URL ||
            ''
        ).replace(/\/+$/, ''),
        secondary: (
            oltRelay?.urls?.secondary ||
            process.env.SECONDARY_DOCKER_URL ||
            process.env.OLT_RELAY_SECONDARY_URL ||
            process.env.OLT_RELAY_BACKUP_URL ||
            ''
        ).replace(/\/+$/, '')
    };
}

function normalizeRole(val, urlsMap = {}) {
    if (!val) return null;
    const raw = typeof val === 'object' ? (val.active || val.role || val.name || val.url || '') : val;
    const str = String(raw).trim().toLowerCase().replace(/\/+$/, '');
    if (str === 'primary' || str === 'secondary') return str;
    for (const role of ['primary', 'secondary']) {
        const candidate = (urlsMap[role] || '').trim().toLowerCase().replace(/\/+$/, '');
        if (candidate && (str === candidate || str.includes(candidate))) return role;
    }
    return null;
}

function detectServingInstance(req) {
    if (backendRole === 'primary' || backendRole === 'secondary') return backendRole;
    const reqHost = String(req?.get?.('host') || '').toLowerCase();
    for (const role of ['primary', 'secondary']) {
        try {
            if (reqHost && new URL(backendUrls[role]).host.toLowerCase() === reqHost) return role;
        } catch { /* ignore invalid url */ }
    }
    return 'standalone';
}

async function probeEndpoint(url, { expectReadyJson = false, timeoutMs = 4500 } = {}) {
    if (!url || !/^https?:\/\//i.test(url)) {
        return {
            url: url || null,
            reachable: null,
            suspended: false,
            httpStatus: null,
            latencyMs: null,
            error: 'URL not configured'
        };
    }
    const cleanUrl = url.replace(/\/+$/, '');
    const targetUrl = expectReadyJson ? `${cleanUrl}/health/ready` : `${cleanUrl}/health`;
    const t0 = Date.now();
    try {
        const res = await fetch(targetUrl, {
            signal: AbortSignal.timeout(timeoutMs),
            redirect: 'follow'
        });
        const latencyMs = Date.now() - t0;
        const text = await res.text();
        const suspended = /service has been suspended/i.test(text);

        if (suspended) {
            return {
                url: cleanUrl,
                reachable: false,
                suspended: true,
                httpStatus: res.status,
                latencyMs,
                error: 'This service has been suspended.'
            };
        }

        if (expectReadyJson) {
            let json = null;
            try { json = JSON.parse(text); } catch { /* non-JSON body */ }
            const ok = res.ok && json?.ready === true;
            return {
                url: cleanUrl,
                reachable: ok,
                suspended: false,
                httpStatus: res.status,
                latencyMs,
                reportedActive: json?.active || null,
                reportedOltRelay: json?.oltRelay || null,
                error: ok ? null : `Unhealthy response (HTTP ${res.status})`
            };
        }

        // Fallback to '/' for Docker relays that do not expose '/health'
        if (res.status === 404) {
            const t1 = Date.now();
            const rootRes = await fetch(`${cleanUrl}/`, {
                signal: AbortSignal.timeout(timeoutMs),
                redirect: 'follow'
            });
            const rootLatency = Date.now() - t1;
            const rootText = await rootRes.text();
            const rootSuspended = /service has been suspended/i.test(rootText);
            return {
                url: cleanUrl,
                reachable: rootRes.ok && !rootSuspended,
                suspended: rootSuspended,
                httpStatus: rootRes.status,
                latencyMs: rootLatency,
                error: rootSuspended
                    ? 'This service has been suspended.'
                    : (rootRes.ok ? null : `HTTP ${rootRes.status}`)
            };
        }

        return {
            url: cleanUrl,
            reachable: res.ok,
            suspended: false,
            httpStatus: res.status,
            latencyMs,
            error: res.ok ? null : `HTTP ${res.status}`
        };
    } catch (err) {
        return {
            url: cleanUrl,
            reachable: false,
            suspended: false,
            httpStatus: null,
            latencyMs: Date.now() - t0,
            error: err.name === 'TimeoutError' ? 'Timed out' : (err.message || 'Unreachable')
        };
    }
}

app.get('/health/ready', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        if (mongoose.connection.readyState !== 1) throw new Error('Disconnected');
        const route = await routingStore().findOne(routeKey);
        res.json({
            ready: true,
            active: route?.active ?? 'primary',
            role: detectServingInstance(req),
            oltRelay: oltRelay.active
        });
    } catch {
        res.status(503).json({ ready: false });
    }
});

// Only the live standby can promote itself. The caller cannot choose a
// destination or supply a URL. Coalesce reports and check the peer ourselves.
let takeover;
async function verifyTakeover(roleOverride) {
    const role = roleOverride || backendRole;
    if (role !== 'primary' && role !== 'secondary') return 'primary';

    const db = routingStore();
    const peer = role === 'primary' ? 'secondary' : 'primary';
    const route = await db.findOne(routeKey);
    if ((route?.active ?? 'primary') !== peer) return role;
    if (route?.checkAfter && route.checkAfter > new Date()) return peer;

    try {
        const response = await fetch(backendUrls[peer] + '/health/ready', {
            signal: AbortSignal.timeout(8000),
            redirect: 'error'
        });
        if (response.ok) {
            const json = await response.json().catch(() => null);
            if (json?.ready === true) return peer;
        }
    } catch { /* Peer unreachable. */ }

    if (!route) {
        await db.updateOne(routeKey, { $setOnInsert: { active: 'primary', revision: 0 } }, { upsert: true });
    }

    const revFilter = route && route.revision !== undefined
        ? { revision: route.revision }
        : { $or: [{ revision: { $exists: false } }, { revision: 0 }] };

    const result = await db.updateOne({
        ...routeKey,
        active: peer,
        ...revFilter,
        $or: [{ checkAfter: { $exists: false } }, { checkAfter: { $lte: new Date() } }]
    }, {
        $set: { active: role, switchedAt: new Date(), checking: false, checkAfter: new Date(Date.now() + 10000) },
        $inc: { revision: 1 }
    });
    return result.modifiedCount ? role : ((await db.findOne(routeKey))?.active ?? role);
}

app.post('/health/takeover', rateLimit({ windowMs: 60000, max: 10 }), async (req, res) => {
    const role = detectServingInstance(req);
    if (!Object.hasOwn(backendUrls, role) || mongoose.connection.readyState !== 1) {
        return res.sendStatus(503);
    }
    takeover ??= verifyTakeover(role).finally(() => { takeover = undefined; });
    res.json({ active: await takeover });
});

async function isActiveBackend() {
    if (!backendRole) return true; // standalone development
    await mongoose.connection.asPromise();
    const route = await routingStore().findOne(routeKey);
    return backendRole === (route?.active ?? 'primary');
}

console.log("Trying to connect with the DB...");
mongoose.connect(MONGO_URI)
    .then(() => console.log('Connected to MongoDB'))
    .catch((err) => console.error('MongoDB connection error:', err));

const ALL_SECTIONS = ['A', 'B', 'C', 'D', 'E', 'F', 'G'];

const userSchema = new mongoose.Schema({
    name: String,
    email: { type: String, unique: true, required: true },
    picture: String,
    defaultSection: { type: String, enum: ALL_SECTIONS, default: 'A' },
    defaultTerm: { type: String, enum: ['Term-I', 'Term-II'], default: 'Term-II' },
    lastActive: { type: Date, default: Date.now },
    createdAt: { type: Date, default: Date.now },
    oltUsername: { type: String, default: '' },
    oltPassword: { type: String, default: '' }
});
const User = mongoose.model('User', userSchema);

const feedbackSchema = new mongoose.Schema({
    userEmail: String,
    userName: String,
    message: { type: String, maxlength: 1000 },
    createdAt: { type: Date, default: Date.now }
});
const Feedback = mongoose.model('Feedback', feedbackSchema);

const todoSchema = new mongoose.Schema({
    userEmail: { type: String, required: true, index: true },
    date: { type: String, required: true },
    section: { type: String, required: true },
    subject: { type: String, required: true },
    tasks: [{
        id: String,
        text: String,
        isCompleted: Boolean
    }]
});
todoSchema.index({ userEmail: 1, date: 1, section: 1, subject: 1 }, { unique: true });
const Todo = mongoose.model('Todo', todoSchema);

// --- ANALYTICS & TRAFFIC SCHEMAS ---
const trafficLogSchema = new mongoose.Schema({
    endpoint: String,
    method: String,
    timestamp: { type: Date, default: Date.now, expires: '30d' }
});
const TrafficLog = mongoose.model('TrafficLog', trafficLogSchema);

const analyticsEventSchema = new mongoose.Schema({
    userEmail: String,
    eventType: String,
    eventName: String,
    metadata: mongoose.Schema.Types.Mixed,
    timestamp: { type: Date, default: Date.now, expires: '90d' }
});
const AnalyticsEvent = mongoose.model('AnalyticsEvent', analyticsEventSchema);

// --- MHE WATCHER SNAPSHOT SCHEMA ---
const mheSnapshotSchema = new mongoose.Schema({
    key: { type: String, required: true, unique: true },
    hash: { type: String, default: '' },
    data: { type: mongoose.Schema.Types.Mixed, default: [] },
    notifiedRecipients: { type: [String], default: [] },
    passedNotified: { type: [String], default: [] },
    passedInit: { type: Boolean, default: false },
    updatedAt: { type: Date, default: Date.now }
});
const MheSnapshot = mongoose.model('MheSnapshot', mheSnapshotSchema);

// --- MHE WATCHER HISTORY ---
const mheHistorySchema = new mongoose.Schema({
    key: { type: String, required: true, index: true },
    hash: String,
    data: { type: mongoose.Schema.Types.Mixed, default: [] },
    diff: { type: mongoose.Schema.Types.Mixed, default: null },
    emailSent: { type: Boolean, default: false },
    kind: { type: String, default: 'change' },
    createdAt: { type: Date, default: Date.now, expires: '180d' }
});
const MheStateHistory = mongoose.model('MheStateHistory', mheHistorySchema);

// --- ENCRYPTION LOGIC FOR CREDENTIALS ---
const ALGORITHM = 'aes-256-cbc';

const CANDIDATE_SECRETS = [
    process.env.JWT_SECRET || 'iimtrichy_fallback_secret',
    'iimtrichy_fallback_secret',
].filter((v, i, arr) => v && arr.indexOf(v) === i);

const CANDIDATE_KEYS = CANDIDATE_SECRETS.map(secret => crypto.scryptSync(secret, 'salt', 32));
const ENCRYPTION_KEY = CANDIDATE_KEYS[0];

function encryptText(text) {
    if (!text) return '';
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv(ALGORITHM, ENCRYPTION_KEY, iv);
    let encrypted = cipher.update(text, 'utf8', 'hex');
    encrypted += cipher.final('hex');
    return `${iv.toString('hex')}:${encrypted}`;
}

function decryptWithKey(text, key) {
    const parts = text.split(':');
    if (parts.length !== 2) throw new Error('Malformed ciphertext');
    const iv = Buffer.from(parts[0], 'hex');
    const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
    let decrypted = decipher.update(parts[1], 'hex', 'utf8');
    decrypted += decipher.final('utf8');
    return decrypted;
}

function decryptTextDetailed(text) {
    if (!text) return { plaintext: '', migrated: false };
    let lastErr = null;
    for (let i = 0; i < CANDIDATE_KEYS.length; i++) {
        try {
            const plaintext = decryptWithKey(text, CANDIDATE_KEYS[i]);
            return { plaintext, migrated: i > 0 };
        } catch (err) {
            lastErr = err;
        }
    }
    throw lastErr || new Error('Unable to decrypt with any known key');
}

function decryptText(text) {
    try {
        return decryptTextDetailed(text).plaintext;
    } catch (err) {
        return '';
    }
}

function parseProxyConfig(proxyUrl) {
    if (!proxyUrl) return undefined;
    try {
        const u = new URL(proxyUrl);
        const cfg = { server: `${u.protocol}//${u.hostname}${u.port ? ':' + u.port : ''}` };
        if (u.username) cfg.username = decodeURIComponent(u.username);
        if (u.password) cfg.password = decodeURIComponent(u.password);
        return cfg;
    } catch (e) {
        return { server: proxyUrl };
    }
}

// --- 2. GOOGLE AUTH SETUP ---
const GOOGLE_CLIENT_ID = '22723173918-29qq25jdlpd7kmoeuk8682p0if6vm4gb.apps.googleusercontent.com';
const client = new OAuth2Client(GOOGLE_CLIENT_ID);
const JWT_SECRET = process.env.JWT_SECRET || 'fallback_secret_do_not_use_in_prod';

// --- AUTHENTICATION & TRAFFIC MIDDLEWARE ---
app.use((req, res, next) => {
    if (req.path.startsWith('/api') && !req.path.includes('/admin') && !req.path.includes('/analytics') && !req.path.includes('/attendance/progress')) {
        TrafficLog.create({ endpoint: req.path, method: req.method }).catch(() => {});
    }
    next();
});

const authenticateUser = (req, res, next) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return res.status(401).json({ error: 'Unauthorized Access.' });
    }
    const token = authHeader.split(' ')[1];
    try {
        const decoded = jwt.verify(token, JWT_SECRET);
        req.user = decoded;
        User.findByIdAndUpdate(decoded.id, { lastActive: new Date() }).catch(() => {});
        next();
    } catch (error) {
        return res.status(401).json({ error: 'Unauthorized: Invalid or expired token.' });
    }
};

// --- 3. AUTHENTICATION & CORE ROUTES ---
app.get("/", async (req, res) => {
    return res.json("Backend is running blazingly fast 🚀");
});

app.post('/api/auth/google', strictLimiter, async (req, res) => {
    const { token } = req.body;
    try {
        const ticket = await client.verifyIdToken({
            idToken: token,
            audience: GOOGLE_CLIENT_ID,
        });
        const payload = ticket.getPayload();
        const { email, name, picture } = payload;

        if (!email.endsWith('@iimtrichy.ac.in')) {
            return res.status(403).json({ error: 'Access denied. Please use your @iimtrichy.ac.in email.' });
        }

        let user = await User.findOne({ email });
        if (!user) {
            user = new User({ name, email, picture, lastActive: new Date() });
            await user.save();
            console.log(`New user registered: ${email}`);
            AnalyticsEvent.create({ userEmail: email, eventType: 'auth', eventName: 'new_signup' }).catch(() => {});
        } else {
            user.lastActive = new Date();
            await user.save();
            AnalyticsEvent.create({ userEmail: email, eventType: 'auth', eventName: 'app_opened' }).catch(() => {});
        }

        const sessionToken = jwt.sign(
            { id: user._id, email: user.email, name: user.name },
            JWT_SECRET,
            { expiresIn: '60d' }
        );

        const userObj = user.toObject();
        userObj.hasOltCreds = !!(userObj.oltUsername && userObj.oltPassword);
        delete userObj.oltPassword;

        res.json({ message: 'Login successful', user: userObj, token: sessionToken });
    } catch (error) {
        console.error('Auth Error:', error);
        res.status(401).json({ error: 'Invalid or expired Google token' });
    }
});

app.get('/api/user/me', authenticateUser, async (req, res) => {
    try {
        const user = await User.findById(req.user.id).select('-__v');
        if (!user) return res.status(404).json({ error: 'User not found.' });

        const userObj = user.toObject();
        userObj.hasOltCreds = !!(userObj.oltUsername && userObj.oltPassword);
        delete userObj.oltPassword;

        res.json({ user: userObj });
    } catch (error) {
        res.status(500).json({ error: 'Server error fetching profile.' });
    }
});

app.post('/api/user/section', authenticateUser, async (req, res) => {
    const { section } = req.body;
    if (!section || !ALL_SECTIONS.includes(String(section).toUpperCase())) {
        return res.status(400).json({ error: 'Invalid section.' });
    }
    try {
        const user = await User.findByIdAndUpdate(
            req.user.id,
            { defaultSection: String(section).toUpperCase() },
            { returnDocument: 'after' }
        ).select('-__v');
        res.json({ success: true, user });
    } catch (error) {
        res.status(500).json({ error: 'Server error saving section preference.' });
    }
});

app.post('/api/user/term', authenticateUser, async (req, res) => {
    const { term } = req.body;
    if (!term || !['Term-I', 'Term-II'].includes(term)) {
        return res.status(400).json({ error: 'Invalid term.' });
    }
    try {
        const user = await User.findByIdAndUpdate(
            req.user.id,
            { defaultTerm: term },
            { returnDocument: 'after' }
        ).select('-__v');
        res.json({ success: true, user });
    } catch (error) {
        res.status(500).json({ error: 'Server error saving term preference.' });
    }
});

app.post('/api/user/olt-credentials', authenticateUser, async (req, res) => {
    try {
        const { username, password } = req.body;
        await User.findByIdAndUpdate(req.user.id, {
            oltUsername: String(username || '').trim(),
            oltPassword: encryptText(String(password || ''))
        });
        AnalyticsEvent.create({ userEmail: req.user.email, eventType: 'action', eventName: 'save_olt_creds' }).catch(() => {});
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ error: 'Failed to save credentials' });
    }
});

app.post('/api/feedback', authenticateUser, async (req, res) => {
    const { message } = req.body;
    const email = req.user.email;
    const name = req.user.name;

    if (!message) return res.status(400).json({ error: "Missing required fields" });
    if (message.length > 1000) return res.status(400).json({ error: "Message too long." });

    try {
        const newFeedback = new Feedback({ userEmail: email, userName: name, message });
        await newFeedback.save();
        AnalyticsEvent.create({ userEmail: email, eventType: 'action', eventName: 'submit_feedback' }).catch(() => {});
        res.json({ success: true, message: "Feedback submitted successfully." });
    } catch (error) {
        console.error("Feedback Error:", error);
        res.status(500).json({ error: "Server error saving feedback." });
    }
});

app.post('/api/analytics', authenticateUser, async (req, res) => {
    const { eventType, eventName, metadata } = req.body;
    try {
        await AnalyticsEvent.create({
            userEmail: req.user.email,
            eventType: eventType || 'interaction',
            eventName: eventName || 'unknown',
            metadata: metadata || {}
        });
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ error: 'Failed to log event' });
    }
});

const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';
const adminRoutingLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 120,
    message: { error: "Too many routing status requests, please try again shortly." }
});

app.post('/api/admin/data', strictLimiter, async (req, res) => {
    const { password } = req.body;
    if (password !== ADMIN_PASSWORD) {
        return res.status(401).json({ error: "Unauthorized. Incorrect password." });
    }
    try {
        const feedbacks = await Feedback.find().sort({ createdAt: -1 });
        const users = await User.find().sort({ lastActive: -1 }).select('-__v -oltPassword');

        const oltUsersCount = await User.countDocuments({ oltUsername: { $exists: true, $ne: '' } });

        const dauData = await AnalyticsEvent.aggregate([
            { $match: { timestamp: { $gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) } } },
            { $group: { _id: { $dateToString: { format: "%Y-%m-%d", date: "$timestamp" } }, uniqueUsers: { $addToSet: "$userEmail" } } },
            { $project: { date: "$_id", count: { $size: "$uniqueUsers" } } },
            { $sort: { date: 1 } }
        ]);

        const trafficData = await TrafficLog.aggregate([
            { $match: { timestamp: { $gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) } } },
            { $group: { _id: { $dateToString: { format: "%Y-%m-%d", date: "$timestamp" } }, hits: { $sum: 1 } } },
            { $project: { date: "$_id", hits: 1 } },
            { $sort: { date: 1 } }
        ]);

        const featureUsage = await AnalyticsEvent.aggregate([
            { $match: { eventType: 'tab_click' } },
            { $group: { _id: "$eventName", clicks: { $sum: 1 } } },
            { $sort: { clicks: -1 } }
        ]);

        const interactions = await AnalyticsEvent.aggregate([
            { $match: { eventType: 'button_click' } },
            { $group: { _id: "$eventName", count: { $sum: 1 } } },
            { $sort: { count: -1 } },
            { $limit: 10 }
        ]);

        res.json({
            success: true,
            feedbacks,
            users,
            analytics: {
                dau: dauData,
                traffic: trafficData,
                features: featureUsage,
                interactions,
                oltUsersCount
            }
        });
    } catch (error) {
        console.error("Admin Error:", error);
        res.status(500).json({ error: "Server error fetching admin data." });
    }
});

// Live architecture routing status for Admin Control Room
app.post('/api/admin/routing-status', adminRoutingLimiter, async (req, res) => {
    try {
        if (!req.body?.password || req.body.password !== ADMIN_PASSWORD) {
            return res.status(401).json({ error: 'Invalid admin password' });
        }

        const mongoConnected = mongoose.connection.readyState === 1;
        const servingInstance = detectServingInstance(req);
        const dockerUrls = getDockerUrls();

        // 1. Read persisted routing docs from MongoDB backendRouting collection
        const allRoutingDocs = mongoConnected
            ? await routingStore().find({}).toArray().catch(() => [])
            : [];
        const backendRouteDoc = allRoutingDocs.find(d => d._id === 'active') || null;
        const relayRouteDoc = allRoutingDocs.find(d => d._id !== 'active' && (d.active || d.relay || d.activeRelay)) || null;

        // 2. Live-probe both Render backends + run oltRelay.ping() + probe Docker URLs in parallel
        const selfHealth = (role) => ({
            url: backendUrls[role],
            reachable: mongoConnected,
            suspended: false,
            httpStatus: mongoConnected ? 200 : 503,
            latencyMs: 0,
            self: true,
            error: mongoConnected ? null : 'MongoDB disconnected'
        });

        const primaryBackendPromise = servingInstance === 'primary'
            ? Promise.resolve(selfHealth('primary'))
            : probeEndpoint(backendUrls.primary, { expectReadyJson: true });

        const secondaryBackendPromise = servingInstance === 'secondary'
            ? Promise.resolve(selfHealth('secondary'))
            : probeEndpoint(backendUrls.secondary, { expectReadyJson: true });

        const dockerPingPromise = (async () => {
            if (typeof oltRelay?.ping !== 'function') {
                return { reachable: null, latencyMs: null, result: null, error: 'oltRelay.ping unavailable' };
            }
            const t0 = Date.now();
            try {
                const result = await oltRelay.ping();
                return { reachable: true, latencyMs: Date.now() - t0, result, error: null };
            } catch (err) {
                return { reachable: false, latencyMs: Date.now() - t0, result: null, error: err.message || 'Docker relay unreachable' };
            }
        })();

        const primaryDockerPromise = dockerUrls.primary
            ? probeEndpoint(dockerUrls.primary, { expectReadyJson: false })
            : Promise.resolve(null);
        const secondaryDockerPromise = dockerUrls.secondary
            ? probeEndpoint(dockerUrls.secondary, { expectReadyJson: false })
            : Promise.resolve(null);

        const [
            primaryBackendHealth,
            secondaryBackendHealth,
            dockerPing,
            primaryDockerProbe,
            secondaryDockerProbe
        ] = await Promise.all([
            primaryBackendPromise,
            secondaryBackendPromise,
            dockerPingPromise,
            primaryDockerPromise,
            secondaryDockerPromise
        ]);

        // 3. Reconcile activeBackend & auto-heal MongoDB if the stored active backend is down/suspended
        let storedActiveBackend = normalizeRole(backendRouteDoc?.active, backendUrls) || 'primary';
        let activeBackend = storedActiveBackend;

        const storedPeerDown =
            (storedActiveBackend === 'primary' && primaryBackendHealth.reachable === false) ||
            (storedActiveBackend === 'secondary' && secondaryBackendHealth.reachable === false);

        if (storedPeerDown && (servingInstance === 'primary' || servingInstance === 'secondary') && servingInstance !== storedActiveBackend && mongoConnected) {
            try {
                takeover ??= verifyTakeover(servingInstance).finally(() => { takeover = undefined; });
                activeBackend = await takeover;
                storedActiveBackend = activeBackend;
            } catch {
                activeBackend = servingInstance;
            }
        } else if (storedPeerDown) {
            if (primaryBackendHealth.reachable) activeBackend = 'primary';
            else if (secondaryBackendHealth.reachable) activeBackend = 'secondary';
            else activeBackend = 'none';
        }

        // 4. Reconcile activeDocker from live oltRelay state (never blindly default to 'primary')
        let activeDocker =
            normalizeRole(oltRelay?.active, dockerUrls) ||
            normalizeRole(dockerPing.result, dockerUrls) ||
            normalizeRole(relayRouteDoc?.active || relayRouteDoc?.relay || relayRouteDoc?.activeRelay, dockerUrls);

        if (!activeDocker) {
            if (primaryDockerProbe?.reachable === true) activeDocker = 'primary';
            else if (secondaryDockerProbe?.reachable === true) activeDocker = 'secondary';
            else if (dockerPing.reachable === false) activeDocker = 'none';
            else activeDocker = 'unknown';
        }

        // If the live probe explicitly shows the chosen docker node is down while the other is up, reflect reality
        if (activeDocker === 'primary' && primaryDockerProbe?.reachable === false && secondaryDockerProbe?.reachable === true) {
            activeDocker = 'secondary';
        } else if (activeDocker === 'secondary' && secondaryDockerProbe?.reachable === false && primaryDockerProbe?.reachable === true) {
            activeDocker = 'primary';
        } else if (dockerPing.reachable === false && primaryDockerProbe?.reachable !== true && secondaryDockerProbe?.reachable !== true) {
            activeDocker = 'none';
        }

        res.json({
            activeBackend,
            storedActiveBackend,
            servingInstance,
            activeDocker,
            backendUrls,
            backendHealth: {
                primary: primaryBackendHealth,
                secondary: secondaryBackendHealth
            },
            dockerUrls: {
                primary: dockerUrls.primary || 'Primary Docker Relay',
                secondary: dockerUrls.secondary || 'Secondary Docker Relay'
            },
            dockerHealth: {
                reachable: dockerPing.reachable,
                latencyMs: dockerPing.latencyMs,
                active: activeDocker,
                error: dockerPing.error,
                primary: primaryDockerProbe,
                secondary: secondaryDockerProbe
            },
            mongo: {
                connected: mongoConnected,
                dbName: mongoose.connection.name || 'Shared MongoDB'
            },
            olt: {
                target: 'IIM Trichy OLT',
                url: process.env.OLT_BASE_URL || 'OLT Portal'
            },
            switchedAt: backendRouteDoc?.switchedAt || null,
            checkedAt: new Date().toISOString()
        });
    } catch (err) {
        res.status(500).json({ error: err.message || 'Failed to read routing status' });
    }
});

app.post('/api/admin/user-details', strictLimiter, async (req, res) => {
    const { password, email } = req.body;
    if (password !== ADMIN_PASSWORD) {
        return res.status(401).json({ error: "Unauthorized. Incorrect password." });
    }

    try {
        const user = await User.findOne({ email }).select('-__v -oltPassword');
        if (!user) return res.status(404).json({ error: "User not found" });

        const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

        const activityRaw = await AnalyticsEvent.aggregate([
            { $match: { userEmail: email, timestamp: { $gte: sevenDaysAgo } } },
            {
                $group: {
                    _id: { $dateToString: { format: "%Y-%m-%d", date: "$timestamp", timezone: "Asia/Kolkata" } },
                    count: { $sum: 1 }
                }
            },
            { $sort: { _id: 1 } }
        ]);

        const recentEventsRaw = await AnalyticsEvent.find({ userEmail: email })
            .sort({ timestamp: -1 })
            .limit(150);

        res.json({
            success: true,
            user,
            activityRaw,
            recentEventsRaw
        });
    } catch (error) {
        console.error("User Details Error:", error);
        res.status(500).json({ error: "Server error fetching user details." });
    }
});

app.get('/api/todos', authenticateUser, async (req, res) => {
    try {
        const todos = await Todo.find({ userEmail: req.user.email });
        const formattedTodos = {};
        todos.forEach(t => {
            if (!formattedTodos[t.date]) formattedTodos[t.date] = {};
            if (!formattedTodos[t.date][t.section]) formattedTodos[t.date][t.section] = {};
            formattedTodos[t.date][t.section][t.subject] = t.tasks;
        });
        res.json(formattedTodos);
    } catch (error) {
        console.error("Error fetching todos:", error);
        res.status(500).json({ error: "Server error fetching tasks." });
    }
});

app.post('/api/todos', authenticateUser, async (req, res) => {
    const { date, section, subject, tasks } = req.body;
    const email = req.user.email;

    if (!date || !section || !subject || !Array.isArray(tasks)) {
        return res.status(400).json({ error: "Invalid data format." });
    }

    try {
        if (tasks.length === 0) {
            await Todo.deleteOne({ userEmail: email, date, section, subject });
        } else {
            await Todo.findOneAndUpdate(
                { userEmail: email, date, section, subject },
                { tasks },
                { upsert: true, returnDocument: 'after' }
            );
        }
        res.json({ success: true });
    } catch (error) {
        console.error("Error saving todos:", error);
        res.status(500).json({ error: "Server error saving tasks." });
    }
});


// ============================================================
// MCGRAW HILL ASSIGNMENTS SCRAPER
// ============================================================

let mheScrapeBusy = false;
const MHE_MIN_DUE_DATE = process.env.MHE_MIN_DUE_DATE || '2026-10-11';

const MHE_DONE_KEYS = ['SUBMITTED', 'COMPLETE', 'COMPLETED', 'GRADED', 'DONE'];
const MHE_URGENT_MS = 24 * 60 * 60 * 1000;

function mheParseDue(item) {
    if (!item) return null;
    const raw = item.dueAt || item.dueDate;
    if (!raw || raw === 'No due date') return null;
    let s = String(raw).trim().replace(' ', 'T');
    if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(s)) s += 'Z';
    const ts = Date.parse(s);
    return isNaN(ts) ? null : ts;
}

function mheNormalizeDueIso(raw) {
    const ts = mheParseDue({ dueDate: raw });
    return ts === null ? '' : new Date(ts).toISOString();
}

function mheFormatRemaining(ms) {
    const mins = Math.max(0, Math.floor(ms / 60000));
    const d = Math.floor(mins / 1440);
    const h = Math.floor((mins % 1440) / 60);
    const m = mins % 60;
    if (d > 0) return `${d}d ${h}h left`;
    if (h > 0) return `${h}h ${m}m left`;
    return `${Math.max(m, 1)}m left`;
}

function mheFormatIST(ts) {
    return new Date(ts).toLocaleString('en-IN', {
        timeZone: 'Asia/Kolkata',
        day: '2-digit', month: 'short', year: 'numeric',
        hour: '2-digit', minute: '2-digit', hour12: true
    }) + ' IST';
}

function mheIsDone(status) {
    return MHE_DONE_KEYS.includes(String(status || '').toUpperCase().replace(/[_\s-]/g, ''));
}

function mheDueInfo(item, now = Date.now()) {
    const ts = mheParseDue(item);
    if (ts === null) return { hasDue: false, isPast: false, ts: null, label: 'No due date', urgent: false };
    const diff = ts - now;
    if (diff <= 0) return { hasDue: true, isPast: true, ts, label: 'Due date passed', urgent: false };
    return { hasDue: true, isPast: false, ts, label: mheFormatRemaining(diff), urgent: diff < MHE_URGENT_MS };
}

function mheEnrich(item, now = Date.now()) {
    const info = mheDueInfo(item, now);
    return {
        ...item,
        dueAt: info.ts ? new Date(info.ts).toISOString() : '',
        dueTimestamp: info.ts,
        isPastDue: info.isPast,
        dueLabel: info.label,
        timeRemainingMs: info.hasDue && !info.isPast ? info.ts - now : 0
    };
}

async function scrapeMheOnce({ username, password, sectionId, userEmail }) {
    let browser;
    try {
        const launchOptions = {
            headless: true,
            args: [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--disable-dev-shm-usage',
                '--disable-gpu',
                '--no-zygote',
                '--disable-blink-features=AutomationControlled'
            ]
        };
        const proxy = parseProxyConfig(process.env.MHE_PROXY);
        if (proxy) launchOptions.proxy = proxy;

        browser = await chromium.launch(launchOptions);

        const context = await browser.newContext({
            userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
            viewport: { width: 1920, height: 1080 },
            locale: 'en-US',
            timezoneId: 'Asia/Kolkata'
        });

        await context.route('**/*', (route) => {
            const type = route.request().resourceType();
            if (['image', 'font', 'media'].includes(type)) return route.abort();
            return route.continue();
        });

        await context.addInitScript(() => {
            Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
        });

        const page = await context.newPage();
        page.setDefaultTimeout(60000);

        let rawApiData = null;
        let resolveCaptured;
        const captured = new Promise(r => { resolveCaptured = r; });
        const seenApiUrls = [];
        let savedRequest = null;

        const pickPayload = (json) => {
            if (!json || typeof json !== 'object') return null;
            if (Array.isArray(json.sectionAssignments)) return json;
            if (json.data && Array.isArray(json.data.sectionAssignments)) return json.data;
            return null;
        };

        context.on('request', (req) => {
            try {
                if (req.url().includes('studentAssignments')) {
                    const { host, 'content-length': _cl, cookie, connection, ...headers } = req.headers();
                    savedRequest = { url: req.url(), headers };
                }
            } catch (e) { /* ignore */ }
        });

        context.on('response', async (response) => {
            try {
                const url = response.url();
                if (/assignment/i.test(url)) seenApiUrls.push(`${response.status()} ${url.substring(0, 140)}`);
                if (rawApiData) return;
                if (!/studentAssignments/i.test(url)) return;
                if (response.status() !== 200) return;

                const payload = pickPayload(JSON.parse(await response.text()));
                if (payload) {
                    rawApiData = payload;
                    resolveCaptured(true);
                }
            } catch (e) {
                // fallback below handles unreadable response body
            }
        });

        username = String(username || '').trim();
        password = String(password || '');
        console.log(`[MHE] ${userEmail} logging in... (user len=${username.length}, pass len=${password.length})`);

        const emailLoc = () => page.locator("input[type='email'], input[name='email'], input#email, input[autocomplete='username']").first();
        const passLoc = () => page.locator("input[type='password']").first();
        const submitLoc = () => page.locator("button:has-text('Sign In'), button:has-text('Log In'), button:has-text('Login'), button[type='submit']").first();
        const nextLoc = () => page.locator("button:has-text('Continue'), button:has-text('Next')").first();

        const tryLogin = async (mode) => {
            await page.goto("https://accounts.mheducation.com/login", { waitUntil: "domcontentloaded" });
            await page.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => {});
            await page.click('#onetrust-accept-btn-handler', { timeout: 2500 }).catch(() => {});
            await emailLoc().waitFor({ state: 'visible', timeout: 25000 });

            const setValue = async (loc, val) => {
                await loc.click();
                await loc.fill('');
                if (mode === 'fill') await loc.fill(val);
                else if (typeof loc.pressSequentially === 'function') await loc.pressSequentially(val, { delay: 90 });
                else await loc.type(val, { delay: 90 });
            };

            await setValue(emailLoc(), username);

            if (!(await passLoc().isVisible().catch(() => false))) {
                if (await nextLoc().isVisible().catch(() => false)) await nextLoc().click();
                else await emailLoc().press('Enter').catch(() => {});
                await passLoc().waitFor({ state: 'visible', timeout: 15000 });
            }

            await setValue(passLoc(), password);

            const emailOk = (await emailLoc().inputValue().catch(() => username)) === username;
            const passOk = (await passLoc().inputValue().catch(() => password)) === password;
            console.log(`[MHE] mode=${mode} fieldsMatchInput: email=${emailOk}, password=${passOk}`);

            if (await submitLoc().isVisible().catch(() => false)) await submitLoc().click();
            else await passLoc().press('Enter');

            for (let i = 0; i < 25; i++) {
                await page.waitForTimeout(1000);
                if (!page.url().includes('/login')) return { ok: true };
                const body = (await page.innerText('body').catch(() => '')).replace(/\s+/g, ' ');
                if (/do not match any accounts|incorrect (email|password)|invalid (email|password|credentials)/i.test(body)) {
                    return { ok: false, reason: 'BAD_CREDS', emailOk, passOk };
                }
                if (/captcha|verify you are (a )?human/i.test(body)) {
                    return { ok: false, reason: 'CAPTCHA', emailOk, passOk };
                }
            }
            return { ok: false, reason: 'NO_REDIRECT', emailOk, passOk };
        };

        let result;
        try {
            result = await tryLogin('fill');
        } catch (e) {
            result = { ok: false, reason: 'LOGIN_ERROR', message: e.message };
        }
        if (!result.ok && result.reason !== 'BAD_CREDS') {
            console.log(`[MHE] fill mode failed (${result.reason}${result.message ? ': ' + result.message : ''}), retrying with typed input...`);
            try {
                result = await tryLogin('type');
            } catch (e) {
                result = { ok: false, reason: 'LOGIN_ERROR', message: e.message };
            }
        }

        if (!result.ok) {
            const err = new Error(
                result.reason === 'BAD_CREDS'
                    ? "McGraw Hill rejected the email/password. Please re-check them (try logging in at accounts.mheducation.com first)."
                    : "McGraw Hill login did not complete (possible captcha or bot-block on the server IP)."
            );
            err.code = result.reason;
            err.debug = { afterLoginUrl: page.url(), ...result };
            throw err;
        }

        await page.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => {});
        await page.waitForTimeout(2000);
        console.log(`[MHE] After login URL: ${page.url()}`);

        const classUrl = `https://newconnect.mheducation.com/student/class/section/${sectionId}`;
        console.log(`[MHE] Opening ${classUrl}`);

        await page.goto(classUrl, { waitUntil: "domcontentloaded" }).catch(e => {
            console.log("[MHE] goto warning:", e.message);
        });

        const waitForCapture = (ms) => Promise.race([
            captured,
            new Promise(r => setTimeout(() => r(false), ms))
        ]);

        let ok = await waitForCapture(40000);

        if (!ok) {
            console.log("[MHE] No payload yet, reloading once...");
            await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
            ok = await waitForCapture(30000);
        }

        if ((!ok || !rawApiData) && savedRequest) {
            try {
                console.log("[MHE] Re-requesting assignments API directly...");
                const apiRes = await context.request.get(savedRequest.url, { headers: savedRequest.headers, timeout: 30000 });
                if (apiRes.ok()) {
                    const payload = pickPayload(await apiRes.json());
                    if (payload) { rawApiData = payload; ok = true; }
                }
            } catch (e) {
                console.log("[MHE] Direct API fallback failed:", e.message);
            }
        }

        if (!ok || !rawApiData) {
            let bodySnippet = '';
            try {
                bodySnippet = (await page.innerText('body')).replace(/\s+/g, ' ').substring(0, 300);
            } catch (e) {}
            const err = new Error("Logged in, but the assignments data never loaded. Check your Section ID.");
            err.debug = {
                finalUrl: page.url(),
                title: await page.title().catch(() => ''),
                bodySnippet,
                seenApiUrls: seenApiUrls.slice(0, 10)
            };
            throw err;
        }

        const courseDetails = {};
        for (const a of rawApiData.sectionAssignments || []) {
            courseDetails[a.id] = {
                name: a.name || 'Unknown',
                due: a.endDateTime || ''
            };
        }

        const list = [];
        for (const s of rawApiData.studentAssignments || []) {
            const details = courseDetails[s.sectionAssignment];
            if (!details) continue;

            const dueClean = details.due ? details.due.replace("T", " ").substring(0, 16) : 'No due date';
            if (dueClean === 'No due date' || dueClean >= MHE_MIN_DUE_DATE) {
                list.push({
                    status: s.status || 'UNKNOWN',
                    dueDate: dueClean,
                    dueAt: mheNormalizeDueIso(details.due),
                    name: details.name
                });
            }
        }

        list.sort((a, b) => a.dueDate.localeCompare(b.dueDate));
        return list;
    } finally {
        if (browser) await browser.close().catch(() => {});
    }
}

async function scrapeMheAssignments(opts, attempts = 2) {
    let lastErr;
    for (let i = 1; i <= attempts; i++) {
        try {
            return await scrapeMheOnce(opts);
        } catch (err) {
            lastErr = err;
            if (err.code === 'BAD_CREDS') throw err;
            console.warn(`[MHE] Scrape attempt ${i}/${attempts} failed: ${err.message}`);
            if (i < attempts) await new Promise(r => setTimeout(r, 5000 * i));
        }
    }
    throw lastErr;
}

app.post('/api/assignments/fetch', authenticateUser, async (req, res) => {
    const { mheUsername, mhePassword, sectionId } = req.body;

    if (!mheUsername || !mhePassword || !sectionId) {
        return res.status(400).json({ error: "Missing McGraw Hill credentials or sectionId" });
    }

    if (mheScrapeBusy) {
        return res.status(429).json({ error: "Another fetch is in progress. Please try again in about a minute." });
    }

    mheScrapeBusy = true;
    try {
        const list = await scrapeMheAssignments({
            username: mheUsername,
            password: mhePassword,
            sectionId: String(sectionId).trim(),
            userEmail: req.user.email
        }, 2);
        const now = Date.now();
        const data = list.map(item => mheEnrich(item, now));
        return res.status(200).json({ success: true, count: data.length, serverTime: new Date(now).toISOString(), data });
    } catch (error) {
        console.error(`[MHE] Error for ${req.user.email}: ${error.message}`, error.debug || '');
        const status = error.code === 'BAD_CREDS' ? 400 : 500;
        return res.status(status).json({
            error: error.message,
            debug: error.debug || undefined
        });
    } finally {
        mheScrapeBusy = false;
    }
});

// ============================================================
// MCGRAW HILL BACKGROUND WATCHER
// ============================================================

const MHE_WATCH_ENABLED = process.env.MHE_WATCH_ENABLED !== 'false';
const MHE_WATCH_USERNAME = process.env.MHE_WATCH_USERNAME || '';
const MHE_WATCH_PASSWORD = process.env.MHE_WATCH_PASSWORD || '';
const MHE_WATCH_SECTION_ID = process.env.MHE_WATCH_SECTION_ID || '';
const MHE_WATCH_RECIPIENTS = (process.env.MHE_WATCH_RECIPIENTS || 'kartheek.p26030@iimtrichy.ac.in,sasank.p26036@iimtrichy.ac.in')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
const MHE_WATCH_WELCOME_ENABLED = process.env.MHE_WATCH_NOTIFY_FIRST_RUN !== 'false';

const MHE_WATCH_INTERVAL_MIN = Math.max(5, parseInt(process.env.MHE_WATCH_INTERVAL_MIN || '30', 10) || 30);
const MHE_WATCH_INTERVAL_MS = MHE_WATCH_INTERVAL_MIN * 60 * 1000;
const MHE_WATCH_BUSY_RETRY_MS = 5 * 60 * 1000;
const MHE_WATCH_INITIAL_DELAY_MS = 90 * 1000;
const MHE_WATCH_FAILURE_ALERT_AFTER = 5;
const MHE_WATCH_RETRY_AFTER_FAIL_MS = 10 * 60 * 1000;

let mheWatchConsecutiveFailures = 0;
let mheWatchFailureAlertSent = false;

const mheWatchStatus = {
    running: false,
    runs: 0,
    lastRunAt: null,
    lastOutcome: 'never',
    lastTrigger: null,
    lastDurationMs: null,
    lastError: null,
    nextRunAt: null
};

const MHE_WATCH_SNAPSHOT_KEY = `mhe-watch:${MHE_WATCH_SECTION_ID}`;

// ------------------------------------------------------------
// MAIL DELIVERY (Brevo HTTPS API)
// ------------------------------------------------------------
function mheMailProviderName() {
    if (process.env.BREVO_API_KEY) return 'brevo-api';
    return 'none';
}

async function sendMheMail(subject, htmlContent, textContent, recipients) {
    const targetRecipients = (recipients && recipients.length > 0) ? recipients : MHE_WATCH_RECIPIENTS;
    const toArray = targetRecipients.map(email => ({ email }));

    if (!process.env.BREVO_API_KEY) {
        throw new Error('BREVO_API_KEY is not set, cannot send email.');
    }

    let lastDetail = '';
    for (let attempt = 1; attempt <= 3; attempt++) {
        try {
            const response = await axios.post(
                'https://api.brevo.com/v3/smtp/email',
                {
                    sender: {
                        name: process.env.MAIL_FROM_NAME || "IIMT Assignment Watcher",
                        email: process.env.MAIL_FROM_EMAIL || "copypasteenbl@gmail.com"
                    },
                    to: toArray,
                    subject,
                    htmlContent,
                    textContent
                },
                {
                    headers: {
                        'api-key': process.env.BREVO_API_KEY,
                        'Content-Type': 'application/json',
                        'accept': 'application/json'
                    },
                    timeout: 20000
                }
            );
            console.log('[MHE-Watch] Email sent via Brevo. Message ID:', response.data && response.data.messageId);
            return true;
        } catch (error) {
            const status = error.response && error.response.status;
            lastDetail = error.response ? `HTTP ${status} ${JSON.stringify(error.response.data)}` : error.message;
            console.error(`[MHE-Watch] Brevo send attempt ${attempt}/3 failed: ${lastDetail}`);
            if (status && status < 500 && status !== 429) break;
            if (attempt < 3) await new Promise(r => setTimeout(r, 3000 * attempt));
        }
    }
    throw new Error(`Brevo API send failed: ${lastDetail}`);
}

async function verifyMailProvider() {
    if (!process.env.BREVO_API_KEY) {
        console.error('[MHE-Watch] Mail provider check FAILED: BREVO_API_KEY is not set.');
        return;
    }
    try {
        await axios.get('https://api.brevo.com/v3/account', {
            headers: { 'api-key': process.env.BREVO_API_KEY, accept: 'application/json' },
            timeout: 15000
        });
        console.log('[MHE-Watch] Mail provider check OK: Brevo API key is valid.');
    } catch (err) {
        const detail = err.response ? `HTTP ${err.response.status} ${JSON.stringify(err.response.data)}` : err.message;
        console.error(`[MHE-Watch] Mail provider check FAILED (brevo-api): ${detail}`);
    }
}

const escapeHtml = (s) => String(s === undefined || s === null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

function mheListToMap(list) {
    const map = new Map();
    const seen = {};
    for (const item of list || []) {
        const baseKey = String(item.name || 'Unknown').trim();
        seen[baseKey] = (seen[baseKey] || 0) + 1;
        const key = seen[baseKey] > 1 ? `${baseKey} #${seen[baseKey]}` : baseKey;
        map.set(key, { name: baseKey, status: item.status, dueDate: item.dueDate, dueAt: item.dueAt || '' });
    }
    return map;
}

function mheHashList(list) {
    const normalized = Array.from(mheListToMap(list).entries())
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([key, v]) => [key, v.status, v.dueDate]);
    return crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

function mheComputeDiff(oldList, newList) {
    const oldMap = mheListToMap(oldList);
    const newMap = mheListToMap(newList);

    const added = [];
    const removed = [];
    const statusChanged = [];
    const dueChanged = [];

    for (const [key, n] of newMap.entries()) {
        const o = oldMap.get(key);
        if (!o) {
            added.push(n);
            continue;
        }
        if (o.status !== n.status) statusChanged.push({ name: key, from: o.status, to: n.status, dueDate: n.dueDate, dueAt: n.dueAt });
        if (o.dueDate !== n.dueDate) dueChanged.push({ name: key, from: o.dueDate, to: n.dueDate, toAt: n.dueAt, status: n.status });
    }
    for (const [key, o] of oldMap.entries()) {
        if (!newMap.has(key)) removed.push(o);
    }

    return { added, removed, statusChanged, dueChanged, nowPassed: [] };
}

function mhePassedItems(list, now = Date.now()) {
    const out = [];
    for (const [key, v] of mheListToMap(list).entries()) {
        if (mheIsDone(v.status)) continue;
        if (!mheDueInfo(v, now).isPast) continue;
        out.push({ passKey: `${key}|${v.dueDate}`, item: { ...v, name: key } });
    }
    return out;
}

// ------------------------------------------------------------
// EMAIL TEMPLATE HELPERS
// ------------------------------------------------------------
function mheStatusKey(status) {
    return String(status || 'UNKNOWN').toUpperCase().replace(/[_\s-]/g, '');
}

function mheStatusLabel(status) {
    const key = mheStatusKey(status);
    const map = {
        NOTSTARTED: 'NOT STARTED',
        INPROGRESS: 'IN PROGRESS',
        NOTSUBMITTED: 'NOT SUBMITTED',
        PASTDUE: 'PAST DUE'
    };
    return map[key] || String(status || 'UNKNOWN').toUpperCase().replace(/_/g, ' ');
}

function mheStatusColors(status) {
    const key = mheStatusKey(status);
    if (['SUBMITTED', 'COMPLETE', 'COMPLETED', 'GRADED', 'DONE'].includes(key)) return { bg: '#dcfce7', fg: '#166534' };
    if (['INPROGRESS', 'STARTED', 'OPEN'].includes(key)) return { bg: '#dbeafe', fg: '#1e40af' };
    if (['NOTSTARTED', 'PENDING', 'NOTSUBMITTED', 'UNKNOWN'].includes(key)) return { bg: '#fef3c7', fg: '#92400e' };
    if (['OVERDUE', 'LATE', 'PASTDUE', 'MISSED'].includes(key)) return { bg: '#fee2e2', fg: '#991b1b' };
    return { bg: '#e5e7eb', fg: '#374151' };
}

function mheBadge(status) {
    const c = mheStatusColors(status);
    return `<span style="display:inline-block;padding:3px 10px;border-radius:999px;background:${c.bg};color:${c.fg};font-size:12px;font-weight:700;">${escapeHtml(mheStatusLabel(status))}</span>`;
}

function mheDueBadge(item) {
    const info = mheDueInfo(item);
    let bg = '#e5e7eb', fg = '#374151', text = info.label;
    if (info.isPast) { bg = '#fee2e2'; fg = '#991b1b'; text = 'DUE DATE PASSED'; }
    else if (info.hasDue && info.urgent) { bg = '#fef3c7'; fg = '#92400e'; text = info.label.toUpperCase(); }
    else if (info.hasDue) { bg = '#dbeafe'; fg = '#1e40af'; text = info.label.toUpperCase(); }
    return `<span style="display:inline-block;padding:3px 10px;border-radius:999px;background:${bg};color:${fg};font-size:12px;font-weight:700;">${escapeHtml(text)}</span>`;
}

function mheDueDisplay(item) {
    const ts = mheParseDue(item);
    if (ts !== null) return mheFormatIST(ts);
    return (item && item.dueDate) || 'No due date';
}

function mheDueText(item) {
    const info = mheDueInfo(item);
    return info.isPast ? 'DUE DATE PASSED' : info.label;
}

function mheCard(accent, mainHtml, subHtml) {
    return `<div style="border-left:4px solid ${accent};background:#f9fafb;border-radius:6px;padding:10px 14px;margin-bottom:8px;">` +
        `<div style="font-size:14px;font-weight:600;color:#111827;">${mainHtml}</div>` +
        `<div style="font-size:12px;color:#6b7280;margin-top:4px;">${subHtml}</div>` +
        `</div>`;
}

function mheSection(title, accent, cardsHtml) {
    return `<tr><td style="padding:20px 28px 0 28px;">` +
        `<div style="font-size:14px;font-weight:700;color:${accent};margin-bottom:10px;">${title}</div>` +
        `${cardsHtml}</td></tr>`;
}

function mheChips(items) {
    const cells = items.filter(i => i.count > 0).map(i =>
        `<td style="padding-right:8px;"><div style="background:${i.bg};color:${i.fg};border-radius:8px;padding:8px 16px;text-align:center;">` +
        `<div style="font-size:20px;font-weight:700;">${i.count}</div>` +
        `<div style="font-size:11px;font-weight:600;">${i.label}</div></div></td>`
    ).join('');
    if (!cells) return '';
    return `<tr><td style="padding:22px 28px 0 28px;"><table role="presentation" cellpadding="0" cellspacing="0"><tr>${cells}</tr></table></td></tr>`;
}

function mheListTable(list) {
    const rows = (list || []).map((i, idx) =>
        `<tr style="background:${idx % 2 === 0 ? '#ffffff' : '#f9fafb'};">` +
        `<td style="padding:10px 12px;border-bottom:1px solid #e5e7eb;font-size:13px;color:#111827;">${escapeHtml(i.name)}</td>` +
        `<td style="padding:10px 12px;border-bottom:1px solid #e5e7eb;font-size:12px;color:#4b5563;">` +
            `<div style="white-space:nowrap;margin-bottom:4px;">${escapeHtml(mheDueDisplay(i))}</div>${mheDueBadge(i)}</td>` +
        `<td style="padding:10px 12px;border-bottom:1px solid #e5e7eb;text-align:right;">${mheBadge(i.status)}</td>` +
        `</tr>`
    ).join('');

    const body = rows || `<tr><td colspan="3" style="padding:14px;font-size:13px;color:#6b7280;text-align:center;">No assignments</td></tr>`;

    return `<tr><td style="padding:24px 28px 8px 28px;">` +
        `<div style="font-size:14px;font-weight:700;color:#111827;margin-bottom:10px;">📋 All assignments (${(list || []).length})</div>` +
        `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e5e7eb;border-radius:8px;border-collapse:separate;overflow:hidden;">` +
        `<tr style="background:#eef2ff;">` +
        `<td style="padding:10px 12px;font-size:12px;font-weight:700;color:#4338ca;">ASSIGNMENT</td>` +
        `<td style="padding:10px 12px;font-size:12px;font-weight:700;color:#4338ca;">DUE / TIME LEFT</td>` +
        `<td style="padding:10px 12px;font-size:12px;font-weight:700;color:#4338ca;text-align:right;">STATUS</td></tr>` +
        `${body}</table></td></tr>`;
}

function mheEmailShell({ headerTitle, headerSub, headerColor, bodyRows }) {
    return `<!DOCTYPE html><html><body style="margin:0;padding:0;background:#f3f4f6;">` +
        `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f4f6;padding:24px 12px;"><tr><td align="center">` +
        `<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;background:#ffffff;border-radius:12px;overflow:hidden;font-family:Arial,Helvetica,sans-serif;">` +
        `<tr><td bgcolor="${headerColor}" style="background:${headerColor};padding:26px 28px;">` +
        `<div style="font-size:11px;color:#c7d2fe;letter-spacing:1.5px;font-weight:700;">MCGRAW HILL CONNECT</div>` +
        `<div style="font-size:22px;font-weight:700;color:#ffffff;margin-top:6px;">${headerTitle}</div>` +
        `<div style="font-size:12px;color:#e0e7ff;margin-top:6px;">${headerSub}</div>` +
        `</td></tr>` +
        `${bodyRows}` +
        `<tr><td style="padding:22px 28px;text-align:center;font-size:11px;color:#9ca3af;">Sent automatically by IIMT Assignment Watcher · checks every ${MHE_WATCH_INTERVAL_MIN} min · times shown in IST</td></tr>` +
        `</table></td></tr></table></body></html>`;
}

function mheBuildChangeEmail(diff, newList) {
    const { added, removed, statusChanged, dueChanged } = diff;
    const nowPassed = diff.nowPassed || [];
    const stamp = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });

    let body = mheChips([
        { label: 'NEW', count: added.length, bg: '#dcfce7', fg: '#166534' },
        { label: 'STATUS', count: statusChanged.length, bg: '#dbeafe', fg: '#1e40af' },
        { label: 'DUE DATE', count: dueChanged.length, bg: '#fef3c7', fg: '#92400e' },
        { label: 'DUE PASSED', count: nowPassed.length, bg: '#fee2e2', fg: '#991b1b' },
        { label: 'REMOVED', count: removed.length, bg: '#fee2e2', fg: '#991b1b' }
    ]);

    const textParts = [];

    if (added.length) {
        body += mheSection('🆕 New assignments', '#16a34a', added.map(a =>
            mheCard('#16a34a', escapeHtml(a.name), `Due ${escapeHtml(mheDueDisplay(a))} &nbsp;·&nbsp; ${mheDueBadge(a)} &nbsp;·&nbsp; ${mheBadge(a.status)}`)).join(''));
        textParts.push(`NEW ASSIGNMENTS (${added.length})\n` + added.map(a => `- ${a.name} | due ${mheDueDisplay(a)} (${mheDueText(a)}) | ${mheStatusLabel(a.status)}`).join('\n'));
    }
    if (nowPassed.length) {
        body += mheSection('⏰ Due date passed (not submitted)', '#b91c1c', nowPassed.map(p =>
            mheCard('#b91c1c', escapeHtml(p.name), `Was due ${escapeHtml(mheDueDisplay(p))} &nbsp;·&nbsp; ${mheDueBadge(p)} &nbsp;·&nbsp; ${mheBadge(p.status)}`)).join(''));
        textParts.push(`DUE DATE PASSED (${nowPassed.length})\n` + nowPassed.map(p => `- ${p.name} | was due ${mheDueDisplay(p)} | ${mheStatusLabel(p.status)}`).join('\n'));
    }
    if (statusChanged.length) {
        body += mheSection('🔄 Status changes', '#2563eb', statusChanged.map(s =>
            mheCard('#2563eb', escapeHtml(s.name), `${mheBadge(s.from)} &nbsp;→&nbsp; ${mheBadge(s.to)} &nbsp;·&nbsp; Due ${escapeHtml(mheDueDisplay(s))} &nbsp;·&nbsp; ${mheDueBadge(s)}`)).join(''));
        textParts.push(`STATUS CHANGES (${statusChanged.length})\n` + statusChanged.map(s => `- ${s.name}: ${mheStatusLabel(s.from)} -> ${mheStatusLabel(s.to)} (due ${mheDueDisplay(s)}, ${mheDueText(s)})`).join('\n'));
    }
    if (dueChanged.length) {
        body += mheSection('📅 Due date changes', '#d97706', dueChanged.map(d => {
            const oldItem = { dueDate: d.from };
            const newItem = { dueDate: d.to, dueAt: d.toAt };
            return mheCard('#d97706', escapeHtml(d.name),
                `<s style="color:#9ca3af;">${escapeHtml(mheDueDisplay(oldItem))}</s> &nbsp;→&nbsp; <b style="color:#92400e;">${escapeHtml(mheDueDisplay(newItem))}</b> &nbsp;·&nbsp; ${mheDueBadge(newItem)}`);
        }).join(''));
        textParts.push(`DUE DATE CHANGES (${dueChanged.length})\n` + dueChanged.map(d => `- ${d.name}: ${mheDueDisplay({ dueDate: d.from })} -> ${mheDueDisplay({ dueDate: d.to, dueAt: d.toAt })} (${mheDueText({ dueDate: d.to, dueAt: d.toAt })})`).join('\n'));
    }
    if (removed.length) {
        body += mheSection('🗑️ Removed assignments', '#dc2626', removed.map(r =>
            mheCard('#dc2626', escapeHtml(r.name), `Was due ${escapeHtml(mheDueDisplay(r))} &nbsp;·&nbsp; ${mheBadge(r.status)}`)).join(''));
        textParts.push(`REMOVED ASSIGNMENTS (${removed.length})\n` + removed.map(r => `- ${r.name} | was due ${mheDueDisplay(r)} | ${mheStatusLabel(r.status)}`).join('\n'));
    }

    body += mheListTable(newList);

    const total = added.length + removed.length + statusChanged.length + dueChanged.length + nowPassed.length;

    const html = mheEmailShell({
        headerTitle: `${total} update${total === 1 ? '' : 's'} detected`,
        headerSub: `${escapeHtml(stamp)} (IST)`,
        headerColor: '#4f46e5',
        bodyRows: body
    });

    const text =
        `McGraw Hill assignments updated (${stamp} IST)\n\n` +
        textParts.join('\n\n') +
        `\n\nCURRENT LIST (${(newList || []).length})\n` +
        (newList || []).map(i => `- ${i.name} | due ${mheDueDisplay(i)} | ${mheDueText(i)} | ${mheStatusLabel(i.status)}`).join('\n');

    const bits = [];
    if (added.length) bits.push(`${added.length} new`);
    if (nowPassed.length) bits.push(`${nowPassed.length} due date passed`);
    if (statusChanged.length) bits.push(`${statusChanged.length} status`);
    if (dueChanged.length) bits.push(`${dueChanged.length} due date`);
    if (removed.length) bits.push(`${removed.length} removed`);

    return { subject: `📚 MHE update: ${bits.join(', ')}`, html, text, total };
}

function mheBuildWelcomeEmail(list, recipients) {
    const stamp = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
    const items = list || [];

    const counts = {};
    items.forEach(i => {
        const k = mheStatusKey(i.status);
        if (!counts[k]) counts[k] = { status: i.status, count: 0 };
        counts[k].count++;
    });
    const statusChips = Object.values(counts).map(c => {
        const col = mheStatusColors(c.status);
        return { label: mheStatusLabel(c.status), count: c.count, bg: col.bg, fg: col.fg };
    });
    const passedCount = items.filter(i => mheDueInfo(i).isPast).length;
    const chips = mheChips([
        ...statusChips,
        { label: 'DUE PASSED', count: passedCount, bg: '#fee2e2', fg: '#991b1b' }
    ]);

    const watchList = (recipients && recipients.length ? recipients : MHE_WATCH_RECIPIENTS)
        .map(r => `<span style="display:inline-block;background:#eef2ff;color:#4338ca;border-radius:999px;padding:3px 10px;font-size:12px;margin:2px 4px 2px 0;">${escapeHtml(r)}</span>`)
        .join('');

    let body =
        `<tr><td style="padding:22px 28px 0 28px;font-size:14px;color:#374151;line-height:1.6;">` +
        `Hi 👋 You’ve been added to the <b>McGraw Hill assignment watch list</b>.<br>` +
        `We check McGraw Hill Connect every ${MHE_WATCH_INTERVAL_MIN} minutes and email you as soon as an assignment is added, removed, its status or due date changes, or a due date passes.` +
        `</td></tr>` +
        `<tr><td style="padding:14px 28px 0 28px;font-size:12px;color:#6b7280;">Watch list:<br>${watchList}</td></tr>` +
        `<tr><td style="padding:22px 28px 0 28px;font-size:14px;font-weight:700;color:#111827;">📊 Current status</td></tr>` +
        chips +
        mheListTable(items);

    const html = mheEmailShell({
        headerTitle: 'You’re on the watch list 🔔',
        headerSub: `Status as of ${escapeHtml(stamp)} (IST)`,
        headerColor: '#059669',
        bodyRows: body
    });

    const text =
        `You've been added to the McGraw Hill assignment watch list (${stamp} IST)\n` +
        `You'll get an email whenever an assignment is added, removed, its status / due date changes, or a due date passes.\n\n` +
        `CURRENT STATUS (${items.length})\n` +
        (items.length ? items.map(i => `- ${i.name} | due ${mheDueDisplay(i)} | ${mheDueText(i)} | ${mheStatusLabel(i.status)}`).join('\n') : '- No assignments');

    return { subject: `🔔 You’ve been added to the MHE assignment watch list (${items.length} tracked)`, html, text };
}

function mheBuildFailureEmail(failures, errMessage) {
    const stamp = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
    const body =
        `<tr><td style="padding:22px 28px 8px 28px;">` +
        mheCard('#dc2626', `Failed ${failures} times in a row`, `Last error: ${escapeHtml(errMessage)}`) +
        `<div style="font-size:13px;color:#4b5563;line-height:1.5;margin-top:8px;">Check the McGraw Hill password / section ID, or whether the server IP is being blocked.</div>` +
        `</td></tr>`;

    return {
        subject: '⚠️ MHE watcher is failing',
        html: mheEmailShell({
            headerTitle: 'Watcher needs attention ⚠️',
            headerSub: `${escapeHtml(stamp)} (IST)`,
            headerColor: '#dc2626',
            bodyRows: body
        }),
        text: `The McGraw Hill watcher failed ${failures} times in a row.\nLast error: ${errMessage}`
    };
}

async function runMheWatcherOnce(opts = {}) {
    if (!MHE_WATCH_USERNAME || !MHE_WATCH_PASSWORD || !MHE_WATCH_SECTION_ID) {
        console.log('[MHE-Watch] MHE_WATCH_USERNAME / MHE_WATCH_PASSWORD / MHE_WATCH_SECTION_ID not set. Watcher idle.');
        return 'skipped';
    }

    if (mheScrapeBusy) {
        console.log('[MHE-Watch] Another scrape is running, will retry shortly.');
        return 'busy';
    }

    const markSuccess = () => {
        mheWatchConsecutiveFailures = 0;
        mheWatchFailureAlertSent = false;
        mheWatchStatus.lastError = null;
    };

    mheScrapeBusy = true;
    try {
        console.log('[MHE-Watch] Run started - fetching assignments...');
        const list = await scrapeMheAssignments({
            username: MHE_WATCH_USERNAME,
            password: MHE_WATCH_PASSWORD,
            sectionId: String(MHE_WATCH_SECTION_ID).trim(),
            userEmail: `watcher:${MHE_WATCH_USERNAME}`
        }, 3);
        console.log(`[MHE-Watch] Scrape OK (${list.length} assignments).`);

        const now = Date.now();
        const newHash = mheHashList(list);
        const previous = await MheSnapshot.findOne({ key: MHE_WATCH_SNAPSHOT_KEY });

        const prevCount = previous && Array.isArray(previous.data) ? previous.data.length : 0;
        if (list.length === 0 && prevCount > 0) {
            throw new Error(`Scrape returned 0 assignments but ${prevCount} were being tracked - ignoring this run as a bad page load.`);
        }

        const alreadyNotified = opts.resendWelcome
            ? new Set()
            : new Set(((previous && previous.notifiedRecipients) || []).map(r => String(r).toLowerCase()));
        const newRecipients = MHE_WATCH_WELCOME_ENABLED
            ? MHE_WATCH_RECIPIENTS.filter(r => !alreadyNotified.has(r.toLowerCase()))
            : [];
        const notifiedNow = Array.from(new Set([...alreadyNotified, ...newRecipients.map(r => r.toLowerCase())]));

        const currentPassed = mhePassedItems(list, now);
        const currentPassedKeys = currentPassed.map(p => p.passKey);

        if (!previous) {
            await MheSnapshot.findOneAndUpdate(
                { key: MHE_WATCH_SNAPSHOT_KEY },
                {
                    key: MHE_WATCH_SNAPSHOT_KEY, hash: newHash, data: list, notifiedRecipients: [],
                    passedNotified: currentPassedKeys, passedInit: true, updatedAt: new Date()
                },
                { upsert: true, returnDocument: 'after' }
            );
            await MheStateHistory.create({ key: MHE_WATCH_SNAPSHOT_KEY, hash: newHash, data: list, diff: null, emailSent: false, kind: 'baseline' })
                .catch(e => console.error('[MHE-Watch] History save failed:', e.message));
            console.log(`[MHE-Watch] Baseline saved to MongoDB (${list.length} assignments).`);
        }

        let mailError = null;
        if (newRecipients.length) {
            try {
                const welcome = mheBuildWelcomeEmail(list, newRecipients);
                await sendMheMail(welcome.subject, welcome.html, welcome.text, newRecipients);
                await MheSnapshot.updateOne({ key: MHE_WATCH_SNAPSHOT_KEY }, { notifiedRecipients: notifiedNow });
                await MheStateHistory.create({ key: MHE_WATCH_SNAPSHOT_KEY, hash: newHash, data: list, diff: null, emailSent: true, kind: 'welcome' })
                    .catch(e => console.error('[MHE-Watch] History save failed:', e.message));
                console.log(`[MHE-Watch] Welcome email sent to ${newRecipients.join(', ')}`);
            } catch (err) {
                mailError = err;
                console.error(`[MHE-Watch] Welcome email FAILED: ${err.message}`);
            }
        }

        if (!previous) {
            if (mailError) throw mailError;
            markSuccess();
            return 'ok';
        }

        const seeding = !previous.passedInit;
        const alreadyPassed = new Set(seeding ? currentPassedKeys : (previous.passedNotified || []));
        const nowPassed = currentPassed.filter(p => !alreadyPassed.has(p.passKey)).map(p => p.item);
        const dataChanged = previous.hash !== newHash;

        if (!dataChanged && nowPassed.length === 0) {
            console.log(`[MHE-Watch] No change (${list.length} assignments).`);
            await MheSnapshot.updateOne(
                { key: MHE_WATCH_SNAPSHOT_KEY },
                { updatedAt: new Date(), passedNotified: currentPassedKeys, passedInit: true }
            );
            if (mailError) throw mailError;
            markSuccess();
            return 'ok';
        }

        const diff = mheComputeDiff(previous.data, list);
        diff.nowPassed = nowPassed;
        const changeRecipients = MHE_WATCH_RECIPIENTS.filter(r => !newRecipients.includes(r));
        let changeMailSent = false;
        if (changeRecipients.length) {
            const mail = mheBuildChangeEmail(diff, list);
            if (mail.total > 0) {
                await sendMheMail(mail.subject, mail.html, mail.text, changeRecipients);
                changeMailSent = true;
                console.log(`[MHE-Watch] Change detected (${mail.subject}), email sent to ${changeRecipients.join(', ')}`);
            }
        }

        await MheSnapshot.findOneAndUpdate(
            { key: MHE_WATCH_SNAPSHOT_KEY },
            { hash: newHash, data: list, passedNotified: currentPassedKeys, passedInit: true, updatedAt: new Date() },
            { upsert: true, returnDocument: 'after' }
        );
        await MheStateHistory.create({ key: MHE_WATCH_SNAPSHOT_KEY, hash: newHash, data: list, diff, emailSent: changeMailSent, kind: 'change' })
            .catch(e => console.error('[MHE-Watch] History save failed:', e.message));

        if (mailError) throw mailError;
        markSuccess();
        return 'ok';
    } catch (error) {
        mheWatchConsecutiveFailures++;
        mheWatchStatus.lastError = error.message;
        console.error(`[MHE-Watch] Run failed (${mheWatchConsecutiveFailures} in a row): ${error.message}`, error.debug || '');

        if (mheWatchConsecutiveFailures >= MHE_WATCH_FAILURE_ALERT_AFTER && !mheWatchFailureAlertSent) {
            try {
                const failMail = mheBuildFailureEmail(mheWatchConsecutiveFailures, error.message);
                await sendMheMail(failMail.subject, failMail.html, failMail.text);
                mheWatchFailureAlertSent = true;
            } catch (mailErr) {
                console.error('[MHE-Watch] Could not send failure alert:', mailErr.message);
            }
        }
        return 'failed';
    } finally {
        mheScrapeBusy = false;
    }
}

async function executeMheWatcherRun(trigger = 'schedule', opts = {}) {
    const started = Date.now();
    mheWatchStatus.running = true;
    mheWatchStatus.lastTrigger = trigger;
    let outcome = 'failed';
    try {
        outcome = await runMheWatcherOnce(opts);
    } catch (e) {
        mheWatchStatus.lastError = e.message;
        console.error('[MHE-Watch] Unexpected error:', e.message);
    } finally {
        mheWatchStatus.running = false;
        mheWatchStatus.lastRunAt = new Date().toISOString();
        mheWatchStatus.lastOutcome = outcome;
        mheWatchStatus.lastDurationMs = Date.now() - started;
        mheWatchStatus.runs++;
        console.log(`[MHE-Watch] Run finished: ${outcome} in ${Math.round((Date.now() - started) / 1000)}s`);
    }
    return outcome;
}

const runMheWatcherDaemon = async () => {
    let nextDelay = MHE_WATCH_INTERVAL_MS;
    try {
        if (!await isActiveBackend()) return;
        const outcome = await executeMheWatcherRun('schedule');
        if (outcome === 'busy') nextDelay = MHE_WATCH_BUSY_RETRY_MS;
        else if (outcome === 'failed') nextDelay = MHE_WATCH_RETRY_AFTER_FAIL_MS;
    } catch (e) {
        console.error('[MHE-Watch] Daemon error:', e.message);
    } finally {
        mheWatchStatus.nextRunAt = new Date(Date.now() + nextDelay).toISOString();
        console.log(`[MHE-Watch] Next run in ${Math.round(nextDelay / 60000)} min.`);
        setTimeout(runMheWatcherDaemon, nextDelay);
    }
};

function startMheWatcher() {
    if (!MHE_WATCH_ENABLED) {
        console.log('[MHE-Watch] Disabled via MHE_WATCH_ENABLED=false');
        return;
    }
    if (!MHE_WATCH_USERNAME || !MHE_WATCH_PASSWORD || !MHE_WATCH_SECTION_ID) {
        console.log('[MHE-Watch] Not started: set MHE_WATCH_USERNAME, MHE_WATCH_PASSWORD and MHE_WATCH_SECTION_ID env vars.');
        return;
    }
    console.log(`[MHE-Watch] Enabled. Mail provider: ${mheMailProviderName()}. First run in ${MHE_WATCH_INITIAL_DELAY_MS / 1000}s, then every ${MHE_WATCH_INTERVAL_MIN} min. Recipients: ${MHE_WATCH_RECIPIENTS.join(', ')}`);
    mheWatchStatus.nextRunAt = new Date(Date.now() + MHE_WATCH_INITIAL_DELAY_MS).toISOString();

    verifyMailProvider();
    setTimeout(runMheWatcherDaemon, MHE_WATCH_INITIAL_DELAY_MS);
}

// ------------------------------------------------------------
// ADMIN ENDPOINTS FOR THE WATCHER & INSIGHTS
// ------------------------------------------------------------
const mheAdminLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    max: 60,
    message: { error: "Too many watcher admin requests, please try again later." }
});

const mheAdminAuthorized = (req, res) => {
    if (!req.body || req.body.password !== ADMIN_PASSWORD) {
        res.status(401).json({ error: "Unauthorized. Incorrect password." });
        return false;
    }
    return true;
};

const INSIGHTS_EVENT_LIMIT = 60000;

app.post('/api/admin/insights', mheAdminLimiter, async (req, res) => {
    if (!mheAdminAuthorized(req, res)) return;
    try {
        const days = Math.min(Math.max(parseInt(req.body.days, 10) || 30, 7), 90);
        const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

        const [totalInWindow, raw, traffic] = await Promise.all([
            AnalyticsEvent.countDocuments({ timestamp: { $gte: since } }),
            AnalyticsEvent.find({ timestamp: { $gte: since } })
                .sort({ timestamp: -1 })
                .limit(INSIGHTS_EVENT_LIMIT)
                .select('userEmail eventType eventName timestamp -_id')
                .lean(),
            TrafficLog.aggregate([
                { $match: { timestamp: { $gte: since } } },
                { $group: { _id: { $dateToString: { format: "%Y-%m-%dT%H", date: "$timestamp", timezone: "Asia/Kolkata" } }, hits: { $sum: 1 } } },
                { $sort: { _id: 1 } }
            ])
        ]);

        const users = [];
        const userIdx = new Map();
        const names = [];
        const nameIdx = new Map();

        const events = [];
        for (let i = raw.length - 1; i >= 0; i--) {
            const e = raw[i];
            if (!e.userEmail || !e.timestamp) continue;
            let u = userIdx.get(e.userEmail);
            if (u === undefined) { u = users.length; users.push(e.userEmail); userIdx.set(e.userEmail, u); }
            const nameKey = `${e.eventType || 'interaction'}|${e.eventName || 'unknown'}`;
            let n = nameIdx.get(nameKey);
            if (n === undefined) { n = names.length; names.push(nameKey); nameIdx.set(nameKey, n); }
            events.push([Math.floor(new Date(e.timestamp).getTime() / 1000), u, n]);
        }

        res.json({
            success: true,
            days,
            since,
            serverTime: new Date().toISOString(),
            totalInWindow,
            truncated: totalInWindow > INSIGHTS_EVENT_LIMIT,
            users,
            names,
            events,
            traffic: traffic.map(t => ({ hour: t._id, hits: t.hits }))
        });
    } catch (error) {
        console.error('[Admin Insights] Error:', error);
        res.status(500).json({ error: 'Server error building insights.' });
    }
});

app.post('/api/admin/mhe-watch/status', mheAdminLimiter, async (req, res) => {
    if (!mheAdminAuthorized(req, res)) return;
    try {
        const snap = await MheSnapshot.findOne({ key: MHE_WATCH_SNAPSHOT_KEY }).select('-__v');
        const now = Date.now();
        res.json({
            success: true,
            enabled: MHE_WATCH_ENABLED,
            mailProvider: mheMailProviderName(),
            recipients: MHE_WATCH_RECIPIENTS,
            sectionId: MHE_WATCH_SECTION_ID,
            intervalMinutes: MHE_WATCH_INTERVAL_MIN,
            consecutiveFailures: mheWatchConsecutiveFailures,
            scrapeBusy: mheScrapeBusy,
            status: mheWatchStatus,
            snapshot: snap ? {
                updatedAt: snap.updatedAt,
                assignments: Array.isArray(snap.data) ? snap.data.length : 0,
                notifiedRecipients: snap.notifiedRecipients,
                data: Array.isArray(snap.data) ? snap.data.map(i => mheEnrich(i, now)) : []
            } : null
        });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/admin/mhe-watch/test-mail', mheAdminLimiter, async (req, res) => {
    if (!mheAdminAuthorized(req, res)) return;
    const stamp = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
    const html = mheEmailShell({
        headerTitle: 'Test email ✅',
        headerSub: `${escapeHtml(stamp)} (IST)`,
        headerColor: '#4f46e5',
        bodyRows: `<tr><td style="padding:22px 28px;font-size:14px;color:#374151;line-height:1.6;">If you can read this, email delivery from the watcher works (provider: <b>${escapeHtml(mheMailProviderName())}</b>).</td></tr>`
    });
    try {
        await sendMheMail('✅ MHE watcher test email', html, `Test email from the MHE watcher (${stamp} IST). Provider: ${mheMailProviderName()}`);
        res.json({ success: true, provider: mheMailProviderName(), sentTo: MHE_WATCH_RECIPIENTS });
    } catch (error) {
        console.error('[MHE-Watch] Test mail failed:', error.message);
        res.status(500).json({ success: false, provider: mheMailProviderName(), error: error.message });
    }
});

app.post('/api/admin/mhe-watch/run', mheAdminLimiter, async (req, res) => {
    if (!mheAdminAuthorized(req, res)) return;
    if (mheScrapeBusy) {
        return res.status(429).json({ error: 'A scrape is already running. Try again in a minute.' });
    }
    executeMheWatcherRun('manual', { resendWelcome: req.body.resendWelcome === true });
    res.status(202).json({ success: true, message: 'Watcher run started. Check the Render logs or call /api/admin/mhe-watch/status.' });
});

// ============================================================
// OLT ATTENDANCE ENGINE (Via OLT Docker Relays)
// ============================================================

const TERMS = {
    "Term-I": [
        "Business Statistics",
        "Financial Reporting and Analysis",
        "Managerial Communication",
        "Managerial Economics",
        "Marketing Management -I",
        "Micro Organizational Behaviour"
    ],
    "Term-II": [
        "Business Ethics",
        "Corporate Finance",
        "Information Systems for Managers",
        "Macro Economics for Managers",
        "Macro Organizational Behaviour",
        "Marketing Management-II",
        "Operations Research for Managers",
        "The Entrepreneurial Manager"
    ]
};

const attendanceProgress = new Map();

function setAttendanceProgress(userId, step, message, status = 'in_progress', total = 8) {
    if (!userId) return;
    const current = attendanceProgress.get(String(userId));
    const progressTotal = total || (current ? current.total : 8);
    attendanceProgress.set(String(userId), {
        step,
        total: progressTotal,
        message,
        status,
        timestamp: Date.now()
    });
}

function clearAttendanceProgressSoon(userId) {
    if (!userId) return;
    setTimeout(() => attendanceProgress.delete(String(userId)), 15000);
}

setInterval(() => {
    const now = Date.now();
    for (const [id, progress] of attendanceProgress.entries()) {
        if (now - progress.timestamp > 10 * 60 * 1000) attendanceProgress.delete(id);
    }
}, 60 * 1000);

app.get('/api/attendance/progress', authenticateUser, (req, res) => {
    const progress = attendanceProgress.get(String(req.user.id)) || {
        step: 0,
        total: 8,
        message: 'Waiting to start…',
        status: 'idle'
    };
    res.json(progress);
});

async function fetchOltAttendance({ username, password, section, term = "Term-II", onProgress }) {
    const resolvedTerm = Object.prototype.hasOwnProperty.call(TERMS, term) ? term : "Term-II";
    const totalSteps = TERMS[resolvedTerm].length + 2;
    const report = (step, message, status = 'in_progress') => {
        if (typeof onProgress === 'function') onProgress(step, message, status, totalSteps);
    };

    report(1, 'Connecting to OLT portal…');

    const res = await oltRelay.fetchAttendance({ username, password, section, term: resolvedTerm });

    const payload = (res.data && typeof res.data === 'object') ? res.data : {};
    if (res.status !== 200 || !payload.success) {
        console.error('[OLT Relay] Failed:', {
            status: res.status,
            code: payload.code || null
        });
        const err = new Error(payload.error || `OLT relay failed (HTTP ${res.status})`);
        err.code = payload.code || (res.status === 400 ? 'INVALID_CREDS' : res.status === 429 ? 'SERVER_BUSY' : 'RELAY_ERROR');
        throw err;
    }

    const hasAnyRecord = Object.values(payload.results || {}).some(sub => sub.total > 0);
    report(
        totalSteps,
        hasAnyRecord ? 'Done!' : 'Finished, but no matching records were found.',
        'done'
    );

    return payload;
}

app.post('/api/attendance/fetch', authenticateUser, async (req, res) => {
    const userId = req.user.id;
    let totalSteps = 10;
    try {
        const user = await User.findById(userId);
        if (!user || !user.oltUsername || !user.oltPassword) {
            return res.status(400).json({ error: 'No credentials saved' });
        }

        const username = String(user.oltUsername).trim();
        const requestedSection = req.body && req.body.section ? String(req.body.section).trim().toUpperCase() : '';
        const section = ALL_SECTIONS.includes(requestedSection) ? requestedSection : (user.defaultSection || 'A');
        const requestedTerm = (req.body && req.body.term) || user.defaultTerm || 'Term-II';
        const term = Object.prototype.hasOwnProperty.call(TERMS, requestedTerm) ? requestedTerm : 'Term-II';
        totalSteps = TERMS[term].length + 2;

        let password;
        try {
            const decrypted = decryptTextDetailed(user.oltPassword);
            password = decrypted.plaintext;
            if (decrypted.migrated) {
                User.findByIdAndUpdate(userId, { oltPassword: encryptText(password) }).catch(() => {});
            }
        } catch (err) {
            setAttendanceProgress(userId, 0, 'Saved credentials could not be read.', 'error', totalSteps);
            clearAttendanceProgressSoon(userId);
            return res.status(400).json({
                error: 'Your saved OLT credentials could not be read. Please re-enter and save them again.',
                needsCredsReset: true
            });
        }

        const output = await fetchOltAttendance({
            username,
            password,
            section,
            term,
            onProgress: (step, message, status, total) => {
                setAttendanceProgress(userId, step, message, status, total);
            }
        });

        clearAttendanceProgressSoon(userId);
        return res.json(output);
    } catch (error) {
        if (error.code === 'SERVER_BUSY') {
            setAttendanceProgress(userId, 0, error.message, 'error', totalSteps);
            clearAttendanceProgressSoon(userId);
            return res.status(429).json({ error: error.message, source: 'olt-relay' });
        }
        if (error.code === 'INVALID_CREDS') {
            setAttendanceProgress(userId, 0, 'Invalid OLT credentials.', 'error', totalSteps);
            clearAttendanceProgressSoon(userId);
            return res.status(400).json({ error: 'Invalid OLT Credentials' });
        }
        if (error.code === 'CLOUDFLARE_BLOCK' || error.code === 'RELAY_ERROR' || error.code === 'OLT_TIMEOUT') {
            setAttendanceProgress(userId, 0, error.message, 'error', totalSteps);
            clearAttendanceProgressSoon(userId);
            return res.status(502).json({ error: error.message, source: 'olt-relay' });
        }
        if (error.code === 'ECONNABORTED' || error.code === 'ECONNRESET' || error.code === 'ETIMEDOUT') {
            const msg = error.code === 'ECONNRESET'
                ? 'OLT relay restarted mid-request (possible out-of-memory). Please try again.'
                : 'OLT relay timed out. Please try again in a few seconds.';
            console.error('[OLT Relay] Network/Timeout error:', error.code, error.message);
            setAttendanceProgress(userId, 0, msg, 'error', totalSteps);
            clearAttendanceProgressSoon(userId);
            return res.status(504).json({ error: msg, source: 'olt-relay' });
        }
        console.error("OLT Attendance Error:", error.message || error);
        setAttendanceProgress(userId, 0, 'Error connecting to OLT portal.', 'error', totalSteps);
        clearAttendanceProgressSoon(userId);
        return res.status(500).json({ error: error.message || 'Failed to extract attendance data' });
    }
});


// ============================================================
// 4. EXCEL PARSING HELPER FUNCTIONS
// ============================================================

const getCellText = (cell) => {
    if (!cell || cell.value === null || cell.value === undefined) return '';
    if (typeof cell.value === 'object') {
        if (cell.type === ExcelJS.ValueType.Date || cell.value instanceof Date) return cell.value.toISOString();
        if (cell.value.richText) return cell.value.richText.map(rt => rt.text).join('');
        if ('formula' in cell.value || 'sharedFormula' in cell.value) {
            let res = cell.value.result;
            if (res !== undefined && res !== null) {
                if (typeof res === 'object') {
                    if (res.error) return res.error.toString();
                    if (res instanceof Date) return res.toISOString();
                    return JSON.stringify(res);
                }
                return res.toString();
            }
            return '';
        }
        if (cell.value.text) return cell.value.text.toString();
        if (cell.value.error) return cell.value.error.toString();
        try { return JSON.stringify(cell.value); } catch (e) { return ''; }
    }
    return cell.value.toString().trim();
};

const getCellColor = (cell) => {
    if (!cell || !cell.fill) return null;
    if (cell.fill.type === 'pattern' && cell.fill.fgColor) {
        const argb = cell.fill.fgColor.argb;
        if (argb && argb !== 'FFFFFFFF' && argb !== '00000000') {
            if (argb.length === 8) return '#' + argb.substring(2);
            if (argb.length === 6) return '#' + argb;
        }
    }
    return null;
};

const colLetterToNumber = (letters) => {
    let col = 0;
    for (let i = 0; i < letters.length; i++) col = col * 26 + (letters.charCodeAt(i) - 64);
    return col;
};

const parseMergeRange = (rangeStr) => {
    const [start, end] = rangeStr.split(':');
    const m1 = start.match(/^([A-Z]+)(\d+)$/);
    const m2 = (end || start).match(/^([A-Z]+)(\d+)$/);
    if (!m1 || !m2) return null;
    return {
        startCol: colLetterToNumber(m1[1]),
        startRow: parseInt(m1[2], 10),
        endCol: colLetterToNumber(m2[1]),
        endRow: parseInt(m2[2], 10),
    };
};

// ============================================================
// 5. CORE EXTRACTION LOGIC (TIMETABLE)
// ============================================================

const extractSectionData = (workbook, section) => {
    let targetCol = null;
    let sectionEndCol = null;
    let targetSheet = null;
    let headerRowIdx = -1;

    const secRegex = new RegExp(`SECTION\\s*[-|]?\\s*${section.toUpperCase()}\\b`);

    for (const sheet of workbook.worksheets) {
        const merges = (sheet.model && sheet.model.merges) || [];
        for (const rangeStr of merges) {
            const range = parseMergeRange(rangeStr);
            if (!range || range.startRow !== 1) continue;
            const titleCell = sheet.getCell(range.startRow, range.startCol);
            const text = getCellText(titleCell).toUpperCase().replace(/\s+/g, ' ');

            if (secRegex.test(text)) {
                targetSheet = sheet;
                targetCol = range.startCol;
                sectionEndCol = range.endCol;
                break;
            }
        }
        if (targetCol) break;
    }

    if (!targetCol) {
        for (const sheet of workbook.worksheets) {
            let sheetHeaderRowIdx = -1;
            let dayDateCols = [];

            sheet.eachRow((row, rowNumber) => {
                if (sheetHeaderRowIdx !== -1 && rowNumber > sheetHeaderRowIdx) return;
                row.eachCell((cell, colNumber) => {
                    const text = getCellText(cell).toUpperCase().replace(/\s+/g, ' ');
                    if (text.includes('DAY AND DATE') || text.includes('DAY & DATE')) {
                        sheetHeaderRowIdx = rowNumber;
                        dayDateCols.push(colNumber);
                    }
                });
            });

            if (sheetHeaderRowIdx !== -1 && dayDateCols.length > 0) {
                dayDateCols.sort((a, b) => a - b);
                const secIdx = section.toUpperCase().charCodeAt(0) - 65;
                if (secIdx >= 0 && secIdx < dayDateCols.length) {
                    targetCol = dayDateCols[secIdx];
                    sectionEndCol = secIdx + 1 < dayDateCols.length ? dayDateCols[secIdx + 1] - 1 : targetCol + 9;
                    targetSheet = sheet;
                    headerRowIdx = sheetHeaderRowIdx;
                    break;
                }
            }
        }
    }

    if (!targetCol || !targetSheet) return null;
    const sheet = targetSheet;

    if (headerRowIdx === -1) {
        headerRowIdx = 2;
        for (let r = 1; r <= 6; r++) {
            const row = sheet.getRow(r);
            let found = false;
            for (let c = targetCol; c <= sectionEndCol; c++) {
                const text = getCellText(row.getCell(c)).toUpperCase().replace(/\s+/g, ' ');
                if (text.includes('DAY AND DATE') || text.includes('DAY & DATE')) {
                    found = true;
                    break;
                }
            }
            if (found) { headerRowIdx = r; break; }
        }
    }

    let timeHeaderRowIdx = headerRowIdx;
    const countTimes = (r) => {
        if (!r) return 0;
        let count = 0;
        for (let c = targetCol + 1; c <= sectionEndCol; c++) {
            const txt = getCellText(r.getCell(c)).toLowerCase();
            if (txt.includes('am') || txt.includes('pm') || /\d{1,2}:\d{2}/.test(txt)) count++;
        }
        return count;
    };

    const r1 = sheet.getRow(headerRowIdx);
    const r2 = sheet.getRow(headerRowIdx + 1);
    const r3 = sheet.getRow(headerRowIdx + 2);

    if (countTimes(r1) < 2) {
        if (countTimes(r2) >= 2) timeHeaderRowIdx = headerRowIdx + 1;
        else if (countTimes(r3) >= 2) timeHeaderRowIdx = headerRowIdx + 2;
    }

    const colsSpan = sectionEndCol - targetCol + 1;
    const timeHeaders = [];
    for (let c = 0; c < colsSpan; c++) {
        let th = getCellText(sheet.getCell(timeHeaderRowIdx, targetCol + c));
        if (!th) th = getCellText(sheet.getCell(headerRowIdx, targetCol + c));
        timeHeaders.push(th);
    }

    const timetable = [];
    let summaryStartIndex = -1;

    sheet.eachRow((row, rowNumber) => {
        if (rowNumber <= Math.max(headerRowIdx, timeHeaderRowIdx)) return;

        if (summaryStartIndex === -1) {
            const c1 = getCellText(row.getCell(1)).toLowerCase();
            const c2 = getCellText(row.getCell(2)).toLowerCase();
            const t1 = getCellText(row.getCell(targetCol)).toLowerCase();

            if (c1.includes('course') || c2.includes('actual teaching') || c1.includes('actual teaching') ||
                t1.includes('course') || t1.includes('actual teaching')) {
                summaryStartIndex = rowNumber;
            }
        }

        if (summaryStartIndex === -1) {
            const dateStr = getCellText(row.getCell(targetCol)).trim();
            if (!dateStr) return;

            let isoDate = null;
            let dayStrParsed = '';

            const dayMatch = dateStr.match(/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)/i);
            const yearMatch = dateStr.match(/(202\d)/);
            const dayExtract = dateStr.match(/\b(\d{1,2})\b/);
            const monthExtract = dateStr.match(/(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)/i);

            if (yearMatch && dayExtract && monthExtract) {
                const dd = dayExtract[1].padStart(2, '0');
                const monthMap = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12' };
                const mm = monthMap[monthExtract[1].toLowerCase()];
                const yyyy = yearMatch[1];
                isoDate = `${yyyy}-${mm}-${dd}`;
                if (dayMatch) dayStrParsed = dayMatch[1];
            } else {
                const fallbackDate = new Date(dateStr);
                if (!isNaN(fallbackDate.getTime())) {
                    isoDate = fallbackDate.toISOString().split('T')[0];
                    dayStrParsed = fallbackDate.toLocaleDateString('en-US', { weekday: 'short' });
                }
            }

            if (isoDate) {
                const dayStr = getCellText(row.getCell(targetCol + 1));
                const dayEntry = { date: dateStr, day: dayStr || dayStrParsed || 'Day', isoDate, classes: [] };

                for (let c = 2; c < colsSpan; c++) {
                    const cell = row.getCell(targetCol + c);
                    const subjectStr = getCellText(cell);
                    let slotTime = timeHeaders[c] ? timeHeaders[c].replace(/(\r\n|\n|\r)/gm, " ").trim() : 'Event';

                    if (slotTime.toLowerCase() === 'remarks') slotTime = 'Remarks / Event';

                    if (subjectStr !== '') {
                        let subject = subjectStr;
                        let prof = '';
                        const bracketMatch = subjectStr.match(/(.*)\[(.*)\]/);
                        if (bracketMatch) {
                            subject = bracketMatch[1].trim();
                            prof = bracketMatch[2].trim();
                        }

                        const bgColor = getCellColor(cell);
                        let status = null;
                        if (bgColor) {
                            const lowerColor = bgColor.toLowerCase();
                            if (lowerColor.includes('eb3223') || lowerColor.includes('ff0000')) status = 'Cancelled';
                            else if (lowerColor.includes('00b0f0') || lowerColor.includes('00a2e8')) status = 'Make-up Session';
                            else status = 'Special Event';
                        }
                        dayEntry.classes.push({ time: slotTime, subject, prof, raw: subjectStr, color: bgColor, status });
                    }
                }
                if (dayEntry.classes.length > 0) timetable.push(dayEntry);
            }
        }
    });

    timetable.sort((a, b) => a.isoDate.localeCompare(b.isoDate));
    const subjectSessionCounter = {};
    timetable.forEach(dayEntry => {
        dayEntry.classes.forEach(cls => {
            const isRemark = cls.time && cls.time.toLowerCase().includes('remarks');
            if (isRemark || !cls.subject) return;
            if (cls.status === 'Cancelled') return;

            const key = cls.subject.trim().toLowerCase();
            subjectSessionCounter[key] = (subjectSessionCounter[key] || 0) + 1;
            cls.sessionNumber = subjectSessionCounter[key];
        });
    });

    const summaryData = { headers: [], rows: [] };
    if (summaryStartIndex !== -1) {
        let actualTeachingCol = -1;
        let minDistance = 9999;

        sheet.getRow(summaryStartIndex).eachCell((cell, colNum) => {
            const cellText = getCellText(cell).toLowerCase();
            if (cellText.includes('actual teaching')) {
                const dist = Math.abs(colNum - targetCol);
                if (dist < minDistance) { minDistance = dist; actualTeachingCol = colNum; }
            }
        });

        if (actualTeachingCol !== -1) {
            summaryData.headers = ['Course', 'Actual Teaching', 'Pre-Mid', 'Post-Mid', 'Guest Speaker', 'Total'];
            sheet.eachRow((row, rowNumber) => {
                if (rowNumber > summaryStartIndex) {
                    const course = getCellText(row.getCell(actualTeachingCol - 1));
                    const actualTeaching = getCellText(row.getCell(actualTeachingCol));
                    const preMid = getCellText(row.getCell(actualTeachingCol + 1));
                    const postMid = getCellText(row.getCell(actualTeachingCol + 2));
                    const guestSpeaker = getCellText(row.getCell(actualTeachingCol + 3));
                    const total = getCellText(row.getCell(actualTeachingCol + 4));

                    if (course && course.trim() !== '' && !course.toLowerCase().includes('class cancelled') && !course.toLowerCase().includes('make up session') && !course.toLowerCase().includes('course')) {
                        summaryData.rows.push([course, actualTeaching, preMid, postMid, guestSpeaker, total]);
                    }
                }
            });
        }
    }

    return { timetable, summary: summaryData };
};

// ============================================================
// 6. SAFE RECURSIVE BACKGROUND POLLING
// ============================================================

let globalCache = {};
let lastFetchTime = 0;
let isFetching = false;
let activeFetchPromise = null;
const CACHE_TTL_MS = 10 * 60 * 1000;

const updateCache = async () => {
    if (isFetching) return activeFetchPromise;
    isFetching = true;

    activeFetchPromise = (async () => {
        let response = null;
        let buffer = null;
        let workbook = null;

        try {
            console.log("[Cache] Downloading Excel sheet...");

            const bridgeUrl = "https://script.google.com/macros/s/AKfycbzqdMacopeFnXZmc9MgnN2cdTyZjIqCbMyDUQvx6VAMounnDswc88hmu5vOmhLZSmTfgw/exec";
            response = await axios.get(bridgeUrl, { responseType: 'text' });

            buffer = Buffer.from(response.data, 'base64');

            response.data = null;
            response = null;

            workbook = new ExcelJS.Workbook();
            await workbook.xlsx.load(buffer);

            buffer = null;

            const newCache = {};
            for (const sec of ALL_SECTIONS) {
                const data = extractSectionData(workbook, sec);
                if (data) newCache[sec] = data;
            }

            workbook = null;

            globalCache = newCache;
            lastFetchTime = Date.now();
            console.log("[Cache] Update successful. Memory cleared.");
            return globalCache;
        } catch (error) {
            console.error("[Cache Error] Failed to update:", error.message);
            throw error;
        } finally {
            response = null;
            buffer = null;
            workbook = null;

            isFetching = false;
            activeFetchPromise = null;
        }
    })();

    return activeFetchPromise;
};

const runBackgroundDaemon = async () => {
    try {
        if (!await isActiveBackend()) return;
        await updateCache();
    } catch (e) {
        console.error("Daemon error:", e.message);
    } finally {
        setTimeout(runBackgroundDaemon, CACHE_TTL_MS);
    }
};

app.get('/api/timetable/:section', authenticateUser, async (req, res) => {
    const section = req.params.section.toUpperCase();
    const forceRefresh = req.query.force === 'true';

    const buildMeta = () => ({
        lastFetchTime,
        nextRefreshTime: lastFetchTime + CACHE_TTL_MS,
        cacheTTLMs: CACHE_TTL_MS
    });

    try {
        if (forceRefresh) {
            await updateCache();
            return res.json({ ...globalCache[section], meta: buildMeta() });
        }

        if (globalCache[section]) {
            const eTag = `W/"${lastFetchTime}"`;
            res.setHeader('ETag', eTag);
            res.setHeader('Cache-Control', 'public, max-age=60');

            if (req.headers['if-none-match'] === eTag) {
                return res.status(304).end();
            }

            return res.json({ ...globalCache[section], meta: buildMeta() });
        }

        console.log(`[Cache] Empty memory. User must wait for initial download.`);
        await updateCache();

        if (globalCache[section]) {
            const eTag = `W/"${lastFetchTime}"`;
            res.setHeader('ETag', eTag);
            return res.json({ ...globalCache[section], meta: buildMeta() });
        } else {
            return res.status(404).json({ error: `Section ${section} not found in ERP data.` });
        }

    } catch (error) {
        if (globalCache[section]) {
            return res.json({ ...globalCache[section], meta: buildMeta() });
        }
        res.status(500).json({ error: 'Failed to fetch timetable data' });
    }
});

// ============================================================
// 8. SELF-PING & STARTUP FAILOVER CHECK
// ============================================================

const PORT = process.env.PORT || 5000;
const PING_URL_1 = process.env.RENDER_EXTERNAL_URL || process.env.PING_URL || `http://localhost:${PORT}`;
let pingCount = 0;

const pingServer = async () => {
    try {
        if (!await isActiveBackend()) {
            // If the peer is suspended/down, let verifyTakeover safely promote this instance
            if (backendRole === 'primary' || backendRole === 'secondary') {
                await verifyTakeover(backendRole).catch(() => {});
            }
            if (!await isActiveBackend()) return;
        }
        const [resp1, relay] = await Promise.all([axios.get(PING_URL_1), oltRelay.ping()]);

        pingCount++;
        console.log(`[Self-Ping_URL BACKEND] Count: ${pingCount} | Status: ${resp1.data}`);
        console.log(`[Self-Ping_URL DOCKER] Count: ${pingCount} | Active: ${relay || oltRelay.active}`);
    } catch (error) {
        console.error(`[Self-Ping Error]:`, error.message);
    }
};

const PING_INTERVAL_MS = 240000;

app.listen(PORT, () => {
    console.log(`Server running on port ${PORT} (role: ${backendRole || 'standalone'})`);

    mongoose.connection.asPromise()
        .then(async () => {
            if (backendRole && !(await isActiveBackend())) {
                await verifyTakeover(backendRole).catch(() => {});
            }
            if (await isActiveBackend()) {
                await oltRelay.ping();
            }
        })
        .catch(error => console.warn('[Startup Routing Check] Failed:', error.message));

    runBackgroundDaemon();
    startMheWatcher();
    setInterval(pingServer, PING_INTERVAL_MS);
});


// require("dotenv").config();
// const express = require('express');
// const cors = require('cors');
// const axios = require('axios');
// const { createOltRelay } = require('./oltRelay');
// const ExcelJS = require('exceljs');
// const mongoose = require('mongoose');
// const { OAuth2Client } = require('google-auth-library');
// const jwt = require('jsonwebtoken');
// const crypto = require('crypto');
// const { chromium } = require('playwright');

// // Security middlewares
// const helmet = require('helmet');
// const rateLimit = require('express-rate-limit');
// const mongoSanitize = require('express-mongo-sanitize');
// const xss = require('xss-clean');

// const app = express();

// // --- SECURITY MIDDLEWARE ---

// app.set('trust proxy', 1);

// app.use(helmet());
// app.use(cors({
//     origin: process.env.FRONTEND_URL || '*',
//     methods: ['GET', 'POST'],
//     credentials: true
// }));
// app.use(express.json({ limit: '15kb' }));
// app.use(express.urlencoded({ extended: true, limit: '15kb' }));

// app.use((req, res, next) => {
//     Object.defineProperty(req, 'query', {
//         configurable: true,
//         enumerable: true,
//         writable: true,
//         value: req.query
//     });
//     next();
// });

// app.use(mongoSanitize());

// // Skip xss-clean on routes that carry raw passwords so characters like < or > are not mutated
// const PASSWORD_ROUTES = new Set([
//     '/api/user/olt-credentials',
//     '/api/assignments/fetch',
//     '/api/admin/data',
//     '/api/admin/user-details',
//     '/api/admin/insights',
//     '/api/admin/mhe-watch/status',
//     '/api/admin/mhe-watch/test-mail',
//     '/api/admin/mhe-watch/run'
// ]);
// const xssMiddleware = xss();
// app.use((req, res, next) => {
//     if (PASSWORD_ROUTES.has(req.path)) return next();
//     return xssMiddleware(req, res, next);
// });

// const globalLimiter = rateLimit({
//     windowMs: 15 * 60 * 1000,
//     max: 150,
//     message: { error: "Too many requests from this IP, please try again after 15 minutes." },
//     standardHeaders: true,
//     legacyHeaders: false,
// });
// app.use('/api', globalLimiter);

// const strictLimiter = rateLimit({
//     windowMs: 60 * 60 * 1000,
//     max: 15,
//     message: { error: "Too many authorization attempts from this IP, please try again after an hour." }
// });

// // --- 1. MONGODB CONNECTION & SCHEMAS ---
// const MONGO_URI = process.env.MONGO_URI;
// const backendUrls = {
//     primary: 'https://iimt-7iy6.onrender.com',
//     secondary: 'https://iimt-yfro.onrender.com'
// };
// const backendRole = process.env.BACKEND_ROLE || Object.keys(backendUrls).find(
//     name => backendUrls[name] === process.env.RENDER_EXTERNAL_URL?.replace(/\/+$/, '')
// );
// const routingStore = () => mongoose.connection.db.collection('backendRouting');
// const routeKey = { _id: 'active' };

// app.get('/health/ready', async (req, res) => {
//     res.set('Cache-Control', 'no-store');
//     try {
//         if (mongoose.connection.readyState !== 1) throw new Error('Disconnected');
//         const route = await routingStore().findOne(routeKey);
//         res.json({ ready: true, active: route?.active ?? 'primary', oltRelay: oltRelay.active });
//     } catch {
//         res.status(503).json({ ready: false });
//     }
// });

// // Only the live standby can promote itself. The caller cannot choose a
// // destination or supply a URL. Coalesce reports and check the peer ourselves.
// let takeover;
// async function verifyTakeover() {
//     const db = routingStore();
//     const peer = backendRole === 'primary' ? 'secondary' : 'primary';
//     const route = await db.findOne(routeKey);
//     if ((route?.active ?? 'primary') !== peer) return backendRole;
//     if (route?.checkAfter > new Date()) return peer;

//     try {
//         const response = await fetch(backendUrls[peer] + '/health/ready', {
//             signal: AbortSignal.timeout(8000), redirect: 'error'
//         });
//         if (response.ok && (await response.json()).ready === true) return peer;
//     } catch { /* Peer unreachable. */ }

//     if (!route) {
//         await db.updateOne(routeKey, { $setOnInsert: { active: 'primary', revision: 0 } }, { upsert: true });
//     }
//     const result = await db.updateOne({
//         ...routeKey, active: peer, revision: route?.revision ?? 0,
//         $or: [{ checkAfter: { $exists: false } }, { checkAfter: { $lte: new Date() } }]
//     }, {
//         $set: { active: backendRole, switchedAt: new Date(), checking: false, checkAfter: new Date(Date.now() + 10000) },
//         $inc: { revision: 1 }
//     });
//     return result.modifiedCount ? backendRole : (await db.findOne(routeKey)).active;
// }

// app.post('/health/takeover', rateLimit({ windowMs: 60000, max: 10 }), async (req, res) => {
//     if (!Object.hasOwn(backendUrls, backendRole) || mongoose.connection.readyState !== 1) {
//         return res.sendStatus(503);
//     }
//     takeover ??= verifyTakeover().finally(() => { takeover = undefined; });
//     res.json({ active: await takeover });
// });

// async function isActiveBackend() {
//     if (!backendRole) return true; // standalone development
//     await mongoose.connection.asPromise();
//     const route = await routingStore().findOne(routeKey);
//     return backendRole === (route?.active ?? 'primary');
// }

// console.log("Trying to connect with the DB...");
// mongoose.connect(MONGO_URI)
//     .then(() => console.log('Connected to MongoDB'))
//     .catch((err) => console.error('MongoDB connection error:', err));

// const ALL_SECTIONS = ['A', 'B', 'C', 'D', 'E', 'F', 'G'];

// const userSchema = new mongoose.Schema({
//     name: String,
//     email: { type: String, unique: true, required: true },
//     picture: String,
//     defaultSection: { type: String, enum: ALL_SECTIONS, default: 'A' },
//     defaultTerm: { type: String, enum: ['Term-I', 'Term-II'], default: 'Term-II' },
//     lastActive: { type: Date, default: Date.now },
//     createdAt: { type: Date, default: Date.now },
//     oltUsername: { type: String, default: '' },
//     oltPassword: { type: String, default: '' }
// });
// const User = mongoose.model('User', userSchema);

// const feedbackSchema = new mongoose.Schema({
//     userEmail: String,
//     userName: String,
//     message: { type: String, maxlength: 1000 },
//     createdAt: { type: Date, default: Date.now }
// });
// const Feedback = mongoose.model('Feedback', feedbackSchema);

// const todoSchema = new mongoose.Schema({
//     userEmail: { type: String, required: true, index: true },
//     date: { type: String, required: true },
//     section: { type: String, required: true },
//     subject: { type: String, required: true },
//     tasks: [{
//         id: String,
//         text: String,
//         isCompleted: Boolean
//     }]
// });
// todoSchema.index({ userEmail: 1, date: 1, section: 1, subject: 1 }, { unique: true });
// const Todo = mongoose.model('Todo', todoSchema);

// // --- ANALYTICS & TRAFFIC SCHEMAS ---
// const trafficLogSchema = new mongoose.Schema({
//     endpoint: String,
//     method: String,
//     timestamp: { type: Date, default: Date.now, expires: '30d' }
// });
// const TrafficLog = mongoose.model('TrafficLog', trafficLogSchema);

// const analyticsEventSchema = new mongoose.Schema({
//     userEmail: String,
//     eventType: String,
//     eventName: String,
//     metadata: mongoose.Schema.Types.Mixed,
//     timestamp: { type: Date, default: Date.now, expires: '90d' }
// });
// const AnalyticsEvent = mongoose.model('AnalyticsEvent', analyticsEventSchema);

// // --- MHE WATCHER SNAPSHOT SCHEMA ---
// const mheSnapshotSchema = new mongoose.Schema({
//     key: { type: String, required: true, unique: true },
//     hash: { type: String, default: '' },
//     data: { type: mongoose.Schema.Types.Mixed, default: [] },
//     notifiedRecipients: { type: [String], default: [] },
//     passedNotified: { type: [String], default: [] },
//     passedInit: { type: Boolean, default: false },
//     updatedAt: { type: Date, default: Date.now }
// });
// const MheSnapshot = mongoose.model('MheSnapshot', mheSnapshotSchema);

// // --- MHE WATCHER HISTORY ---
// const mheHistorySchema = new mongoose.Schema({
//     key: { type: String, required: true, index: true },
//     hash: String,
//     data: { type: mongoose.Schema.Types.Mixed, default: [] },
//     diff: { type: mongoose.Schema.Types.Mixed, default: null },
//     emailSent: { type: Boolean, default: false },
//     kind: { type: String, default: 'change' },
//     createdAt: { type: Date, default: Date.now, expires: '180d' }
// });
// const MheStateHistory = mongoose.model('MheStateHistory', mheHistorySchema);

// // --- ENCRYPTION LOGIC FOR CREDENTIALS ---
// const ALGORITHM = 'aes-256-cbc';

// const CANDIDATE_SECRETS = [
//     process.env.JWT_SECRET || 'iimtrichy_fallback_secret',
//     'iimtrichy_fallback_secret',
// ].filter((v, i, arr) => v && arr.indexOf(v) === i);

// const CANDIDATE_KEYS = CANDIDATE_SECRETS.map(secret => crypto.scryptSync(secret, 'salt', 32));
// const ENCRYPTION_KEY = CANDIDATE_KEYS[0];

// function encryptText(text) {
//     if (!text) return '';
//     const iv = crypto.randomBytes(16);
//     const cipher = crypto.createCipheriv(ALGORITHM, ENCRYPTION_KEY, iv);
//     let encrypted = cipher.update(text, 'utf8', 'hex');
//     encrypted += cipher.final('hex');
//     return `${iv.toString('hex')}:${encrypted}`;
// }

// function decryptWithKey(text, key) {
//     const parts = text.split(':');
//     if (parts.length !== 2) throw new Error('Malformed ciphertext');
//     const iv = Buffer.from(parts[0], 'hex');
//     const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
//     let decrypted = decipher.update(parts[1], 'hex', 'utf8');
//     decrypted += decipher.final('utf8');
//     return decrypted;
// }

// function decryptTextDetailed(text) {
//     if (!text) return { plaintext: '', migrated: false };
//     let lastErr = null;
//     for (let i = 0; i < CANDIDATE_KEYS.length; i++) {
//         try {
//             const plaintext = decryptWithKey(text, CANDIDATE_KEYS[i]);
//             return { plaintext, migrated: i > 0 };
//         } catch (err) {
//             lastErr = err;
//         }
//     }
//     throw lastErr || new Error('Unable to decrypt with any known key');
// }

// function decryptText(text) {
//     try {
//         return decryptTextDetailed(text).plaintext;
//     } catch (err) {
//         return '';
//     }
// }

// function parseProxyConfig(proxyUrl) {
//     if (!proxyUrl) return undefined;
//     try {
//         const u = new URL(proxyUrl);
//         const cfg = { server: `${u.protocol}//${u.hostname}${u.port ? ':' + u.port : ''}` };
//         if (u.username) cfg.username = decodeURIComponent(u.username);
//         if (u.password) cfg.password = decodeURIComponent(u.password);
//         return cfg;
//     } catch (e) {
//         return { server: proxyUrl };
//     }
// }

// // --- 2. GOOGLE AUTH SETUP ---
// const GOOGLE_CLIENT_ID = '22723173918-29qq25jdlpd7kmoeuk8682p0if6vm4gb.apps.googleusercontent.com';
// const client = new OAuth2Client(GOOGLE_CLIENT_ID);
// const JWT_SECRET = process.env.JWT_SECRET || 'fallback_secret_do_not_use_in_prod';

// // --- AUTHENTICATION & TRAFFIC MIDDLEWARE ---
// app.use((req, res, next) => {
//     if (req.path.startsWith('/api') && !req.path.includes('/admin') && !req.path.includes('/analytics') && !req.path.includes('/attendance/progress')) {
//         TrafficLog.create({ endpoint: req.path, method: req.method }).catch(() => {});
//     }
//     next();
// });

// const authenticateUser = (req, res, next) => {
//     const authHeader = req.headers.authorization;
//     if (!authHeader || !authHeader.startsWith('Bearer ')) {
//         return res.status(401).json({ error: 'Unauthorized Access.' });
//     }
//     const token = authHeader.split(' ')[1];
//     try {
//         const decoded = jwt.verify(token, JWT_SECRET);
//         req.user = decoded;
//         User.findByIdAndUpdate(decoded.id, { lastActive: new Date() }).catch(() => {});
//         next();
//     } catch (error) {
//         return res.status(401).json({ error: 'Unauthorized: Invalid or expired token.' });
//     }
// };

// // --- 3. AUTHENTICATION & CORE ROUTES ---
// app.get("/", async (req, res) => {
//     return res.json("Backend is running blazingly fast 🚀");
// });

// app.post('/api/auth/google', strictLimiter, async (req, res) => {
//     const { token } = req.body;
//     try {
//         const ticket = await client.verifyIdToken({
//             idToken: token,
//             audience: GOOGLE_CLIENT_ID,
//         });
//         const payload = ticket.getPayload();
//         const { email, name, picture } = payload;

//         if (!email.endsWith('@iimtrichy.ac.in')) {
//             return res.status(403).json({ error: 'Access denied. Please use your @iimtrichy.ac.in email.' });
//         }

//         let user = await User.findOne({ email });
//         if (!user) {
//             user = new User({ name, email, picture, lastActive: new Date() });
//             await user.save();
//             console.log(`New user registered: ${email}`);
//             AnalyticsEvent.create({ userEmail: email, eventType: 'auth', eventName: 'new_signup' }).catch(() => {});
//         } else {
//             user.lastActive = new Date();
//             await user.save();
//             AnalyticsEvent.create({ userEmail: email, eventType: 'auth', eventName: 'app_opened' }).catch(() => {});
//         }

//         const sessionToken = jwt.sign(
//             { id: user._id, email: user.email, name: user.name },
//             JWT_SECRET,
//             { expiresIn: '60d' }
//         );

//         const userObj = user.toObject();
//         userObj.hasOltCreds = !!(userObj.oltUsername && userObj.oltPassword);
//         delete userObj.oltPassword;

//         res.json({ message: 'Login successful', user: userObj, token: sessionToken });
//     } catch (error) {
//         console.error('Auth Error:', error);
//         res.status(401).json({ error: 'Invalid or expired Google token' });
//     }
// });

// app.get('/api/user/me', authenticateUser, async (req, res) => {
//     try {
//         const user = await User.findById(req.user.id).select('-__v');
//         if (!user) return res.status(404).json({ error: 'User not found.' });

//         const userObj = user.toObject();
//         userObj.hasOltCreds = !!(userObj.oltUsername && userObj.oltPassword);
//         delete userObj.oltPassword;

//         res.json({ user: userObj });
//     } catch (error) {
//         res.status(500).json({ error: 'Server error fetching profile.' });
//     }
// });

// app.post('/api/user/section', authenticateUser, async (req, res) => {
//     const { section } = req.body;
//     if (!section || !ALL_SECTIONS.includes(String(section).toUpperCase())) {
//         return res.status(400).json({ error: 'Invalid section.' });
//     }
//     try {
//         const user = await User.findByIdAndUpdate(
//             req.user.id,
//             { defaultSection: String(section).toUpperCase() },
//             { returnDocument: 'after' }
//         ).select('-__v');
//         res.json({ success: true, user });
//     } catch (error) {
//         res.status(500).json({ error: 'Server error saving section preference.' });
//     }
// });

// app.post('/api/user/term', authenticateUser, async (req, res) => {
//     const { term } = req.body;
//     if (!term || !['Term-I', 'Term-II'].includes(term)) {
//         return res.status(400).json({ error: 'Invalid term.' });
//     }
//     try {
//         const user = await User.findByIdAndUpdate(
//             req.user.id,
//             { defaultTerm: term },
//             { returnDocument: 'after' }
//         ).select('-__v');
//         res.json({ success: true, user });
//     } catch (error) {
//         res.status(500).json({ error: 'Server error saving term preference.' });
//     }
// });

// app.post('/api/user/olt-credentials', authenticateUser, async (req, res) => {
//     try {
//         const { username, password } = req.body;
//         await User.findByIdAndUpdate(req.user.id, {
//             oltUsername: String(username || '').trim(),
//             oltPassword: encryptText(String(password || ''))
//         });
//         AnalyticsEvent.create({ userEmail: req.user.email, eventType: 'action', eventName: 'save_olt_creds' }).catch(() => {});
//         res.json({ success: true });
//     } catch (error) {
//         res.status(500).json({ error: 'Failed to save credentials' });
//     }
// });

// app.post('/api/feedback', authenticateUser, async (req, res) => {
//     const { message } = req.body;
//     const email = req.user.email;
//     const name = req.user.name;

//     if (!message) return res.status(400).json({ error: "Missing required fields" });
//     if (message.length > 1000) return res.status(400).json({ error: "Message too long." });

//     try {
//         const newFeedback = new Feedback({ userEmail: email, userName: name, message });
//         await newFeedback.save();
//         AnalyticsEvent.create({ userEmail: email, eventType: 'action', eventName: 'submit_feedback' }).catch(() => {});
//         res.json({ success: true, message: "Feedback submitted successfully." });
//     } catch (error) {
//         console.error("Feedback Error:", error);
//         res.status(500).json({ error: "Server error saving feedback." });
//     }
// });

// app.post('/api/analytics', authenticateUser, async (req, res) => {
//     const { eventType, eventName, metadata } = req.body;
//     try {
//         await AnalyticsEvent.create({
//             userEmail: req.user.email,
//             eventType: eventType || 'interaction',
//             eventName: eventName || 'unknown',
//             metadata: metadata || {}
//         });
//         res.json({ success: true });
//     } catch (error) {
//         res.status(500).json({ error: 'Failed to log event' });
//     }
// });

// const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';
// app.post('/api/admin/data', strictLimiter, async (req, res) => {
//     const { password } = req.body;
//     if (password !== ADMIN_PASSWORD) {
//         return res.status(401).json({ error: "Unauthorized. Incorrect password." });
//     }
//     try {
//         const feedbacks = await Feedback.find().sort({ createdAt: -1 });
//         const users = await User.find().sort({ lastActive: -1 }).select('-__v -oltPassword');

//         const oltUsersCount = await User.countDocuments({ oltUsername: { $exists: true, $ne: '' } });

//         const dauData = await AnalyticsEvent.aggregate([
//             { $match: { timestamp: { $gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) } } },
//             { $group: { _id: { $dateToString: { format: "%Y-%m-%d", date: "$timestamp" } }, uniqueUsers: { $addToSet: "$userEmail" } } },
//             { $project: { date: "$_id", count: { $size: "$uniqueUsers" } } },
//             { $sort: { date: 1 } }
//         ]);

//         const trafficData = await TrafficLog.aggregate([
//             { $match: { timestamp: { $gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) } } },
//             { $group: { _id: { $dateToString: { format: "%Y-%m-%d", date: "$timestamp" } }, hits: { $sum: 1 } } },
//             { $project: { date: "$_id", hits: 1 } },
//             { $sort: { date: 1 } }
//         ]);

//         const featureUsage = await AnalyticsEvent.aggregate([
//             { $match: { eventType: 'tab_click' } },
//             { $group: { _id: "$eventName", clicks: { $sum: 1 } } },
//             { $sort: { clicks: -1 } }
//         ]);

//         const interactions = await AnalyticsEvent.aggregate([
//             { $match: { eventType: 'button_click' } },
//             { $group: { _id: "$eventName", count: { $sum: 1 } } },
//             { $sort: { count: -1 } },
//             { $limit: 10 }
//         ]);

//         res.json({
//             success: true,
//             feedbacks,
//             users,
//             analytics: {
//                 dau: dauData,
//                 traffic: trafficData,
//                 features: featureUsage,
//                 interactions,
//                 oltUsersCount
//             }
//         });
//     } catch (error) {
//         console.error("Admin Error:", error);
//         res.status(500).json({ error: "Server error fetching admin data." });
//     }
// });


// // Live architecture routing status for Admin Control Room
// app.post('/api/admin/routing-status', async (req, res) => {
//     try {
//         // Match your existing admin password verification
//         if (!req.body?.password || req.body.password !== process.env.ADMIN_PASSWORD) {
//             return res.status(401).json({ error: 'Invalid admin password' });
//         }

//         // Read your persisted/in-memory failover selections (adjust variable/model names if different)
//         // Example assumes SystemConfig stores { activeBackend: 'primary'|'secondary', activeDocker: 'primary'|'secondary' }
//         const cfg = (typeof SystemConfig !== 'undefined')
//             ? await SystemConfig.findOne().lean().catch(() => null)
//             : null;

//         const activeBackend = (cfg?.activeBackend || process.env.ACTIVE_BACKEND || 'primary').toLowerCase();
//         const servingInstance = (process.env.INSTANCE_ROLE || activeBackend).toLowerCase();
//         const activeDocker = (cfg?.activeDocker || cfg?.activeRelay || process.env.ACTIVE_DOCKER || 'primary').toLowerCase();

//         // Optional quick latency probe to active Docker relay
//         let dockerReachable = null;
//         let dockerLatencyMs = null;
//         if (typeof oltRelay?.ping === 'function') {
//             const t0 = Date.now();
//             try {
//                 await oltRelay.ping();
//                 dockerReachable = true;
//                 dockerLatencyMs = Date.now() - t0;
//             } catch {
//                 dockerReachable = false;
//             }
//         }

//         res.json({
//             activeBackend,                 // 'primary' | 'secondary'
//             servingInstance,               // which API instance actually answered this request
//             activeDocker,                  // 'primary' | 'secondary'
//             backendUrls: {
//                 primary: process.env.PRIMARY_API_URL || 'https://iimt-7iy6.onrender.com',
//                 secondary: process.env.SECONDARY_API_URL || 'https://iimt-yfro.onrender.com'
//             },
//             dockerUrls: {
//                 primary: process.env.PRIMARY_DOCKER_URL || 'Primary Docker Relay',
//                 secondary: process.env.SECONDARY_DOCKER_URL || 'Secondary Docker Relay'
//             },
//             mongo: {
//                 connected: mongoose.connection.readyState === 1,
//                 dbName: mongoose.connection.name || 'Shared MongoDB'
//             },
//             dockerHealth: {
//                 reachable: dockerReachable,
//                 latencyMs: dockerLatencyMs
//             },
//             olt: {
//                 target: 'IIM Trichy OLT',
//                 url: process.env.OLT_BASE_URL || 'OLT Portal'
//             },
//             checkedAt: new Date().toISOString()
//         });
//     } catch (err) {
//         res.status(500).json({ error: err.message || 'Failed to read routing status' });
//     }
// });

// app.post('/api/admin/user-details', strictLimiter, async (req, res) => {
//     const { password, email } = req.body;
//     if (password !== ADMIN_PASSWORD) {
//         return res.status(401).json({ error: "Unauthorized. Incorrect password." });
//     }

//     try {
//         const user = await User.findOne({ email }).select('-__v -oltPassword');
//         if (!user) return res.status(404).json({ error: "User not found" });

//         const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

//         const activityRaw = await AnalyticsEvent.aggregate([
//             { $match: { userEmail: email, timestamp: { $gte: sevenDaysAgo } } },
//             {
//                 $group: {
//                     _id: { $dateToString: { format: "%Y-%m-%d", date: "$timestamp", timezone: "Asia/Kolkata" } },
//                     count: { $sum: 1 }
//                 }
//             },
//             { $sort: { _id: 1 } }
//         ]);

//         const recentEventsRaw = await AnalyticsEvent.find({ userEmail: email })
//             .sort({ timestamp: -1 })
//             .limit(150);

//         res.json({
//             success: true,
//             user,
//             activityRaw,
//             recentEventsRaw
//         });
//     } catch (error) {
//         console.error("User Details Error:", error);
//         res.status(500).json({ error: "Server error fetching user details." });
//     }
// });

// app.get('/api/todos', authenticateUser, async (req, res) => {
//     try {
//         const todos = await Todo.find({ userEmail: req.user.email });
//         const formattedTodos = {};
//         todos.forEach(t => {
//             if (!formattedTodos[t.date]) formattedTodos[t.date] = {};
//             if (!formattedTodos[t.date][t.section]) formattedTodos[t.date][t.section] = {};
//             formattedTodos[t.date][t.section][t.subject] = t.tasks;
//         });
//         res.json(formattedTodos);
//     } catch (error) {
//         console.error("Error fetching todos:", error);
//         res.status(500).json({ error: "Server error fetching tasks." });
//     }
// });

// app.post('/api/todos', authenticateUser, async (req, res) => {
//     const { date, section, subject, tasks } = req.body;
//     const email = req.user.email;

//     if (!date || !section || !subject || !Array.isArray(tasks)) {
//         return res.status(400).json({ error: "Invalid data format." });
//     }

//     try {
//         if (tasks.length === 0) {
//             await Todo.deleteOne({ userEmail: email, date, section, subject });
//         } else {
//             await Todo.findOneAndUpdate(
//                 { userEmail: email, date, section, subject },
//                 { tasks },
//                 { upsert: true, returnDocument: 'after' }
//             );
//         }
//         res.json({ success: true });
//     } catch (error) {
//         console.error("Error saving todos:", error);
//         res.status(500).json({ error: "Server error saving tasks." });
//     }
// });


// // ============================================================
// // MCGRAW HILL ASSIGNMENTS SCRAPER
// // ============================================================

// let mheScrapeBusy = false;
// const MHE_MIN_DUE_DATE = process.env.MHE_MIN_DUE_DATE || '2026-10-11';

// const MHE_DONE_KEYS = ['SUBMITTED', 'COMPLETE', 'COMPLETED', 'GRADED', 'DONE'];
// const MHE_URGENT_MS = 24 * 60 * 60 * 1000;

// function mheParseDue(item) {
//     if (!item) return null;
//     const raw = item.dueAt || item.dueDate;
//     if (!raw || raw === 'No due date') return null;
//     let s = String(raw).trim().replace(' ', 'T');
//     if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(s)) s += 'Z';
//     const ts = Date.parse(s);
//     return isNaN(ts) ? null : ts;
// }

// function mheNormalizeDueIso(raw) {
//     const ts = mheParseDue({ dueDate: raw });
//     return ts === null ? '' : new Date(ts).toISOString();
// }

// function mheFormatRemaining(ms) {
//     const mins = Math.max(0, Math.floor(ms / 60000));
//     const d = Math.floor(mins / 1440);
//     const h = Math.floor((mins % 1440) / 60);
//     const m = mins % 60;
//     if (d > 0) return `${d}d ${h}h left`;
//     if (h > 0) return `${h}h ${m}m left`;
//     return `${Math.max(m, 1)}m left`;
// }

// function mheFormatIST(ts) {
//     return new Date(ts).toLocaleString('en-IN', {
//         timeZone: 'Asia/Kolkata',
//         day: '2-digit', month: 'short', year: 'numeric',
//         hour: '2-digit', minute: '2-digit', hour12: true
//     }) + ' IST';
// }

// function mheIsDone(status) {
//     return MHE_DONE_KEYS.includes(String(status || '').toUpperCase().replace(/[_\s-]/g, ''));
// }

// function mheDueInfo(item, now = Date.now()) {
//     const ts = mheParseDue(item);
//     if (ts === null) return { hasDue: false, isPast: false, ts: null, label: 'No due date', urgent: false };
//     const diff = ts - now;
//     if (diff <= 0) return { hasDue: true, isPast: true, ts, label: 'Due date passed', urgent: false };
//     return { hasDue: true, isPast: false, ts, label: mheFormatRemaining(diff), urgent: diff < MHE_URGENT_MS };
// }

// function mheEnrich(item, now = Date.now()) {
//     const info = mheDueInfo(item, now);
//     return {
//         ...item,
//         dueAt: info.ts ? new Date(info.ts).toISOString() : '',
//         dueTimestamp: info.ts,
//         isPastDue: info.isPast,
//         dueLabel: info.label,
//         timeRemainingMs: info.hasDue && !info.isPast ? info.ts - now : 0
//     };
// }

// async function scrapeMheOnce({ username, password, sectionId, userEmail }) {
//     let browser;
//     try {
//         const launchOptions = {
//             headless: true,
//             args: [
//                 '--no-sandbox',
//                 '--disable-setuid-sandbox',
//                 '--disable-dev-shm-usage',
//                 '--disable-gpu',
//                 '--no-zygote',
//                 '--disable-blink-features=AutomationControlled'
//             ]
//         };
//         const proxy = parseProxyConfig(process.env.MHE_PROXY);
//         if (proxy) launchOptions.proxy = proxy;

//         browser = await chromium.launch(launchOptions);

//         const context = await browser.newContext({
//             userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
//             viewport: { width: 1920, height: 1080 },
//             locale: 'en-US',
//             timezoneId: 'Asia/Kolkata'
//         });

//         await context.route('**/*', (route) => {
//             const type = route.request().resourceType();
//             if (['image', 'font', 'media'].includes(type)) return route.abort();
//             return route.continue();
//         });

//         await context.addInitScript(() => {
//             Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
//         });

//         const page = await context.newPage();
//         page.setDefaultTimeout(60000);

//         let rawApiData = null;
//         let resolveCaptured;
//         const captured = new Promise(r => { resolveCaptured = r; });
//         const seenApiUrls = [];
//         let savedRequest = null;

//         const pickPayload = (json) => {
//             if (!json || typeof json !== 'object') return null;
//             if (Array.isArray(json.sectionAssignments)) return json;
//             if (json.data && Array.isArray(json.data.sectionAssignments)) return json.data;
//             return null;
//         };

//         context.on('request', (req) => {
//             try {
//                 if (req.url().includes('studentAssignments')) {
//                     const { host, 'content-length': _cl, cookie, connection, ...headers } = req.headers();
//                     savedRequest = { url: req.url(), headers };
//                 }
//             } catch (e) { /* ignore */ }
//         });

//         context.on('response', async (response) => {
//             try {
//                 const url = response.url();
//                 if (/assignment/i.test(url)) seenApiUrls.push(`${response.status()} ${url.substring(0, 140)}`);
//                 if (rawApiData) return;
//                 if (!/studentAssignments/i.test(url)) return;
//                 if (response.status() !== 200) return;

//                 const payload = pickPayload(JSON.parse(await response.text()));
//                 if (payload) {
//                     rawApiData = payload;
//                     resolveCaptured(true);
//                 }
//             } catch (e) {
//                 // fallback below handles unreadable response body
//             }
//         });

//         username = String(username || '').trim();
//         password = String(password || '');
//         console.log(`[MHE] ${userEmail} logging in... (user len=${username.length}, pass len=${password.length})`);

//         const emailLoc = () => page.locator("input[type='email'], input[name='email'], input#email, input[autocomplete='username']").first();
//         const passLoc = () => page.locator("input[type='password']").first();
//         const submitLoc = () => page.locator("button:has-text('Sign In'), button:has-text('Log In'), button:has-text('Login'), button[type='submit']").first();
//         const nextLoc = () => page.locator("button:has-text('Continue'), button:has-text('Next')").first();

//         const tryLogin = async (mode) => {
//             await page.goto("https://accounts.mheducation.com/login", { waitUntil: "domcontentloaded" });
//             await page.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => {});
//             await page.click('#onetrust-accept-btn-handler', { timeout: 2500 }).catch(() => {});
//             await emailLoc().waitFor({ state: 'visible', timeout: 25000 });

//             const setValue = async (loc, val) => {
//                 await loc.click();
//                 await loc.fill('');
//                 if (mode === 'fill') await loc.fill(val);
//                 else if (typeof loc.pressSequentially === 'function') await loc.pressSequentially(val, { delay: 90 });
//                 else await loc.type(val, { delay: 90 });
//             };

//             await setValue(emailLoc(), username);

//             if (!(await passLoc().isVisible().catch(() => false))) {
//                 if (await nextLoc().isVisible().catch(() => false)) await nextLoc().click();
//                 else await emailLoc().press('Enter').catch(() => {});
//                 await passLoc().waitFor({ state: 'visible', timeout: 15000 });
//             }

//             await setValue(passLoc(), password);

//             const emailOk = (await emailLoc().inputValue().catch(() => username)) === username;
//             const passOk = (await passLoc().inputValue().catch(() => password)) === password;
//             console.log(`[MHE] mode=${mode} fieldsMatchInput: email=${emailOk}, password=${passOk}`);

//             if (await submitLoc().isVisible().catch(() => false)) await submitLoc().click();
//             else await passLoc().press('Enter');

//             for (let i = 0; i < 25; i++) {
//                 await page.waitForTimeout(1000);
//                 if (!page.url().includes('/login')) return { ok: true };
//                 const body = (await page.innerText('body').catch(() => '')).replace(/\s+/g, ' ');
//                 if (/do not match any accounts|incorrect (email|password)|invalid (email|password|credentials)/i.test(body)) {
//                     return { ok: false, reason: 'BAD_CREDS', emailOk, passOk };
//                 }
//                 if (/captcha|verify you are (a )?human/i.test(body)) {
//                     return { ok: false, reason: 'CAPTCHA', emailOk, passOk };
//                 }
//             }
//             return { ok: false, reason: 'NO_REDIRECT', emailOk, passOk };
//         };

//         let result;
//         try {
//             result = await tryLogin('fill');
//         } catch (e) {
//             result = { ok: false, reason: 'LOGIN_ERROR', message: e.message };
//         }
//         if (!result.ok && result.reason !== 'BAD_CREDS') {
//             console.log(`[MHE] fill mode failed (${result.reason}${result.message ? ': ' + result.message : ''}), retrying with typed input...`);
//             try {
//                 result = await tryLogin('type');
//             } catch (e) {
//                 result = { ok: false, reason: 'LOGIN_ERROR', message: e.message };
//             }
//         }

//         if (!result.ok) {
//             const err = new Error(
//                 result.reason === 'BAD_CREDS'
//                     ? "McGraw Hill rejected the email/password. Please re-check them (try logging in at accounts.mheducation.com first)."
//                     : "McGraw Hill login did not complete (possible captcha or bot-block on the server IP)."
//             );
//             err.code = result.reason;
//             err.debug = { afterLoginUrl: page.url(), ...result };
//             throw err;
//         }

//         await page.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => {});
//         await page.waitForTimeout(2000);
//         console.log(`[MHE] After login URL: ${page.url()}`);

//         const classUrl = `https://newconnect.mheducation.com/student/class/section/${sectionId}`;
//         console.log(`[MHE] Opening ${classUrl}`);

//         await page.goto(classUrl, { waitUntil: "domcontentloaded" }).catch(e => {
//             console.log("[MHE] goto warning:", e.message);
//         });

//         const waitForCapture = (ms) => Promise.race([
//             captured,
//             new Promise(r => setTimeout(() => r(false), ms))
//         ]);

//         let ok = await waitForCapture(40000);

//         if (!ok) {
//             console.log("[MHE] No payload yet, reloading once...");
//             await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
//             ok = await waitForCapture(30000);
//         }

//         if ((!ok || !rawApiData) && savedRequest) {
//             try {
//                 console.log("[MHE] Re-requesting assignments API directly...");
//                 const apiRes = await context.request.get(savedRequest.url, { headers: savedRequest.headers, timeout: 30000 });
//                 if (apiRes.ok()) {
//                     const payload = pickPayload(await apiRes.json());
//                     if (payload) { rawApiData = payload; ok = true; }
//                 }
//             } catch (e) {
//                 console.log("[MHE] Direct API fallback failed:", e.message);
//             }
//         }

//         if (!ok || !rawApiData) {
//             let bodySnippet = '';
//             try {
//                 bodySnippet = (await page.innerText('body')).replace(/\s+/g, ' ').substring(0, 300);
//             } catch (e) {}
//             const err = new Error("Logged in, but the assignments data never loaded. Check your Section ID.");
//             err.debug = {
//                 finalUrl: page.url(),
//                 title: await page.title().catch(() => ''),
//                 bodySnippet,
//                 seenApiUrls: seenApiUrls.slice(0, 10)
//             };
//             throw err;
//         }

//         const courseDetails = {};
//         for (const a of rawApiData.sectionAssignments || []) {
//             courseDetails[a.id] = {
//                 name: a.name || 'Unknown',
//                 due: a.endDateTime || ''
//             };
//         }

//         const list = [];
//         for (const s of rawApiData.studentAssignments || []) {
//             const details = courseDetails[s.sectionAssignment];
//             if (!details) continue;

//             const dueClean = details.due ? details.due.replace("T", " ").substring(0, 16) : 'No due date';
//             if (dueClean === 'No due date' || dueClean >= MHE_MIN_DUE_DATE) {
//                 list.push({
//                     status: s.status || 'UNKNOWN',
//                     dueDate: dueClean,
//                     dueAt: mheNormalizeDueIso(details.due),
//                     name: details.name
//                 });
//             }
//         }

//         list.sort((a, b) => a.dueDate.localeCompare(b.dueDate));
//         return list;
//     } finally {
//         if (browser) await browser.close().catch(() => {});
//     }
// }

// async function scrapeMheAssignments(opts, attempts = 2) {
//     let lastErr;
//     for (let i = 1; i <= attempts; i++) {
//         try {
//             return await scrapeMheOnce(opts);
//         } catch (err) {
//             lastErr = err;
//             if (err.code === 'BAD_CREDS') throw err;
//             console.warn(`[MHE] Scrape attempt ${i}/${attempts} failed: ${err.message}`);
//             if (i < attempts) await new Promise(r => setTimeout(r, 5000 * i));
//         }
//     }
//     throw lastErr;
// }

// app.post('/api/assignments/fetch', authenticateUser, async (req, res) => {
//     const { mheUsername, mhePassword, sectionId } = req.body;

//     if (!mheUsername || !mhePassword || !sectionId) {
//         return res.status(400).json({ error: "Missing McGraw Hill credentials or sectionId" });
//     }

//     if (mheScrapeBusy) {
//         return res.status(429).json({ error: "Another fetch is in progress. Please try again in about a minute." });
//     }

//     mheScrapeBusy = true;
//     try {
//         const list = await scrapeMheAssignments({
//             username: mheUsername,
//             password: mhePassword,
//             sectionId: String(sectionId).trim(),
//             userEmail: req.user.email
//         }, 2);
//         const now = Date.now();
//         const data = list.map(item => mheEnrich(item, now));
//         return res.status(200).json({ success: true, count: data.length, serverTime: new Date(now).toISOString(), data });
//     } catch (error) {
//         console.error(`[MHE] Error for ${req.user.email}: ${error.message}`, error.debug || '');
//         const status = error.code === 'BAD_CREDS' ? 400 : 500;
//         return res.status(status).json({
//             error: error.message,
//             debug: error.debug || undefined
//         });
//     } finally {
//         mheScrapeBusy = false;
//     }
// });

// // ============================================================
// // MCGRAW HILL BACKGROUND WATCHER
// // ============================================================

// const MHE_WATCH_ENABLED = process.env.MHE_WATCH_ENABLED !== 'false';
// const MHE_WATCH_USERNAME = process.env.MHE_WATCH_USERNAME || '';
// const MHE_WATCH_PASSWORD = process.env.MHE_WATCH_PASSWORD || '';
// const MHE_WATCH_SECTION_ID = process.env.MHE_WATCH_SECTION_ID || '';
// const MHE_WATCH_RECIPIENTS = (process.env.MHE_WATCH_RECIPIENTS || 'kartheek.p26030@iimtrichy.ac.in,sasank.p26036@iimtrichy.ac.in')
//     .split(',')
//     .map(s => s.trim())
//     .filter(Boolean);
// const MHE_WATCH_WELCOME_ENABLED = process.env.MHE_WATCH_NOTIFY_FIRST_RUN !== 'false';

// const MHE_WATCH_INTERVAL_MIN = Math.max(5, parseInt(process.env.MHE_WATCH_INTERVAL_MIN || '30', 10) || 30);
// const MHE_WATCH_INTERVAL_MS = MHE_WATCH_INTERVAL_MIN * 60 * 1000;
// const MHE_WATCH_BUSY_RETRY_MS = 5 * 60 * 1000;
// const MHE_WATCH_INITIAL_DELAY_MS = 90 * 1000;
// const MHE_WATCH_FAILURE_ALERT_AFTER = 5;
// const MHE_WATCH_RETRY_AFTER_FAIL_MS = 10 * 60 * 1000;

// let mheWatchConsecutiveFailures = 0;
// let mheWatchFailureAlertSent = false;

// const mheWatchStatus = {
//     running: false,
//     runs: 0,
//     lastRunAt: null,
//     lastOutcome: 'never',
//     lastTrigger: null,
//     lastDurationMs: null,
//     lastError: null,
//     nextRunAt: null
// };

// const MHE_WATCH_SNAPSHOT_KEY = `mhe-watch:${MHE_WATCH_SECTION_ID}`;

// // ------------------------------------------------------------
// // MAIL DELIVERY (Brevo HTTPS API)
// // ------------------------------------------------------------
// function mheMailProviderName() {
//     if (process.env.BREVO_API_KEY) return 'brevo-api';
//     return 'none';
// }

// async function sendMheMail(subject, htmlContent, textContent, recipients) {
//     const targetRecipients = (recipients && recipients.length > 0) ? recipients : MHE_WATCH_RECIPIENTS;
//     const toArray = targetRecipients.map(email => ({ email }));

//     if (!process.env.BREVO_API_KEY) {
//         throw new Error('BREVO_API_KEY is not set, cannot send email.');
//     }

//     let lastDetail = '';
//     for (let attempt = 1; attempt <= 3; attempt++) {
//         try {
//             const response = await axios.post(
//                 'https://api.brevo.com/v3/smtp/email',
//                 {
//                     sender: {
//                         name: process.env.MAIL_FROM_NAME || "IIMT Assignment Watcher",
//                         email: process.env.MAIL_FROM_EMAIL || "copypasteenbl@gmail.com"
//                     },
//                     to: toArray,
//                     subject,
//                     htmlContent,
//                     textContent
//                 },
//                 {
//                     headers: {
//                         'api-key': process.env.BREVO_API_KEY,
//                         'Content-Type': 'application/json',
//                         'accept': 'application/json'
//                     },
//                     timeout: 20000
//                 }
//             );
//             console.log('[MHE-Watch] Email sent via Brevo. Message ID:', response.data && response.data.messageId);
//             return true;
//         } catch (error) {
//             const status = error.response && error.response.status;
//             lastDetail = error.response ? `HTTP ${status} ${JSON.stringify(error.response.data)}` : error.message;
//             console.error(`[MHE-Watch] Brevo send attempt ${attempt}/3 failed: ${lastDetail}`);
//             if (status && status < 500 && status !== 429) break;
//             if (attempt < 3) await new Promise(r => setTimeout(r, 3000 * attempt));
//         }
//     }
//     throw new Error(`Brevo API send failed: ${lastDetail}`);
// }

// async function verifyMailProvider() {
//     if (!process.env.BREVO_API_KEY) {
//         console.error('[MHE-Watch] Mail provider check FAILED: BREVO_API_KEY is not set.');
//         return;
//     }
//     try {
//         await axios.get('https://api.brevo.com/v3/account', {
//             headers: { 'api-key': process.env.BREVO_API_KEY, accept: 'application/json' },
//             timeout: 15000
//         });
//         console.log('[MHE-Watch] Mail provider check OK: Brevo API key is valid.');
//     } catch (err) {
//         const detail = err.response ? `HTTP ${err.response.status} ${JSON.stringify(err.response.data)}` : err.message;
//         console.error(`[MHE-Watch] Mail provider check FAILED (brevo-api): ${detail}`);
//     }
// }

// const escapeHtml = (s) => String(s === undefined || s === null ? '' : s)
//     .replace(/&/g, '&amp;')
//     .replace(/</g, '&lt;')
//     .replace(/>/g, '&gt;')
//     .replace(/"/g, '&quot;');

// function mheListToMap(list) {
//     const map = new Map();
//     const seen = {};
//     for (const item of list || []) {
//         const baseKey = String(item.name || 'Unknown').trim();
//         seen[baseKey] = (seen[baseKey] || 0) + 1;
//         const key = seen[baseKey] > 1 ? `${baseKey} #${seen[baseKey]}` : baseKey;
//         map.set(key, { name: baseKey, status: item.status, dueDate: item.dueDate, dueAt: item.dueAt || '' });
//     }
//     return map;
// }

// function mheHashList(list) {
//     const normalized = Array.from(mheListToMap(list).entries())
//         .sort((a, b) => a[0].localeCompare(b[0]))
//         .map(([key, v]) => [key, v.status, v.dueDate]);
//     return crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
// }

// function mheComputeDiff(oldList, newList) {
//     const oldMap = mheListToMap(oldList);
//     const newMap = mheListToMap(newList);

//     const added = [];
//     const removed = [];
//     const statusChanged = [];
//     const dueChanged = [];

//     for (const [key, n] of newMap.entries()) {
//         const o = oldMap.get(key);
//         if (!o) {
//             added.push(n);
//             continue;
//         }
//         if (o.status !== n.status) statusChanged.push({ name: key, from: o.status, to: n.status, dueDate: n.dueDate, dueAt: n.dueAt });
//         if (o.dueDate !== n.dueDate) dueChanged.push({ name: key, from: o.dueDate, to: n.dueDate, toAt: n.dueAt, status: n.status });
//     }
//     for (const [key, o] of oldMap.entries()) {
//         if (!newMap.has(key)) removed.push(o);
//     }

//     return { added, removed, statusChanged, dueChanged, nowPassed: [] };
// }

// function mhePassedItems(list, now = Date.now()) {
//     const out = [];
//     for (const [key, v] of mheListToMap(list).entries()) {
//         if (mheIsDone(v.status)) continue;
//         if (!mheDueInfo(v, now).isPast) continue;
//         out.push({ passKey: `${key}|${v.dueDate}`, item: { ...v, name: key } });
//     }
//     return out;
// }

// // ------------------------------------------------------------
// // EMAIL TEMPLATE HELPERS
// // ------------------------------------------------------------
// function mheStatusKey(status) {
//     return String(status || 'UNKNOWN').toUpperCase().replace(/[_\s-]/g, '');
// }

// function mheStatusLabel(status) {
//     const key = mheStatusKey(status);
//     const map = {
//         NOTSTARTED: 'NOT STARTED',
//         INPROGRESS: 'IN PROGRESS',
//         NOTSUBMITTED: 'NOT SUBMITTED',
//         PASTDUE: 'PAST DUE'
//     };
//     return map[key] || String(status || 'UNKNOWN').toUpperCase().replace(/_/g, ' ');
// }

// function mheStatusColors(status) {
//     const key = mheStatusKey(status);
//     if (['SUBMITTED', 'COMPLETE', 'COMPLETED', 'GRADED', 'DONE'].includes(key)) return { bg: '#dcfce7', fg: '#166534' };
//     if (['INPROGRESS', 'STARTED', 'OPEN'].includes(key)) return { bg: '#dbeafe', fg: '#1e40af' };
//     if (['NOTSTARTED', 'PENDING', 'NOTSUBMITTED', 'UNKNOWN'].includes(key)) return { bg: '#fef3c7', fg: '#92400e' };
//     if (['OVERDUE', 'LATE', 'PASTDUE', 'MISSED'].includes(key)) return { bg: '#fee2e2', fg: '#991b1b' };
//     return { bg: '#e5e7eb', fg: '#374151' };
// }

// function mheBadge(status) {
//     const c = mheStatusColors(status);
//     return `<span style="display:inline-block;padding:3px 10px;border-radius:999px;background:${c.bg};color:${c.fg};font-size:12px;font-weight:700;">${escapeHtml(mheStatusLabel(status))}</span>`;
// }

// function mheDueBadge(item) {
//     const info = mheDueInfo(item);
//     let bg = '#e5e7eb', fg = '#374151', text = info.label;
//     if (info.isPast) { bg = '#fee2e2'; fg = '#991b1b'; text = 'DUE DATE PASSED'; }
//     else if (info.hasDue && info.urgent) { bg = '#fef3c7'; fg = '#92400e'; text = info.label.toUpperCase(); }
//     else if (info.hasDue) { bg = '#dbeafe'; fg = '#1e40af'; text = info.label.toUpperCase(); }
//     return `<span style="display:inline-block;padding:3px 10px;border-radius:999px;background:${bg};color:${fg};font-size:12px;font-weight:700;">${escapeHtml(text)}</span>`;
// }

// function mheDueDisplay(item) {
//     const ts = mheParseDue(item);
//     if (ts !== null) return mheFormatIST(ts);
//     return (item && item.dueDate) || 'No due date';
// }

// function mheDueText(item) {
//     const info = mheDueInfo(item);
//     return info.isPast ? 'DUE DATE PASSED' : info.label;
// }

// function mheCard(accent, mainHtml, subHtml) {
//     return `<div style="border-left:4px solid ${accent};background:#f9fafb;border-radius:6px;padding:10px 14px;margin-bottom:8px;">` +
//         `<div style="font-size:14px;font-weight:600;color:#111827;">${mainHtml}</div>` +
//         `<div style="font-size:12px;color:#6b7280;margin-top:4px;">${subHtml}</div>` +
//         `</div>`;
// }

// function mheSection(title, accent, cardsHtml) {
//     return `<tr><td style="padding:20px 28px 0 28px;">` +
//         `<div style="font-size:14px;font-weight:700;color:${accent};margin-bottom:10px;">${title}</div>` +
//         `${cardsHtml}</td></tr>`;
// }

// function mheChips(items) {
//     const cells = items.filter(i => i.count > 0).map(i =>
//         `<td style="padding-right:8px;"><div style="background:${i.bg};color:${i.fg};border-radius:8px;padding:8px 16px;text-align:center;">` +
//         `<div style="font-size:20px;font-weight:700;">${i.count}</div>` +
//         `<div style="font-size:11px;font-weight:600;">${i.label}</div></div></td>`
//     ).join('');
//     if (!cells) return '';
//     return `<tr><td style="padding:22px 28px 0 28px;"><table role="presentation" cellpadding="0" cellspacing="0"><tr>${cells}</tr></table></td></tr>`;
// }

// function mheListTable(list) {
//     const rows = (list || []).map((i, idx) =>
//         `<tr style="background:${idx % 2 === 0 ? '#ffffff' : '#f9fafb'};">` +
//         `<td style="padding:10px 12px;border-bottom:1px solid #e5e7eb;font-size:13px;color:#111827;">${escapeHtml(i.name)}</td>` +
//         `<td style="padding:10px 12px;border-bottom:1px solid #e5e7eb;font-size:12px;color:#4b5563;">` +
//             `<div style="white-space:nowrap;margin-bottom:4px;">${escapeHtml(mheDueDisplay(i))}</div>${mheDueBadge(i)}</td>` +
//         `<td style="padding:10px 12px;border-bottom:1px solid #e5e7eb;text-align:right;">${mheBadge(i.status)}</td>` +
//         `</tr>`
//     ).join('');

//     const body = rows || `<tr><td colspan="3" style="padding:14px;font-size:13px;color:#6b7280;text-align:center;">No assignments</td></tr>`;

//     return `<tr><td style="padding:24px 28px 8px 28px;">` +
//         `<div style="font-size:14px;font-weight:700;color:#111827;margin-bottom:10px;">📋 All assignments (${(list || []).length})</div>` +
//         `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e5e7eb;border-radius:8px;border-collapse:separate;overflow:hidden;">` +
//         `<tr style="background:#eef2ff;">` +
//         `<td style="padding:10px 12px;font-size:12px;font-weight:700;color:#4338ca;">ASSIGNMENT</td>` +
//         `<td style="padding:10px 12px;font-size:12px;font-weight:700;color:#4338ca;">DUE / TIME LEFT</td>` +
//         `<td style="padding:10px 12px;font-size:12px;font-weight:700;color:#4338ca;text-align:right;">STATUS</td></tr>` +
//         `${body}</table></td></tr>`;
// }

// function mheEmailShell({ headerTitle, headerSub, headerColor, bodyRows }) {
//     return `<!DOCTYPE html><html><body style="margin:0;padding:0;background:#f3f4f6;">` +
//         `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f4f6;padding:24px 12px;"><tr><td align="center">` +
//         `<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;background:#ffffff;border-radius:12px;overflow:hidden;font-family:Arial,Helvetica,sans-serif;">` +
//         `<tr><td bgcolor="${headerColor}" style="background:${headerColor};padding:26px 28px;">` +
//         `<div style="font-size:11px;color:#c7d2fe;letter-spacing:1.5px;font-weight:700;">MCGRAW HILL CONNECT</div>` +
//         `<div style="font-size:22px;font-weight:700;color:#ffffff;margin-top:6px;">${headerTitle}</div>` +
//         `<div style="font-size:12px;color:#e0e7ff;margin-top:6px;">${headerSub}</div>` +
//         `</td></tr>` +
//         `${bodyRows}` +
//         `<tr><td style="padding:22px 28px;text-align:center;font-size:11px;color:#9ca3af;">Sent automatically by IIMT Assignment Watcher · checks every ${MHE_WATCH_INTERVAL_MIN} min · times shown in IST</td></tr>` +
//         `</table></td></tr></table></body></html>`;
// }

// function mheBuildChangeEmail(diff, newList) {
//     const { added, removed, statusChanged, dueChanged } = diff;
//     const nowPassed = diff.nowPassed || [];
//     const stamp = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });

//     let body = mheChips([
//         { label: 'NEW', count: added.length, bg: '#dcfce7', fg: '#166534' },
//         { label: 'STATUS', count: statusChanged.length, bg: '#dbeafe', fg: '#1e40af' },
//         { label: 'DUE DATE', count: dueChanged.length, bg: '#fef3c7', fg: '#92400e' },
//         { label: 'DUE PASSED', count: nowPassed.length, bg: '#fee2e2', fg: '#991b1b' },
//         { label: 'REMOVED', count: removed.length, bg: '#fee2e2', fg: '#991b1b' }
//     ]);

//     const textParts = [];

//     if (added.length) {
//         body += mheSection('🆕 New assignments', '#16a34a', added.map(a =>
//             mheCard('#16a34a', escapeHtml(a.name), `Due ${escapeHtml(mheDueDisplay(a))} &nbsp;·&nbsp; ${mheDueBadge(a)} &nbsp;·&nbsp; ${mheBadge(a.status)}`)).join(''));
//         textParts.push(`NEW ASSIGNMENTS (${added.length})\n` + added.map(a => `- ${a.name} | due ${mheDueDisplay(a)} (${mheDueText(a)}) | ${mheStatusLabel(a.status)}`).join('\n'));
//     }
//     if (nowPassed.length) {
//         body += mheSection('⏰ Due date passed (not submitted)', '#b91c1c', nowPassed.map(p =>
//             mheCard('#b91c1c', escapeHtml(p.name), `Was due ${escapeHtml(mheDueDisplay(p))} &nbsp;·&nbsp; ${mheDueBadge(p)} &nbsp;·&nbsp; ${mheBadge(p.status)}`)).join(''));
//         textParts.push(`DUE DATE PASSED (${nowPassed.length})\n` + nowPassed.map(p => `- ${p.name} | was due ${mheDueDisplay(p)} | ${mheStatusLabel(p.status)}`).join('\n'));
//     }
//     if (statusChanged.length) {
//         body += mheSection('🔄 Status changes', '#2563eb', statusChanged.map(s =>
//             mheCard('#2563eb', escapeHtml(s.name), `${mheBadge(s.from)} &nbsp;→&nbsp; ${mheBadge(s.to)} &nbsp;·&nbsp; Due ${escapeHtml(mheDueDisplay(s))} &nbsp;·&nbsp; ${mheDueBadge(s)}`)).join(''));
//         textParts.push(`STATUS CHANGES (${statusChanged.length})\n` + statusChanged.map(s => `- ${s.name}: ${mheStatusLabel(s.from)} -> ${mheStatusLabel(s.to)} (due ${mheDueDisplay(s)}, ${mheDueText(s)})`).join('\n'));
//     }
//     if (dueChanged.length) {
//         body += mheSection('📅 Due date changes', '#d97706', dueChanged.map(d => {
//             const oldItem = { dueDate: d.from };
//             const newItem = { dueDate: d.to, dueAt: d.toAt };
//             return mheCard('#d97706', escapeHtml(d.name),
//                 `<s style="color:#9ca3af;">${escapeHtml(mheDueDisplay(oldItem))}</s> &nbsp;→&nbsp; <b style="color:#92400e;">${escapeHtml(mheDueDisplay(newItem))}</b> &nbsp;·&nbsp; ${mheDueBadge(newItem)}`);
//         }).join(''));
//         textParts.push(`DUE DATE CHANGES (${dueChanged.length})\n` + dueChanged.map(d => `- ${d.name}: ${mheDueDisplay({ dueDate: d.from })} -> ${mheDueDisplay({ dueDate: d.to, dueAt: d.toAt })} (${mheDueText({ dueDate: d.to, dueAt: d.toAt })})`).join('\n'));
//     }
//     if (removed.length) {
//         body += mheSection('🗑️ Removed assignments', '#dc2626', removed.map(r =>
//             mheCard('#dc2626', escapeHtml(r.name), `Was due ${escapeHtml(mheDueDisplay(r))} &nbsp;·&nbsp; ${mheBadge(r.status)}`)).join(''));
//         textParts.push(`REMOVED ASSIGNMENTS (${removed.length})\n` + removed.map(r => `- ${r.name} | was due ${mheDueDisplay(r)} | ${mheStatusLabel(r.status)}`).join('\n'));
//     }

//     body += mheListTable(newList);

//     const total = added.length + removed.length + statusChanged.length + dueChanged.length + nowPassed.length;

//     const html = mheEmailShell({
//         headerTitle: `${total} update${total === 1 ? '' : 's'} detected`,
//         headerSub: `${escapeHtml(stamp)} (IST)`,
//         headerColor: '#4f46e5',
//         bodyRows: body
//     });

//     const text =
//         `McGraw Hill assignments updated (${stamp} IST)\n\n` +
//         textParts.join('\n\n') +
//         `\n\nCURRENT LIST (${(newList || []).length})\n` +
//         (newList || []).map(i => `- ${i.name} | due ${mheDueDisplay(i)} | ${mheDueText(i)} | ${mheStatusLabel(i.status)}`).join('\n');

//     const bits = [];
//     if (added.length) bits.push(`${added.length} new`);
//     if (nowPassed.length) bits.push(`${nowPassed.length} due date passed`);
//     if (statusChanged.length) bits.push(`${statusChanged.length} status`);
//     if (dueChanged.length) bits.push(`${dueChanged.length} due date`);
//     if (removed.length) bits.push(`${removed.length} removed`);

//     return { subject: `📚 MHE update: ${bits.join(', ')}`, html, text, total };
// }

// function mheBuildWelcomeEmail(list, recipients) {
//     const stamp = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
//     const items = list || [];

//     const counts = {};
//     items.forEach(i => {
//         const k = mheStatusKey(i.status);
//         if (!counts[k]) counts[k] = { status: i.status, count: 0 };
//         counts[k].count++;
//     });
//     const statusChips = Object.values(counts).map(c => {
//         const col = mheStatusColors(c.status);
//         return { label: mheStatusLabel(c.status), count: c.count, bg: col.bg, fg: col.fg };
//     });
//     const passedCount = items.filter(i => mheDueInfo(i).isPast).length;
//     const chips = mheChips([
//         ...statusChips,
//         { label: 'DUE PASSED', count: passedCount, bg: '#fee2e2', fg: '#991b1b' }
//     ]);

//     const watchList = (recipients && recipients.length ? recipients : MHE_WATCH_RECIPIENTS)
//         .map(r => `<span style="display:inline-block;background:#eef2ff;color:#4338ca;border-radius:999px;padding:3px 10px;font-size:12px;margin:2px 4px 2px 0;">${escapeHtml(r)}</span>`)
//         .join('');

//     let body =
//         `<tr><td style="padding:22px 28px 0 28px;font-size:14px;color:#374151;line-height:1.6;">` +
//         `Hi 👋 You’ve been added to the <b>McGraw Hill assignment watch list</b>.<br>` +
//         `We check McGraw Hill Connect every ${MHE_WATCH_INTERVAL_MIN} minutes and email you as soon as an assignment is added, removed, its status or due date changes, or a due date passes.` +
//         `</td></tr>` +
//         `<tr><td style="padding:14px 28px 0 28px;font-size:12px;color:#6b7280;">Watch list:<br>${watchList}</td></tr>` +
//         `<tr><td style="padding:22px 28px 0 28px;font-size:14px;font-weight:700;color:#111827;">📊 Current status</td></tr>` +
//         chips +
//         mheListTable(items);

//     const html = mheEmailShell({
//         headerTitle: 'You’re on the watch list 🔔',
//         headerSub: `Status as of ${escapeHtml(stamp)} (IST)`,
//         headerColor: '#059669',
//         bodyRows: body
//     });

//     const text =
//         `You've been added to the McGraw Hill assignment watch list (${stamp} IST)\n` +
//         `You'll get an email whenever an assignment is added, removed, its status / due date changes, or a due date passes.\n\n` +
//         `CURRENT STATUS (${items.length})\n` +
//         (items.length ? items.map(i => `- ${i.name} | due ${mheDueDisplay(i)} | ${mheDueText(i)} | ${mheStatusLabel(i.status)}`).join('\n') : '- No assignments');

//     return { subject: `🔔 You’ve been added to the MHE assignment watch list (${items.length} tracked)`, html, text };
// }

// function mheBuildFailureEmail(failures, errMessage) {
//     const stamp = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
//     const body =
//         `<tr><td style="padding:22px 28px 8px 28px;">` +
//         mheCard('#dc2626', `Failed ${failures} times in a row`, `Last error: ${escapeHtml(errMessage)}`) +
//         `<div style="font-size:13px;color:#4b5563;line-height:1.5;margin-top:8px;">Check the McGraw Hill password / section ID, or whether the server IP is being blocked.</div>` +
//         `</td></tr>`;

//     return {
//         subject: '⚠️ MHE watcher is failing',
//         html: mheEmailShell({
//             headerTitle: 'Watcher needs attention ⚠️',
//             headerSub: `${escapeHtml(stamp)} (IST)`,
//             headerColor: '#dc2626',
//             bodyRows: body
//         }),
//         text: `The McGraw Hill watcher failed ${failures} times in a row.\nLast error: ${errMessage}`
//     };
// }

// async function runMheWatcherOnce(opts = {}) {
//     if (!MHE_WATCH_USERNAME || !MHE_WATCH_PASSWORD || !MHE_WATCH_SECTION_ID) {
//         console.log('[MHE-Watch] MHE_WATCH_USERNAME / MHE_WATCH_PASSWORD / MHE_WATCH_SECTION_ID not set. Watcher idle.');
//         return 'skipped';
//     }

//     if (mheScrapeBusy) {
//         console.log('[MHE-Watch] Another scrape is running, will retry shortly.');
//         return 'busy';
//     }

//     const markSuccess = () => {
//         mheWatchConsecutiveFailures = 0;
//         mheWatchFailureAlertSent = false;
//         mheWatchStatus.lastError = null;
//     };

//     mheScrapeBusy = true;
//     try {
//         console.log('[MHE-Watch] Run started - fetching assignments...');
//         const list = await scrapeMheAssignments({
//             username: MHE_WATCH_USERNAME,
//             password: MHE_WATCH_PASSWORD,
//             sectionId: String(MHE_WATCH_SECTION_ID).trim(),
//             userEmail: `watcher:${MHE_WATCH_USERNAME}`
//         }, 3);
//         console.log(`[MHE-Watch] Scrape OK (${list.length} assignments).`);

//         const now = Date.now();
//         const newHash = mheHashList(list);
//         const previous = await MheSnapshot.findOne({ key: MHE_WATCH_SNAPSHOT_KEY });

//         const prevCount = previous && Array.isArray(previous.data) ? previous.data.length : 0;
//         if (list.length === 0 && prevCount > 0) {
//             throw new Error(`Scrape returned 0 assignments but ${prevCount} were being tracked - ignoring this run as a bad page load.`);
//         }

//         const alreadyNotified = opts.resendWelcome
//             ? new Set()
//             : new Set(((previous && previous.notifiedRecipients) || []).map(r => String(r).toLowerCase()));
//         const newRecipients = MHE_WATCH_WELCOME_ENABLED
//             ? MHE_WATCH_RECIPIENTS.filter(r => !alreadyNotified.has(r.toLowerCase()))
//             : [];
//         const notifiedNow = Array.from(new Set([...alreadyNotified, ...newRecipients.map(r => r.toLowerCase())]));

//         const currentPassed = mhePassedItems(list, now);
//         const currentPassedKeys = currentPassed.map(p => p.passKey);

//         if (!previous) {
//             await MheSnapshot.findOneAndUpdate(
//                 { key: MHE_WATCH_SNAPSHOT_KEY },
//                 {
//                     key: MHE_WATCH_SNAPSHOT_KEY, hash: newHash, data: list, notifiedRecipients: [],
//                     passedNotified: currentPassedKeys, passedInit: true, updatedAt: new Date()
//                 },
//                 { upsert: true, returnDocument: 'after' }
//             );
//             await MheStateHistory.create({ key: MHE_WATCH_SNAPSHOT_KEY, hash: newHash, data: list, diff: null, emailSent: false, kind: 'baseline' })
//                 .catch(e => console.error('[MHE-Watch] History save failed:', e.message));
//             console.log(`[MHE-Watch] Baseline saved to MongoDB (${list.length} assignments).`);
//         }

//         let mailError = null;
//         if (newRecipients.length) {
//             try {
//                 const welcome = mheBuildWelcomeEmail(list, newRecipients);
//                 await sendMheMail(welcome.subject, welcome.html, welcome.text, newRecipients);
//                 await MheSnapshot.updateOne({ key: MHE_WATCH_SNAPSHOT_KEY }, { notifiedRecipients: notifiedNow });
//                 await MheStateHistory.create({ key: MHE_WATCH_SNAPSHOT_KEY, hash: newHash, data: list, diff: null, emailSent: true, kind: 'welcome' })
//                     .catch(e => console.error('[MHE-Watch] History save failed:', e.message));
//                 console.log(`[MHE-Watch] Welcome email sent to ${newRecipients.join(', ')}`);
//             } catch (err) {
//                 mailError = err;
//                 console.error(`[MHE-Watch] Welcome email FAILED: ${err.message}`);
//             }
//         }

//         if (!previous) {
//             if (mailError) throw mailError;
//             markSuccess();
//             return 'ok';
//         }

//         const seeding = !previous.passedInit;
//         const alreadyPassed = new Set(seeding ? currentPassedKeys : (previous.passedNotified || []));
//         const nowPassed = currentPassed.filter(p => !alreadyPassed.has(p.passKey)).map(p => p.item);
//         const dataChanged = previous.hash !== newHash;

//         if (!dataChanged && nowPassed.length === 0) {
//             console.log(`[MHE-Watch] No change (${list.length} assignments).`);
//             await MheSnapshot.updateOne(
//                 { key: MHE_WATCH_SNAPSHOT_KEY },
//                 { updatedAt: new Date(), passedNotified: currentPassedKeys, passedInit: true }
//             );
//             if (mailError) throw mailError;
//             markSuccess();
//             return 'ok';
//         }

//         const diff = mheComputeDiff(previous.data, list);
//         diff.nowPassed = nowPassed;
//         const changeRecipients = MHE_WATCH_RECIPIENTS.filter(r => !newRecipients.includes(r));
//         let changeMailSent = false;
//         if (changeRecipients.length) {
//             const mail = mheBuildChangeEmail(diff, list);
//             if (mail.total > 0) {
//                 await sendMheMail(mail.subject, mail.html, mail.text, changeRecipients);
//                 changeMailSent = true;
//                 console.log(`[MHE-Watch] Change detected (${mail.subject}), email sent to ${changeRecipients.join(', ')}`);
//             }
//         }

//         await MheSnapshot.findOneAndUpdate(
//             { key: MHE_WATCH_SNAPSHOT_KEY },
//             { hash: newHash, data: list, passedNotified: currentPassedKeys, passedInit: true, updatedAt: new Date() },
//             { upsert: true, returnDocument: 'after' }
//         );
//         await MheStateHistory.create({ key: MHE_WATCH_SNAPSHOT_KEY, hash: newHash, data: list, diff, emailSent: changeMailSent, kind: 'change' })
//             .catch(e => console.error('[MHE-Watch] History save failed:', e.message));

//         if (mailError) throw mailError;
//         markSuccess();
//         return 'ok';
//     } catch (error) {
//         mheWatchConsecutiveFailures++;
//         mheWatchStatus.lastError = error.message;
//         console.error(`[MHE-Watch] Run failed (${mheWatchConsecutiveFailures} in a row): ${error.message}`, error.debug || '');

//         if (mheWatchConsecutiveFailures >= MHE_WATCH_FAILURE_ALERT_AFTER && !mheWatchFailureAlertSent) {
//             try {
//                 const failMail = mheBuildFailureEmail(mheWatchConsecutiveFailures, error.message);
//                 await sendMheMail(failMail.subject, failMail.html, failMail.text);
//                 mheWatchFailureAlertSent = true;
//             } catch (mailErr) {
//                 console.error('[MHE-Watch] Could not send failure alert:', mailErr.message);
//             }
//         }
//         return 'failed';
//     } finally {
//         mheScrapeBusy = false;
//     }
// }

// async function executeMheWatcherRun(trigger = 'schedule', opts = {}) {
//     const started = Date.now();
//     mheWatchStatus.running = true;
//     mheWatchStatus.lastTrigger = trigger;
//     let outcome = 'failed';
//     try {
//         outcome = await runMheWatcherOnce(opts);
//     } catch (e) {
//         mheWatchStatus.lastError = e.message;
//         console.error('[MHE-Watch] Unexpected error:', e.message);
//     } finally {
//         mheWatchStatus.running = false;
//         mheWatchStatus.lastRunAt = new Date().toISOString();
//         mheWatchStatus.lastOutcome = outcome;
//         mheWatchStatus.lastDurationMs = Date.now() - started;
//         mheWatchStatus.runs++;
//         console.log(`[MHE-Watch] Run finished: ${outcome} in ${Math.round((Date.now() - started) / 1000)}s`);
//     }
//     return outcome;
// }

// const runMheWatcherDaemon = async () => {
//     let nextDelay = MHE_WATCH_INTERVAL_MS;
//     try {
//         if (!await isActiveBackend()) return;
//         const outcome = await executeMheWatcherRun('schedule');
//         if (outcome === 'busy') nextDelay = MHE_WATCH_BUSY_RETRY_MS;
//         else if (outcome === 'failed') nextDelay = MHE_WATCH_RETRY_AFTER_FAIL_MS;
//     } catch (e) {
//         console.error('[MHE-Watch] Daemon error:', e.message);
//     } finally {
//         mheWatchStatus.nextRunAt = new Date(Date.now() + nextDelay).toISOString();
//         console.log(`[MHE-Watch] Next run in ${Math.round(nextDelay / 60000)} min.`);
//         setTimeout(runMheWatcherDaemon, nextDelay);
//     }
// };

// function startMheWatcher() {
//     if (!MHE_WATCH_ENABLED) {
//         console.log('[MHE-Watch] Disabled via MHE_WATCH_ENABLED=false');
//         return;
//     }
//     if (!MHE_WATCH_USERNAME || !MHE_WATCH_PASSWORD || !MHE_WATCH_SECTION_ID) {
//         console.log('[MHE-Watch] Not started: set MHE_WATCH_USERNAME, MHE_WATCH_PASSWORD and MHE_WATCH_SECTION_ID env vars.');
//         return;
//     }
//     console.log(`[MHE-Watch] Enabled. Mail provider: ${mheMailProviderName()}. First run in ${MHE_WATCH_INITIAL_DELAY_MS / 1000}s, then every ${MHE_WATCH_INTERVAL_MIN} min. Recipients: ${MHE_WATCH_RECIPIENTS.join(', ')}`);
//     mheWatchStatus.nextRunAt = new Date(Date.now() + MHE_WATCH_INITIAL_DELAY_MS).toISOString();

//     verifyMailProvider();
//     setTimeout(runMheWatcherDaemon, MHE_WATCH_INITIAL_DELAY_MS);
// }

// // ------------------------------------------------------------
// // ADMIN ENDPOINTS FOR THE WATCHER & INSIGHTS
// // ------------------------------------------------------------
// const mheAdminLimiter = rateLimit({
//     windowMs: 60 * 60 * 1000,
//     max: 60,
//     message: { error: "Too many watcher admin requests, please try again later." }
// });

// const mheAdminAuthorized = (req, res) => {
//     if (!req.body || req.body.password !== ADMIN_PASSWORD) {
//         res.status(401).json({ error: "Unauthorized. Incorrect password." });
//         return false;
//     }
//     return true;
// };

// const INSIGHTS_EVENT_LIMIT = 60000;

// app.post('/api/admin/insights', mheAdminLimiter, async (req, res) => {
//     if (!mheAdminAuthorized(req, res)) return;
//     try {
//         const days = Math.min(Math.max(parseInt(req.body.days, 10) || 30, 7), 90);
//         const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

//         const [totalInWindow, raw, traffic] = await Promise.all([
//             AnalyticsEvent.countDocuments({ timestamp: { $gte: since } }),
//             AnalyticsEvent.find({ timestamp: { $gte: since } })
//                 .sort({ timestamp: -1 })
//                 .limit(INSIGHTS_EVENT_LIMIT)
//                 .select('userEmail eventType eventName timestamp -_id')
//                 .lean(),
//             TrafficLog.aggregate([
//                 { $match: { timestamp: { $gte: since } } },
//                 { $group: { _id: { $dateToString: { format: "%Y-%m-%dT%H", date: "$timestamp", timezone: "Asia/Kolkata" } }, hits: { $sum: 1 } } },
//                 { $sort: { _id: 1 } }
//             ])
//         ]);

//         const users = [];
//         const userIdx = new Map();
//         const names = [];
//         const nameIdx = new Map();

//         const events = [];
//         for (let i = raw.length - 1; i >= 0; i--) {
//             const e = raw[i];
//             if (!e.userEmail || !e.timestamp) continue;
//             let u = userIdx.get(e.userEmail);
//             if (u === undefined) { u = users.length; users.push(e.userEmail); userIdx.set(e.userEmail, u); }
//             const nameKey = `${e.eventType || 'interaction'}|${e.eventName || 'unknown'}`;
//             let n = nameIdx.get(nameKey);
//             if (n === undefined) { n = names.length; names.push(nameKey); nameIdx.set(nameKey, n); }
//             events.push([Math.floor(new Date(e.timestamp).getTime() / 1000), u, n]);
//         }

//         res.json({
//             success: true,
//             days,
//             since,
//             serverTime: new Date().toISOString(),
//             totalInWindow,
//             truncated: totalInWindow > INSIGHTS_EVENT_LIMIT,
//             users,
//             names,
//             events,
//             traffic: traffic.map(t => ({ hour: t._id, hits: t.hits }))
//         });
//     } catch (error) {
//         console.error('[Admin Insights] Error:', error);
//         res.status(500).json({ error: 'Server error building insights.' });
//     }
// });

// app.post('/api/admin/mhe-watch/status', mheAdminLimiter, async (req, res) => {
//     if (!mheAdminAuthorized(req, res)) return;
//     try {
//         const snap = await MheSnapshot.findOne({ key: MHE_WATCH_SNAPSHOT_KEY }).select('-__v');
//         const now = Date.now();
//         res.json({
//             success: true,
//             enabled: MHE_WATCH_ENABLED,
//             mailProvider: mheMailProviderName(),
//             recipients: MHE_WATCH_RECIPIENTS,
//             sectionId: MHE_WATCH_SECTION_ID,
//             intervalMinutes: MHE_WATCH_INTERVAL_MIN,
//             consecutiveFailures: mheWatchConsecutiveFailures,
//             scrapeBusy: mheScrapeBusy,
//             status: mheWatchStatus,
//             snapshot: snap ? {
//                 updatedAt: snap.updatedAt,
//                 assignments: Array.isArray(snap.data) ? snap.data.length : 0,
//                 notifiedRecipients: snap.notifiedRecipients,
//                 data: Array.isArray(snap.data) ? snap.data.map(i => mheEnrich(i, now)) : []
//             } : null
//         });
//     } catch (error) {
//         res.status(500).json({ error: error.message });
//     }
// });

// app.post('/api/admin/mhe-watch/test-mail', mheAdminLimiter, async (req, res) => {
//     if (!mheAdminAuthorized(req, res)) return;
//     const stamp = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
//     const html = mheEmailShell({
//         headerTitle: 'Test email ✅',
//         headerSub: `${escapeHtml(stamp)} (IST)`,
//         headerColor: '#4f46e5',
//         bodyRows: `<tr><td style="padding:22px 28px;font-size:14px;color:#374151;line-height:1.6;">If you can read this, email delivery from the watcher works (provider: <b>${escapeHtml(mheMailProviderName())}</b>).</td></tr>`
//     });
//     try {
//         await sendMheMail('✅ MHE watcher test email', html, `Test email from the MHE watcher (${stamp} IST). Provider: ${mheMailProviderName()}`);
//         res.json({ success: true, provider: mheMailProviderName(), sentTo: MHE_WATCH_RECIPIENTS });
//     } catch (error) {
//         console.error('[MHE-Watch] Test mail failed:', error.message);
//         res.status(500).json({ success: false, provider: mheMailProviderName(), error: error.message });
//     }
// });

// app.post('/api/admin/mhe-watch/run', mheAdminLimiter, async (req, res) => {
//     if (!mheAdminAuthorized(req, res)) return;
//     if (mheScrapeBusy) {
//         return res.status(429).json({ error: 'A scrape is already running. Try again in a minute.' });
//     }
//     executeMheWatcherRun('manual', { resendWelcome: req.body.resendWelcome === true });
//     res.status(202).json({ success: true, message: 'Watcher run started. Check the Render logs or call /api/admin/mhe-watch/status.' });
// });

// // ============================================================
// // OLT ATTENDANCE ENGINE (Via OLT Docker Relays)
// // ============================================================

// const oltRelay = createOltRelay({ routingStore });

// const TERMS = {
//     "Term-I": [
//         "Business Statistics",
//         "Financial Reporting and Analysis",
//         "Managerial Communication",
//         "Managerial Economics",
//         "Marketing Management -I",
//         "Micro Organizational Behaviour"
//     ],
//     "Term-II": [
//         "Business Ethics",
//         "Corporate Finance",
//         "Information Systems for Managers",
//         "Macro Economics for Managers",
//         "Macro Organizational Behaviour",
//         "Marketing Management-II",
//         "Operations Research for Managers",
//         "The Entrepreneurial Manager"
//     ]
// };

// const attendanceProgress = new Map();

// function setAttendanceProgress(userId, step, message, status = 'in_progress', total = 8) {
//     if (!userId) return;
//     const current = attendanceProgress.get(String(userId));
//     const progressTotal = total || (current ? current.total : 8);
//     attendanceProgress.set(String(userId), {
//         step,
//         total: progressTotal,
//         message,
//         status,
//         timestamp: Date.now()
//     });
// }

// function clearAttendanceProgressSoon(userId) {
//     if (!userId) return;
//     setTimeout(() => attendanceProgress.delete(String(userId)), 15000);
// }

// setInterval(() => {
//     const now = Date.now();
//     for (const [id, progress] of attendanceProgress.entries()) {
//         if (now - progress.timestamp > 10 * 60 * 1000) attendanceProgress.delete(id);
//     }
// }, 60 * 1000);

// app.get('/api/attendance/progress', authenticateUser, (req, res) => {
//     const progress = attendanceProgress.get(String(req.user.id)) || {
//         step: 0,
//         total: 8,
//         message: 'Waiting to start…',
//         status: 'idle'
//     };
//     res.json(progress);
// });

// async function fetchOltAttendance({ username, password, section, term = "Term-II", onProgress }) {
//     const resolvedTerm = Object.prototype.hasOwnProperty.call(TERMS, term) ? term : "Term-II";
//     const totalSteps = TERMS[resolvedTerm].length + 2;
//     const report = (step, message, status = 'in_progress') => {
//         if (typeof onProgress === 'function') onProgress(step, message, status, totalSteps);
//     };

//     report(1, 'Connecting to OLT portal…');

//     const res = await oltRelay.fetchAttendance({ username, password, section, term: resolvedTerm });

//     const payload = (res.data && typeof res.data === 'object') ? res.data : {};
//     if (res.status !== 200 || !payload.success) {
//         console.error('[OLT Relay] Failed:', {
//             status: res.status,
//             code: payload.code || null
//         });
//         const err = new Error(payload.error || `OLT relay failed (HTTP ${res.status})`);
//         err.code = payload.code || (res.status === 400 ? 'INVALID_CREDS' : res.status === 429 ? 'SERVER_BUSY' : 'RELAY_ERROR');
//         throw err;
//     }

//     const hasAnyRecord = Object.values(payload.results || {}).some(sub => sub.total > 0);
//     report(
//         totalSteps,
//         hasAnyRecord ? 'Done!' : 'Finished, but no matching records were found.',
//         'done'
//     );

//     return payload;
// }

// app.post('/api/attendance/fetch', authenticateUser, async (req, res) => {
//     const userId = req.user.id;
//     let totalSteps = 10;
//     try {
//         const user = await User.findById(userId);
//         if (!user || !user.oltUsername || !user.oltPassword) {
//             return res.status(400).json({ error: 'No credentials saved' });
//         }

//         const username = String(user.oltUsername).trim();
//         const requestedSection = req.body && req.body.section ? String(req.body.section).trim().toUpperCase() : '';
//         const section = ALL_SECTIONS.includes(requestedSection) ? requestedSection : (user.defaultSection || 'A');
//         const requestedTerm = (req.body && req.body.term) || user.defaultTerm || 'Term-II';
//         const term = Object.prototype.hasOwnProperty.call(TERMS, requestedTerm) ? requestedTerm : 'Term-II';
//         totalSteps = TERMS[term].length + 2;

//         let password;
//         try {
//             const decrypted = decryptTextDetailed(user.oltPassword);
//             password = decrypted.plaintext;
//             if (decrypted.migrated) {
//                 User.findByIdAndUpdate(userId, { oltPassword: encryptText(password) }).catch(() => {});
//             }
//         } catch (err) {
//             setAttendanceProgress(userId, 0, 'Saved credentials could not be read.', 'error', totalSteps);
//             clearAttendanceProgressSoon(userId);
//             return res.status(400).json({
//                 error: 'Your saved OLT credentials could not be read. Please re-enter and save them again.',
//                 needsCredsReset: true
//             });
//         }

//         const output = await fetchOltAttendance({
//             username,
//             password,
//             section,
//             term,
//             onProgress: (step, message, status, total) => {
//                 setAttendanceProgress(userId, step, message, status, total);
//             }
//         });

//         clearAttendanceProgressSoon(userId);
//         return res.json(output);
//     } catch (error) {
//         if (error.code === 'SERVER_BUSY') {
//             setAttendanceProgress(userId, 0, error.message, 'error', totalSteps);
//             clearAttendanceProgressSoon(userId);
//             return res.status(429).json({ error: error.message, source: 'olt-relay' });
//         }
//         if (error.code === 'INVALID_CREDS') {
//             setAttendanceProgress(userId, 0, 'Invalid OLT credentials.', 'error', totalSteps);
//             clearAttendanceProgressSoon(userId);
//             return res.status(400).json({ error: 'Invalid OLT Credentials' });
//         }
//         if (error.code === 'CLOUDFLARE_BLOCK' || error.code === 'RELAY_ERROR' || error.code === 'OLT_TIMEOUT') {
//             setAttendanceProgress(userId, 0, error.message, 'error', totalSteps);
//             clearAttendanceProgressSoon(userId);
//             return res.status(502).json({ error: error.message, source: 'olt-relay' });
//         }
//         if (error.code === 'ECONNABORTED' || error.code === 'ECONNRESET' || error.code === 'ETIMEDOUT') {
//             const msg = error.code === 'ECONNRESET'
//                 ? 'OLT relay restarted mid-request (possible out-of-memory). Please try again.'
//                 : 'OLT relay timed out. Please try again in a few seconds.';
//             console.error('[OLT Relay] Network/Timeout error:', error.code, error.message);
//             setAttendanceProgress(userId, 0, msg, 'error', totalSteps);
//             clearAttendanceProgressSoon(userId);
//             return res.status(504).json({ error: msg, source: 'olt-relay' });
//         }
//         console.error("OLT Attendance Error:", error.message || error);
//         setAttendanceProgress(userId, 0, 'Error connecting to OLT portal.', 'error', totalSteps);
//         clearAttendanceProgressSoon(userId);
//         return res.status(500).json({ error: error.message || 'Failed to extract attendance data' });
//     }
// });


// // ============================================================
// // 4. EXCEL PARSING HELPER FUNCTIONS
// // ============================================================

// const getCellText = (cell) => {
//     if (!cell || cell.value === null || cell.value === undefined) return '';
//     if (typeof cell.value === 'object') {
//         if (cell.type === ExcelJS.ValueType.Date || cell.value instanceof Date) return cell.value.toISOString();
//         if (cell.value.richText) return cell.value.richText.map(rt => rt.text).join('');
//         if ('formula' in cell.value || 'sharedFormula' in cell.value) {
//             let res = cell.value.result;
//             if (res !== undefined && res !== null) {
//                 if (typeof res === 'object') {
//                     if (res.error) return res.error.toString();
//                     if (res instanceof Date) return res.toISOString();
//                     return JSON.stringify(res);
//                 }
//                 return res.toString();
//             }
//             return '';
//         }
//         if (cell.value.text) return cell.value.text.toString();
//         if (cell.value.error) return cell.value.error.toString();
//         try { return JSON.stringify(cell.value); } catch (e) { return ''; }
//     }
//     return cell.value.toString().trim();
// };

// const getCellColor = (cell) => {
//     if (!cell || !cell.fill) return null;
//     if (cell.fill.type === 'pattern' && cell.fill.fgColor) {
//         const argb = cell.fill.fgColor.argb;
//         if (argb && argb !== 'FFFFFFFF' && argb !== '00000000') {
//             if (argb.length === 8) return '#' + argb.substring(2);
//             if (argb.length === 6) return '#' + argb;
//         }
//     }
//     return null;
// };

// const colLetterToNumber = (letters) => {
//     let col = 0;
//     for (let i = 0; i < letters.length; i++) col = col * 26 + (letters.charCodeAt(i) - 64);
//     return col;
// };

// const parseMergeRange = (rangeStr) => {
//     const [start, end] = rangeStr.split(':');
//     const m1 = start.match(/^([A-Z]+)(\d+)$/);
//     const m2 = (end || start).match(/^([A-Z]+)(\d+)$/);
//     if (!m1 || !m2) return null;
//     return {
//         startCol: colLetterToNumber(m1[1]),
//         startRow: parseInt(m1[2], 10),
//         endCol: colLetterToNumber(m2[1]),
//         endRow: parseInt(m2[2], 10),
//     };
// };

// // ============================================================
// // 5. CORE EXTRACTION LOGIC (TIMETABLE)
// // ============================================================

// const extractSectionData = (workbook, section) => {
//     let targetCol = null;
//     let sectionEndCol = null;
//     let targetSheet = null;
//     let headerRowIdx = -1;

//     const secRegex = new RegExp(`SECTION\\s*[-|]?\\s*${section.toUpperCase()}\\b`);

//     for (const sheet of workbook.worksheets) {
//         const merges = (sheet.model && sheet.model.merges) || [];
//         for (const rangeStr of merges) {
//             const range = parseMergeRange(rangeStr);
//             if (!range || range.startRow !== 1) continue;
//             const titleCell = sheet.getCell(range.startRow, range.startCol);
//             const text = getCellText(titleCell).toUpperCase().replace(/\s+/g, ' ');

//             if (secRegex.test(text)) {
//                 targetSheet = sheet;
//                 targetCol = range.startCol;
//                 sectionEndCol = range.endCol;
//                 break;
//             }
//         }
//         if (targetCol) break;
//     }

//     if (!targetCol) {
//         for (const sheet of workbook.worksheets) {
//             let sheetHeaderRowIdx = -1;
//             let dayDateCols = [];

//             sheet.eachRow((row, rowNumber) => {
//                 if (sheetHeaderRowIdx !== -1 && rowNumber > sheetHeaderRowIdx) return;
//                 row.eachCell((cell, colNumber) => {
//                     const text = getCellText(cell).toUpperCase().replace(/\s+/g, ' ');
//                     if (text.includes('DAY AND DATE') || text.includes('DAY & DATE')) {
//                         sheetHeaderRowIdx = rowNumber;
//                         dayDateCols.push(colNumber);
//                     }
//                 });
//             });

//             if (sheetHeaderRowIdx !== -1 && dayDateCols.length > 0) {
//                 dayDateCols.sort((a, b) => a - b);
//                 const secIdx = section.toUpperCase().charCodeAt(0) - 65;
//                 if (secIdx >= 0 && secIdx < dayDateCols.length) {
//                     targetCol = dayDateCols[secIdx];
//                     sectionEndCol = secIdx + 1 < dayDateCols.length ? dayDateCols[secIdx + 1] - 1 : targetCol + 9;
//                     targetSheet = sheet;
//                     headerRowIdx = sheetHeaderRowIdx;
//                     break;
//                 }
//             }
//         }
//     }

//     if (!targetCol || !targetSheet) return null;
//     const sheet = targetSheet;

//     if (headerRowIdx === -1) {
//         headerRowIdx = 2;
//         for (let r = 1; r <= 6; r++) {
//             const row = sheet.getRow(r);
//             let found = false;
//             for (let c = targetCol; c <= sectionEndCol; c++) {
//                 const text = getCellText(row.getCell(c)).toUpperCase().replace(/\s+/g, ' ');
//                 if (text.includes('DAY AND DATE') || text.includes('DAY & DATE')) {
//                     found = true;
//                     break;
//                 }
//             }
//             if (found) { headerRowIdx = r; break; }
//         }
//     }

//     let timeHeaderRowIdx = headerRowIdx;
//     const countTimes = (r) => {
//         if (!r) return 0;
//         let count = 0;
//         for (let c = targetCol + 1; c <= sectionEndCol; c++) {
//             const txt = getCellText(r.getCell(c)).toLowerCase();
//             if (txt.includes('am') || txt.includes('pm') || /\d{1,2}:\d{2}/.test(txt)) count++;
//         }
//         return count;
//     };

//     const r1 = sheet.getRow(headerRowIdx);
//     const r2 = sheet.getRow(headerRowIdx + 1);
//     const r3 = sheet.getRow(headerRowIdx + 2);

//     if (countTimes(r1) < 2) {
//         if (countTimes(r2) >= 2) timeHeaderRowIdx = headerRowIdx + 1;
//         else if (countTimes(r3) >= 2) timeHeaderRowIdx = headerRowIdx + 2;
//     }

//     const colsSpan = sectionEndCol - targetCol + 1;
//     const timeHeaders = [];
//     for (let c = 0; c < colsSpan; c++) {
//         let th = getCellText(sheet.getCell(timeHeaderRowIdx, targetCol + c));
//         if (!th) th = getCellText(sheet.getCell(headerRowIdx, targetCol + c));
//         timeHeaders.push(th);
//     }

//     const timetable = [];
//     let summaryStartIndex = -1;

//     sheet.eachRow((row, rowNumber) => {
//         if (rowNumber <= Math.max(headerRowIdx, timeHeaderRowIdx)) return;

//         if (summaryStartIndex === -1) {
//             const c1 = getCellText(row.getCell(1)).toLowerCase();
//             const c2 = getCellText(row.getCell(2)).toLowerCase();
//             const t1 = getCellText(row.getCell(targetCol)).toLowerCase();

//             if (c1.includes('course') || c2.includes('actual teaching') || c1.includes('actual teaching') ||
//                 t1.includes('course') || t1.includes('actual teaching')) {
//                 summaryStartIndex = rowNumber;
//             }
//         }

//         if (summaryStartIndex === -1) {
//             const dateStr = getCellText(row.getCell(targetCol)).trim();
//             if (!dateStr) return;

//             let isoDate = null;
//             let dayStrParsed = '';

//             const dayMatch = dateStr.match(/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)/i);
//             const yearMatch = dateStr.match(/(202\d)/);
//             const dayExtract = dateStr.match(/\b(\d{1,2})\b/);
//             const monthExtract = dateStr.match(/(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)/i);

//             if (yearMatch && dayExtract && monthExtract) {
//                 const dd = dayExtract[1].padStart(2, '0');
//                 const monthMap = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12' };
//                 const mm = monthMap[monthExtract[1].toLowerCase()];
//                 const yyyy = yearMatch[1];
//                 isoDate = `${yyyy}-${mm}-${dd}`;
//                 if (dayMatch) dayStrParsed = dayMatch[1];
//             } else {
//                 const fallbackDate = new Date(dateStr);
//                 if (!isNaN(fallbackDate.getTime())) {
//                     isoDate = fallbackDate.toISOString().split('T')[0];
//                     dayStrParsed = fallbackDate.toLocaleDateString('en-US', { weekday: 'short' });
//                 }
//             }

//             if (isoDate) {
//                 const dayStr = getCellText(row.getCell(targetCol + 1));
//                 const dayEntry = { date: dateStr, day: dayStr || dayStrParsed || 'Day', isoDate, classes: [] };

//                 for (let c = 2; c < colsSpan; c++) {
//                     const cell = row.getCell(targetCol + c);
//                     const subjectStr = getCellText(cell);
//                     let slotTime = timeHeaders[c] ? timeHeaders[c].replace(/(\r\n|\n|\r)/gm, " ").trim() : 'Event';

//                     if (slotTime.toLowerCase() === 'remarks') slotTime = 'Remarks / Event';

//                     if (subjectStr !== '') {
//                         let subject = subjectStr;
//                         let prof = '';
//                         const bracketMatch = subjectStr.match(/(.*)\[(.*)\]/);
//                         if (bracketMatch) {
//                             subject = bracketMatch[1].trim();
//                             prof = bracketMatch[2].trim();
//                         }

//                         const bgColor = getCellColor(cell);
//                         let status = null;
//                         if (bgColor) {
//                             const lowerColor = bgColor.toLowerCase();
//                             if (lowerColor.includes('eb3223') || lowerColor.includes('ff0000')) status = 'Cancelled';
//                             else if (lowerColor.includes('00b0f0') || lowerColor.includes('00a2e8')) status = 'Make-up Session';
//                             else status = 'Special Event';
//                         }
//                         dayEntry.classes.push({ time: slotTime, subject, prof, raw: subjectStr, color: bgColor, status });
//                     }
//                 }
//                 if (dayEntry.classes.length > 0) timetable.push(dayEntry);
//             }
//         }
//     });

//     timetable.sort((a, b) => a.isoDate.localeCompare(b.isoDate));
//     const subjectSessionCounter = {};
//     timetable.forEach(dayEntry => {
//         dayEntry.classes.forEach(cls => {
//             const isRemark = cls.time && cls.time.toLowerCase().includes('remarks');
//             if (isRemark || !cls.subject) return;
//             if (cls.status === 'Cancelled') return;

//             const key = cls.subject.trim().toLowerCase();
//             subjectSessionCounter[key] = (subjectSessionCounter[key] || 0) + 1;
//             cls.sessionNumber = subjectSessionCounter[key];
//         });
//     });

//     const summaryData = { headers: [], rows: [] };
//     if (summaryStartIndex !== -1) {
//         let actualTeachingCol = -1;
//         let minDistance = 9999;

//         sheet.getRow(summaryStartIndex).eachCell((cell, colNum) => {
//             const cellText = getCellText(cell).toLowerCase();
//             if (cellText.includes('actual teaching')) {
//                 const dist = Math.abs(colNum - targetCol);
//                 if (dist < minDistance) { minDistance = dist; actualTeachingCol = colNum; }
//             }
//         });

//         if (actualTeachingCol !== -1) {
//             summaryData.headers = ['Course', 'Actual Teaching', 'Pre-Mid', 'Post-Mid', 'Guest Speaker', 'Total'];
//             sheet.eachRow((row, rowNumber) => {
//                 if (rowNumber > summaryStartIndex) {
//                     const course = getCellText(row.getCell(actualTeachingCol - 1));
//                     const actualTeaching = getCellText(row.getCell(actualTeachingCol));
//                     const preMid = getCellText(row.getCell(actualTeachingCol + 1));
//                     const postMid = getCellText(row.getCell(actualTeachingCol + 2));
//                     const guestSpeaker = getCellText(row.getCell(actualTeachingCol + 3));
//                     const total = getCellText(row.getCell(actualTeachingCol + 4));

//                     if (course && course.trim() !== '' && !course.toLowerCase().includes('class cancelled') && !course.toLowerCase().includes('make up session') && !course.toLowerCase().includes('course')) {
//                         summaryData.rows.push([course, actualTeaching, preMid, postMid, guestSpeaker, total]);
//                     }
//                 }
//             });
//         }
//     }

//     return { timetable, summary: summaryData };
// };

// // ============================================================
// // 6. SAFE RECURSIVE BACKGROUND POLLING
// // ============================================================

// let globalCache = {};
// let lastFetchTime = 0;
// let isFetching = false;
// let activeFetchPromise = null;
// const CACHE_TTL_MS = 10 * 60 * 1000;

// const updateCache = async () => {
//     if (isFetching) return activeFetchPromise;
//     isFetching = true;

//     activeFetchPromise = (async () => {
//         let response = null;
//         let buffer = null;
//         let workbook = null;

//         try {
//             console.log("[Cache] Downloading Excel sheet...");

//             const bridgeUrl = "https://script.google.com/macros/s/AKfycbzqdMacopeFnXZmc9MgnN2cdTyZjIqCbMyDUQvx6VAMounnDswc88hmu5vOmhLZSmTfgw/exec";
//             response = await axios.get(bridgeUrl, { responseType: 'text' });

//             buffer = Buffer.from(response.data, 'base64');

//             response.data = null;
//             response = null;

//             workbook = new ExcelJS.Workbook();
//             await workbook.xlsx.load(buffer);

//             buffer = null;

//             const newCache = {};
//             for (const sec of ALL_SECTIONS) {
//                 const data = extractSectionData(workbook, sec);
//                 if (data) newCache[sec] = data;
//             }

//             workbook = null;

//             globalCache = newCache;
//             lastFetchTime = Date.now();
//             console.log("[Cache] Update successful. Memory cleared.");
//             return globalCache;
//         } catch (error) {
//             console.error("[Cache Error] Failed to update:", error.message);
//             throw error;
//         } finally {
//             response = null;
//             buffer = null;
//             workbook = null;

//             isFetching = false;
//             activeFetchPromise = null;
//         }
//     })();

//     return activeFetchPromise;
// };

// const runBackgroundDaemon = async () => {
//     try {
//         if (!await isActiveBackend()) return;
//         await updateCache();
//     } catch (e) {
//         console.error("Daemon error:", e.message);
//     } finally {
//         setTimeout(runBackgroundDaemon, CACHE_TTL_MS);
//     }
// };

// app.get('/api/timetable/:section', authenticateUser, async (req, res) => {
//     const section = req.params.section.toUpperCase();
//     const forceRefresh = req.query.force === 'true';

//     const buildMeta = () => ({
//         lastFetchTime,
//         nextRefreshTime: lastFetchTime + CACHE_TTL_MS,
//         cacheTTLMs: CACHE_TTL_MS
//     });

//     try {
//         if (forceRefresh) {
//             await updateCache();
//             return res.json({ ...globalCache[section], meta: buildMeta() });
//         }

//         if (globalCache[section]) {
//             const eTag = `W/"${lastFetchTime}"`;
//             res.setHeader('ETag', eTag);
//             res.setHeader('Cache-Control', 'public, max-age=60');

//             if (req.headers['if-none-match'] === eTag) {
//                 return res.status(304).end();
//             }

//             return res.json({ ...globalCache[section], meta: buildMeta() });
//         }

//         console.log(`[Cache] Empty memory. User must wait for initial download.`);
//         await updateCache();

//         if (globalCache[section]) {
//             const eTag = `W/"${lastFetchTime}"`;
//             res.setHeader('ETag', eTag);
//             return res.json({ ...globalCache[section], meta: buildMeta() });
//         } else {
//             return res.status(404).json({ error: `Section ${section} not found in ERP data.` });
//         }

//     } catch (error) {
//         if (globalCache[section]) {
//             return res.json({ ...globalCache[section], meta: buildMeta() });
//         }
//         res.status(500).json({ error: 'Failed to fetch timetable data' });
//     }
// });

// // ============================================================
// // 8. SELF-PING
// // ============================================================

// const PORT = process.env.PORT || 5000;
// const PING_URL_1 = process.env.RENDER_EXTERNAL_URL || process.env.PING_URL || `http://localhost:${PORT}`;
// let pingCount = 0;

// const pingServer = async () => {
//     try {
//         if (!await isActiveBackend()) return;
//         const [resp1, relay] = await Promise.all([axios.get(PING_URL_1), oltRelay.ping()]);
        
//         pingCount++;
//         console.log(`[Self-Ping_URL BACKEND] Count: ${pingCount} | Status: ${resp1.data}`);
//         console.log(`[Self-Ping_URL DOCKER] Count: ${pingCount} | Active: ${relay}`);
        
//     } catch (error) {
//         console.error(`[Self-Ping Error]:`, error.message);
//     }
// };

// const PING_INTERVAL_MS = 240000;

// app.listen(PORT, () => {
//     console.log(`Server running on port ${PORT}`);

//     runBackgroundDaemon();
//     startMheWatcher();
//     // Select the relay before the first attendance request, without delaying startup.
//     mongoose.connection.asPromise()
//         .then(isActiveBackend)
//         .then(active => active && oltRelay.ping())
//         .catch(error => console.warn('[OLT Relay] Startup check failed:', error.message));
//     setInterval(pingServer, PING_INTERVAL_MS);
// });

// //just removed the excess code no need to worry
