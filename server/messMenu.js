const fs = require('node:fs');
const path = require('node:path');
const ExcelJS = require('exceljs');
const { OAuth2Client } = require('google-auth-library');

const sheetId = '1wqSZaxIO1eIitBvrwXwQSyALZ2AimF2Ew1lr1onXVac';
const ttl = 10 * 60 * 1000;

function menuDate(cell) {
    const value = cell.result ?? cell.value;
    const date = value instanceof Date ? value :
        typeof value === 'number' ? new Date((value - 25569) * 86400000) :
        new Date(cell.text.trim() + ' UTC');
    if (!Number.isFinite(date.getTime())) throw new Error('Invalid menu date');
    return date.toISOString().slice(0, 10);
}

function parseMenu(workbook) {
    const sheet = workbook.getWorksheet('Menu');
    if (!sheet) throw new Error('Missing Menu sheet');
    const days = Array.from({ length: 7 }, (_, i) => ({
        date: menuDate(sheet.getCell(1, i + 3)), meals: []
    }));
    const seen = new Set();
    for (let row = 3; row <= Math.min(sheet.rowCount, 100); row++) {
        const heading = sheet.getCell(row, 1).master.text.trim();
        const match = heading.match(/^(Breakfast|Lunch|Snacks|Dinner)\s*(?:\(([^)]+)\))?/i);
        if (!match) continue;
        const label = sheet.getCell(row, 2).master.text.trim();
        days.forEach(({ meals }, i) => {
            if (meals.at(-1)?.name !== match[1]) {
                meals.push({ name: match[1], time: match[2] || '', items: [] });
            }
            // A shared row spans all seven days. A vertical merge spans one dish.
            const cell = sheet.getCell(row, i + 3).master;
            const key = i + '-' + cell.address;
            const dish = cell.text.trim();
            if (!label || !dish || /^[-–—]+$/.test(dish) || seen.has(key)) return;
            seen.add(key);
            meals.at(-1).items.push({ label, dish });
        });
    }
    if (new Set(days.map(d => d.date)).size !== 7 ||
        days.some(day => !day.meals.some(meal => meal.items.length))) {
        throw new Error('Incomplete menu');
    }
    return days;
}

let client;
function menuClient() {
    if (client) return client;
    const file = 'mess-menu.local';
    const local = path.join(__dirname, file);
    const config = JSON.parse(fs.readFileSync(fs.existsSync(local) ? local : path.join('/etc/secrets', file), 'utf8'));
    const auth = new OAuth2Client(config.client_id, config.client_secret);
    auth.setCredentials({ refresh_token: config.refresh_token });
    client = auth;
    return client;
}

async function downloadMenu(auth = menuClient()) {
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

module.exports = { createMenuHandler, parseMenu, downloadMenu };
