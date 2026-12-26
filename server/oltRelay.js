const axios = require('axios');

const routeKey = { _id: 'oltRelay' };
const defaultPrimary = 'https://iimt-docker.onrender.com';
const defaultSecondary = 'https://iimt-docker-fallback.onrender.com';

const validServices = new Set([
    'olt-camoufox-relay',
    'olt-drission-relay',
    'olt-relay'
]);

function isHealthyRelay(response) {
    const data = response?.data;
    return response?.status === 200 &&
        data !== null &&
        typeof data === 'object' &&
        !Array.isArray(data) &&
        data.ok === true &&
        validServices.has(data.service);
}

function endpoint(value, secret) {
    const url = new URL(value.trim());
    if (url.username || url.password || (url.protocol !== 'https:' &&
        !(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)))) {
        throw new Error('OLT relay requires an HTTPS URL');
    }
    if (url.pathname === '/') url.pathname = '/api/olt-fetch';
    return { url: url.href, health: url.origin + '/', secret: secret.trim() };
}

function unavailable() {
    return Object.assign(new Error('Attendance relays are temporarily unavailable. Please try again shortly.'), {
        code: 'RELAY_ERROR'
    });
}

function createOltRelay({ routingStore, env = process.env, http = axios }) {
    const secret = env.OLT_RELAY_SECRET || '';
    const relays = {
        primary: endpoint(env.OLT_RELAY_URL || defaultPrimary, secret),
        secondary: endpoint(env.OLT_RELAY_FALLBACK_URL || defaultSecondary, env.OLT_RELAY_FALLBACK_SECRET || secret)
    };
    let active;
    let checking;
    const health = {};
    let lastFetch = null;

    async function ready(name) {
        const started = Date.now();
        let response;
        try {
            // A sleeping Render service can take close to a minute to wake.
            response = await http.get(relays[name].health, { timeout: 60000, maxRedirects: 0 });
        } catch (error) {
            response = error.response;
        }
        const reachable = isHealthyRelay(response);
        const suspended = typeof response?.data === 'string' && /service (has been )?suspended/i.test(response.data);
        health[name] = {
            reachable, suspended, httpStatus: response?.status ?? null,
            latencyMs: Date.now() - started, checkedAt: new Date(),
            error: reachable ? null : suspended ? 'Service suspended' : 'Relay unavailable'
        };
        return reachable;
    }

    // Verify the saved choice on startup and on the existing keep-alive timer.
    // A failed POST already proved that endpoint unavailable, so skip its probe.
    async function choose(failed) {
        const db = routingStore();
        const saved = await db.findOne(routeKey);
        const first = saved?.active === 'secondary' ? 'secondary' : 'primary';
        const other = first === 'primary' ? 'secondary' : 'primary';
        let next = first;
        if (first === failed || !await ready(first)) {
            if (other === failed || relays[first].url === relays[other].url || !await ready(other)) {
                throw unavailable();
            }
            next = other;
        }
        if (saved?.active !== next) {
            const state = { active: next, switchedAt: new Date() };
            if (saved) {
                await db.updateOne({ ...routeKey, active: saved.active }, { $set: state });
            } else {
                await db.updateOne(routeKey, { $setOnInsert: state }, { upsert: true });
            }
            console.log('[OLT Relay] Selected', next);
        }
        active = next;
        return next;
    }

    function check(failed) {
        checking ??= choose(failed).catch(error => {
            active = undefined;
            throw error;
        }).finally(() => { checking = undefined; });
        return checking;
    }

    async function post(name, body, deadline) {
        const relay = relays[name];
        const timeout = Math.min(110000, deadline - Date.now());
        if (timeout <= 0) throw unavailable();
        let response;
        try {
            response = await http.post(relay.url, body, {
                timeout,
                maxRedirects: 0,
                validateStatus: () => true,
                headers: { 'Content-Type': 'application/json', 'x-relay-secret': relay.secret }
            });
        } catch (error) {
            // Only retry connection failures that precede delivery of the login.
            if (['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH'].includes(error.code)) {
                return null;
            }
            if (active === name) active = undefined;
            throw error;
        }
        const { status, data } = response;
        lastFetch = { role: name, at: new Date(), success: status === 200 && data?.success === true };
        if (status === 401 || status === 403) {
            console.error('[OLT Relay] Check the relay secret for', name);
            throw Object.assign(new Error('Attendance relay authorization failed. Please contact the portal administrator.'), {
                code: 'RELAY_ERROR'
            });
        }
        // A structured OLT response (including bad credentials, busy or blocked)
        // must reach the caller without a second login attempt.
        if (!data?.code && (status === 503 ||
            (typeof data === 'string' && /service suspended|service has been suspended/i.test(data)))) {
            return null;
        }
        return response;
    }

    async function fetchAttendance(body) {
        const deadline = Date.now() + 165000;
        const first = await (checking || active || check());
        const result = await post(first, body, deadline);
        if (result) return result;

        // Concurrent failures share one decision, never another student's data.
        const next = active && active !== first ? active : await check(first);
        if (next === first) throw unavailable();
        const retry = await post(next, body, deadline);
        if (retry) return retry;
        if (active === next) active = undefined;
        throw unavailable();
    }

    return {
        fetchAttendance,
        ping: () => check(),
        urls: { primary: relays.primary.health, secondary: relays.secondary.health },
        get health() { return health; },
        get lastFetch() { return lastFetch; },
        get active() { return active ?? null; }
    };
}

module.exports = { createOltRelay, isHealthyRelay };
