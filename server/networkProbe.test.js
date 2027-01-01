const test = require('node:test');
const assert = require('node:assert/strict');
const { probeEndpoint } = require('./networkProbe');

const timeout = new DOMException('Timed out', 'TimeoutError');
const healthy = () => Response.json({ ok: true, service: 'olt-relay' });

async function check(api, ...responses) {
    const paths = [];
    const delays = [];
    const result = await probeEndpoint('https://example.invalid', api, {
        wait: async ms => delays.push(ms),
        request: async url => {
            paths.push(url.pathname);
            const response = responses.shift();
            if (response instanceof Error) throw response;
            return response;
        }
    });
    assert.deepEqual(paths, Array(result.attempts).fill(api ? '/health/ready' : '/'));
    assert.equal(delays.length, paths.length - 1);
    return result;
}

test('a warm relay responds immediately and a slow API recovers on retry', async () => {
    assert.equal((await check(false, healthy())).attempts, 1);
    const result = await check(true, timeout, Response.json({ ready: true }));
    assert.equal(result.reachable, true);
    assert.equal(result.attempts, 2);
});

test('temporary gateway errors and startup pages can recover', async () => {
    const result = await check(false, new Response('', { status: 502 }), new Response('Starting'), healthy());
    assert.equal(result.reachable, true);
    assert.equal(result.attempts, 3);
});

test('suspension and rate limiting stop immediately', async () => {
    const result = await check(false, new Response('Service suspended', { status: 503 }));
    assert.equal(result.suspended, true);
    assert.equal(result.attempts, 1);
    assert.equal((await check(true, new Response('', { status: 429 }))).attempts, 1);
});

test('timeouts are inconclusive and repeated connection failures are unreachable', async () => {
    const result = await check(true, timeout, timeout, timeout);
    assert.equal(result.timedOut, true);
    assert.equal(result.reachable, null);
    const error = new Error('Connection refused');
    assert.equal((await check(false, error, error, error)).reachable, false);
});

test('HTTP 200 alone cannot pass the readiness checks', async () => {
    for (const api of [true, false]) {
        const responses = Array.from({ length: 3 }, () => Response.json({ ok: true, ready: false }));
        assert.equal((await check(api, ...responses)).reachable, false);
    }
});
