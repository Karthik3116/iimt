const { setTimeout: sleep } = require('node:timers/promises');
const { isHealthyRelay } = require('./oltRelay');

// Only explicit Admin checks wake standby services. The three checks run
// concurrently across hosts, with a maximum wait of 68 seconds per host.
const attempts = [
    { delay: 0, timeout: 8000 },
    { delay: 1000, timeout: 15000 },
    { delay: 4000, timeout: 40000 }
];

async function probeEndpoint(origin, api, { request = fetch, wait = sleep } = {}) {
    let result;
    for (const [index, { delay, timeout }] of attempts.entries()) {
        if (delay) await wait(delay);
        const started = Date.now();
        const signal = AbortSignal.timeout(timeout);
        try {
            const response = await request(new URL(api ? '/health/ready' : '/', origin), {
                signal, redirect: 'error', cache: 'no-store'
            });
            const text = await response.text();
            const suspended = /service (has been )?suspended/i.test(text);
            let data;
            try { data = JSON.parse(text); } catch { /* Render can return HTML during startup. */ }
            const reachable = api ? response.ok && data?.ready === true :
                isHealthyRelay({ status: response.status, data });
            result = {
                reachable, suspended, httpStatus: response.status,
                error: reachable ? null : suspended ? 'Service suspended' : 'Invalid health response'
            };
        } catch (error) {
            const timedOut = signal.aborted || error.name === 'TimeoutError';
            result = { reachable: timedOut ? null : false, timedOut,
                error: timedOut ? 'Health check timed out' : 'Connection failed' };
        }
        result.checkedAt = new Date();
        result.latencyMs = Date.now() - started;
        result.attempts = index + 1;
        if (result.reachable || result.suspended ||
            (result.httpStatus >= 400 && result.httpStatus < 500 && result.httpStatus !== 408)) break;
    }
    return result;
}

module.exports = { probeEndpoint };
