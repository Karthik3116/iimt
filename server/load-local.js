// Local synthetic startup benchmark. No external target, credentials or production data.
const { fork } = require('node:child_process');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { setTimeout: wait } = require('node:timers/promises');
const http = require('node:http');
const jwt = require('jsonwebtoken');

const paths = ['/api/user/me', '/api/todos', '/api/timetable/A?force=false'];
const stages = [5, 10, 25, 50, 75, 100, 150, 200, 300, 400, 500];

async function fixture() {
    // All substitutions are confined to this disposable child process.
    const express = require('express');
    const mongoose = require('mongoose');
    const Excel = require('exceljs');
    const workbook = new Excel.Workbook();
    const sheet = workbook.addWorksheet('Synthetic');
    sheet.addRow(['Day and Date', 'Day', '09:00', '11:00', '14:00', '16:00']);
    for (let i = 1; i <= 28; i++) {
        sheet.addRow([i + ' Jan 2027', 'Day', 'Finance', 'Marketing', 'Economics', 'Strategy']);
    }
    const data = Buffer.from(await workbook.xlsx.writeBuffer()).toString('base64');
    require('dotenv').config = () => ({});
    require('axios').get = async () => ({ data });
    mongoose.connect = async () => {};
    const listen = express.application.listen;
    let app;
    express.application.listen = function () { app = this; };
    require('./index');
    mongoose.model('TrafficLog').create = async () => {};
    const User = mongoose.model('User');
    User.findByIdAndUpdate = async () => {};
    User.findById = id => ({ select: async () => ({
        toObject: () => ({ name: 'Test ' + id, defaultSection: 'A' })
    }) });
    mongoose.model('Todo').find = async () => [];

    // Give each synthetic user an independent test identity in the multi-network run.
    // The shared-network run uses the app's unchanged IP limiter.
    if (process.argv[2] === 'independent') {
        let next = 0;
        const identities = new Map();
        Object.defineProperty(app.request, 'ip', { get() {
            const key = this.headers.authorization;
            if (!identities.has(key)) {
                const i = next++;
                identities.set(key, '192.168.' + Math.floor(i / 250) + '.' + (1 + i % 250));
            }
            return identities.get(key);
        } });
    }
    const server = listen.call(app, { host: '127.0.0.1', port: 0, backlog: 2048 });
    await once(server, 'listening');
    process.send(server.address().port);
    process.on('disconnect', () => process.exit());
}

function request(port, path, token, agent) {
    return new Promise(resolve => {
        const req = http.get({ host: '127.0.0.1', port, path, agent,
            headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(6000)
        }, res => {
            let body = '';
            res.on('data', chunk => { body += chunk; });
            res.on('error', err => resolve(err.code || 'response error'));
            res.on('end', () => {
                if (res.statusCode !== 200) return resolve(String(res.statusCode));
                try {
                    const result = JSON.parse(body);
                    if (path === paths[0] && !result.user) throw Error();
                    if (path === paths[2] && result.timetable?.length !== 28) throw Error();
                    resolve('ok');
                } catch { resolve('invalid'); }
            });
        });
        req.on('error', err => resolve(err.cause?.name || err.code || 'request error'));
    });
}

async function measure(shared) {
    const secret = randomUUID();
    const child = fork(__filename, [shared ? 'shared' : 'independent'], {
        env: { JWT_SECRET: secret, NODE_ENV: 'test', SystemRoot: process.env.SystemRoot || '' },
        stdio: ['ignore', 'ignore', 'inherit', 'ipc']
    });
    // Each burst represents new arrivals, with no idle sockets from prior rounds.
    const agent = new http.Agent({ keepAlive: false, maxSockets: 1500 });
    try {
        const port = await Promise.race([
            once(child, 'message').then(([value]) => value),
            once(child, 'exit').then(() => { throw Error('Local fixture stopped'); })
        ]);
        const tokens = Array.from({ length: 500 }, (_, id) =>
            jwt.sign({ id: String(id), email: 'student' + id + '@example.invalid' }, secret));
        async function burst(n) {
            const start = performance.now();
            const results = await Promise.all(tokens.slice(0, n).map(async token => {
                const codes = await Promise.all(paths.map(path => request(port, path, token, agent)));
                return { codes, ms: performance.now() - start };
            }));
            const successful = results.filter(r => r.codes.every(code => code === 'ok'));
            const times = successful.map(r => r.ms).sort((a, b) => a - b);
            const p95 = Math.ceil(times[Math.ceil(times.length * .95) - 1] ?? Infinity);
            const errors = results.flatMap(r => r.codes).filter(code => code !== 'ok');
            return { completed: successful.length, p95, errors };
        }
        if (shared) {
            // One fresh 15-minute quota, including the initial cold cache read.
            const result = await burst(51);
            console.log('Shared IP, 51 simultaneous opens:', result);
            return;
        }
        if (!(await burst(1)).completed) throw Error('Warm-up failed');
        console.log('Independent users | Complete opens | Worst p95 (ms) | Request failures');
        for (const n of stages) {
            const runs = [];
            for (let i = 0; i < 3; i++) {
                await wait(500);
                runs.push(await burst(n));
            }
            const completed = runs.reduce((sum, r) => sum + r.completed, 0);
            const p95 = Math.max(...runs.map(r => r.p95));
            const failures = runs.flatMap(r => r.errors);
            console.log(n, completed + '/' + (3 * n), p95, failures.length, [...new Set(failures)]);
            if (p95 > 2000 || completed < 0.99 * 3 * n) {
                console.log('First missed target:', n, 'simultaneous opens');
                return;
            }
        }
        console.log('No threshold crossed through', stages.at(-1), 'simultaneous opens');
    } finally {
        agent.destroy();
        child.kill();
    }
}

if (process.send) fixture().catch(err => { console.error(err); process.exit(1); });
else measure(true).then(() => measure(false)).catch(err => { console.error(err); process.exitCode = 1; });
