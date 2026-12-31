const fs = require('node:fs');
const path = require('node:path');
const ExcelJS = require('exceljs');
const { OAuth2Client } = require('google-auth-library');

const sheetId = '1wqSZaxIO1eIitBvrwXwQSyALZ2AimF2Ew1lr1onXVac';
const ttl = 10 * 60 * 1000;

function menuDate(cell) {
    const value = cell.result ?? cell.value;
    if (typeof value !== 'number' && !(value instanceof Date) &&
        !/\b\d{4}\b/.test(cell.text)) return null;
    const date = value instanceof Date ? value :
        typeof value === 'number' ? new Date((Math.floor(value) - 25569) * 86400000) :
        new Date(cell.text.trim() + ' UTC');
    if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() < 2000) return null;
    return date.toISOString().slice(0, 10);
}

function parseMenu(workbook) {
    const sheet = workbook.getWorksheet('Menu');
    if (!sheet) throw new Error('Missing Menu sheet');
    // Keep original column numbers even when headers are blank or out of order.
    const columns = [];
    sheet.getRow(1).eachCell((cell, column) => {
        if (column < 3 || cell.master !== cell) return;
        const date = menuDate(cell);
        if (date) columns.push({ column, date, meals: [] });
    });
    const seen = new Set();
    for (let row = 3; row <= Math.min(sheet.rowCount, 100); row++) {
        const heading = sheet.getCell(row, 1).master.text.trim();
        const match = heading.match(/^(Breakfast|Lunch|Snacks|Dinner)\s*(?:\(([^)]+)\))?/i);
        if (!match) continue;
        const label = sheet.getCell(row, 2).master.text.trim();
        columns.forEach(({ meals, column }) => {
            if (meals.at(-1)?.name !== match[1]) {
                meals.push({ name: match[1], time: match[2] || '', items: [] });
            }
            // A shared row spans multiple dates. A vertical merge spans one dish.
            const cell = sheet.getCell(row, column).master;
            const key = column + '-' + cell.address;
            const dish = cell.text.trim();
            if (!label || !dish || /^[-–—]+$/.test(dish) || seen.has(key)) return;
            seen.add(key);
            meals.at(-1).items.push({ label, dish });
        });
    }
    const published = new Map();
    for (const { date, meals } of columns) {
        const available = meals.filter(meal => meal.items.length);
        if (available.length && !published.has(date)) published.set(date, { date, meals: available });
    }
    return [...published.values()].sort((a, b) => a.date.localeCompare(b.date));
}

let client;
function driveClient() {
    if (client) return client;
    const file = 'mess-menu.local';
    const local = path.join(__dirname, file);
    const config = JSON.parse(fs.readFileSync(fs.existsSync(local) ? local : path.join('/etc/secrets', file), 'utf8'));
    const auth = new OAuth2Client(config.client_id, config.client_secret);
    auth.setCredentials({ refresh_token: config.refresh_token });
    client = auth;
    return client;
}

async function downloadMenu(auth = driveClient()) {
    const response = await auth.request({
        url: 'https://www.googleapis.com/drive/v3/files/' + sheetId + '/export',
        params: { mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
        responseType: 'arraybuffer', timeout: 20000, retry: false
    });
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(Buffer.from(response.data));
    return parseMenu(workbook);
}

function createMenuHandler(load = downloadMenu) {
    let cached;
    let pending;
    return async (req, res) => {
        res.set('Cache-Control', 'private, no-store');
        if (!req.user?.email?.endsWith('@iimtrichy.ac.in')) return res.sendStatus(403);
        try {
            if (!cached || Date.now() - cached.updatedAt >= ttl) {
                pending ??= load().then(days => {
                    cached = { days, updatedAt: Date.now() };
                }).finally(() => { pending = null; });
                await pending;
            }
            res.json(cached);
        } catch (err) {
            // Never log the OAuth request, access token or sheet contents.
            console.warn('[Mess menu] Export failed', err.response?.status || err.code || err.name);
            if (cached) return res.json({ ...cached, stale: true });
            res.status(503).json({ error: 'Mess menu unavailable. Please try again shortly.', source: 'mess-menu' });
        }
    };
}

module.exports = { createMenuHandler, parseMenu, downloadMenu, driveClient };
