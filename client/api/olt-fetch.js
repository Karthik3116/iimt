import * as cheerio from 'cheerio';

const BASE_URL = 'https://olt.iimtrichy.ac.in';
const LOGIN_URL = `${BASE_URL}/default.aspx?ReturnUrl=%2fSubjectAttendance`;
const ATTENDANCE_URL = `${BASE_URL}/SubjectAttendance`;
const OLT_PROGRAM = 'PGPM 2026-28';

const TERMS = {
    'Term-I': [
        'Business Statistics',
        'Financial Reporting and Analysis',
        'Managerial Communication',
        'Managerial Economics',
        'Marketing Management -I',
        'Micro Organizational Behaviour'
    ],
    'Term-II': [
        'Business Ethics',
        'Corporate Finance',
        'Information Systems for Managers',
        'Macro Economics for Managers',
        'Macro Organizational Behaviour',
        'Marketing Management-II',
        'Operations Research for Managers',
        'The Entrepreneurial Manager'
    ]
};

const SUBJECT_DROPDOWN = 'ctl00$Main$AttendanceReport$ProgTermSubSec1$DropDownListSubjectName';
const SECTION_DROPDOWN = 'ctl00$Main$AttendanceReport$ProgTermSubSec1$DropDownListSection';
const PROGRAM_DROPDOWN = 'ctl00$Main$AttendanceReport$ProgTermSubSec1$DropDownListProgramName';
const TERM_DROPDOWN = 'ctl00$Main$AttendanceReport$ProgTermSubSec1$DropDownListTermNo';
const OLT_TABLE_ID = 'ctl00_Main_AttendanceReport_GridViewAttendanceMerged';

const DEFAULT_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-IN,en-US;q=0.9,en;q=0.8'
};

class OltHttpClient {
    constructor() {
        this.cookies = {};
    }

    updateCookies(headers) {
        let list = [];
        if (typeof headers.getSetCookie === 'function') {
            list = headers.getSetCookie();
        } else {
            const raw = headers.get('set-cookie');
            if (raw) list = raw.split(/,(?=[^;]+=)/);
        }
        for (const c of list) {
            const pair = String(c).split(';')[0];
            const eq = pair.indexOf('=');
            if (eq > -1) {
                const k = pair.slice(0, eq).trim();
                const v = pair.slice(eq + 1).trim();
                if (k) this.cookies[k] = v;
            }
        }
    }

    cookieHeader() {
        return Object.entries(this.cookies).map(([k, v]) => `${k}=${v}`).join('; ');
    }

    async requestWithTimeout(url, options, timeoutMs = 12000) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            return await fetch(url, { ...options, signal: controller.signal });
        } catch (err) {
            if (err && err.name === 'AbortError') {
                const timeoutErr = new Error(`Timed out after ${timeoutMs}ms reaching ${url}`);
                timeoutErr.code = 'OLT_TIMEOUT';
                throw timeoutErr;
            }
            throw err;
        } finally {
            clearTimeout(timer);
        }
    }

    async get(url, extraHeaders = {}, timeoutMs = 12000) {
        let currentUrl = url;
        for (let hop = 0; hop < 5; hop++) {
            const headers = { ...DEFAULT_HEADERS, ...extraHeaders };
            const cookie = this.cookieHeader();
            if (cookie) headers.Cookie = cookie;

            const res = await this.requestWithTimeout(
                currentUrl,
                { method: 'GET', headers, redirect: 'manual' },
                timeoutMs
            );
            this.updateCookies(res.headers);

            if ([301, 302, 303, 307, 308].includes(res.status)) {
                const location = res.headers.get('location');
                if (location) {
                    currentUrl = new URL(location, currentUrl).toString();
                    continue;
                }
            }

            const text = await res.text();
            return { status: res.status, headers: res.headers, data: text, finalUrl: currentUrl };
        }
        throw new Error(`Too many redirects while fetching ${url}`);
    }

    async post(url, formObj, extraHeaders = {}, timeoutMs = 12000) {
        const params = new URLSearchParams();
        for (const [k, v] of Object.entries(formObj || {})) {
            params.append(k, v === undefined || v === null ? '' : String(v));
        }

        const headers = {
            ...DEFAULT_HEADERS,
            'Accept': '*/*',
            'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
            ...extraHeaders
        };
        const cookie = this.cookieHeader();
        if (cookie) headers.Cookie = cookie;

        const res = await this.requestWithTimeout(
            url,
            {
                method: 'POST',
                headers,
                body: params.toString(),
                redirect: 'manual'
            },
            timeoutMs
        );
        this.updateCookies(res.headers);
        const text = await res.text();
        return { status: res.status, headers: res.headers, data: text };
    }
}

function isCloudflareBlock(res, bodyText) {
    if (!res) return false;
    if (res.headers.get('cf-mitigated')) return true;
    if (res.status === 403 || res.status === 503) {
        if (/just a moment|attention required.*cloudflare|cf-browser-verification|sorry, you have been blocked/i.test(bodyText || '')) {
            return true;
        }
        if ((res.headers.get('server') || '').toLowerCase().includes('cloudflare')) {
            return true;
        }
    }
    return false;
}

function parseFullForm(html) {
    const $ = cheerio.load(html || '');
    const data = {};

    $('input').each((_, el) => {
        const name = $(el).attr('name');
        if (!name) return;
        const type = ($(el).attr('type') || 'text').toLowerCase();
        if (['submit', 'button', 'reset', 'image'].includes(type)) return;
        if (['checkbox', 'radio'].includes(type) && $(el).attr('checked') === undefined) return;
        data[name] = $(el).attr('value') || '';
    });

    $('select').each((_, el) => {
        const name = $(el).attr('name');
        if (!name) return;
        const selected = $(el).find('option[selected]').first();
        const opt = selected.length ? selected : $(el).find('option').first();
        data[name] = opt.length && opt.attr('value') !== undefined ? opt.attr('value') : '';
    });

    return data;
}

function updateState(state, responseText) {
    if (!responseText) return;
    const pattern = /(?:^|\|)hiddenField\|([^|]*)\|([^|]*)/g;
    let match;
    while ((match = pattern.exec(responseText)) !== null) {
        state[match[1]] = match[2];
    }
}

async function dropdownPostback(client, state, field, value) {
    const data = { ...state };
    data[field] = value;
    data['ctl00$ToolkitScriptManager1'] = `ctl00$UpdatePanel1|${field}`;
    data['__EVENTTARGET'] = field;
    data['__EVENTARGUMENT'] = '';
    data['__LASTFOCUS'] = '';
    data['__ASYNCPOST'] = 'true';

    const res = await client.post(ATTENDANCE_URL, data, {
        'Cache-Control': 'no-cache',
        'X-MicrosoftAjax': 'Delta=true',
        'X-Requested-With': 'XMLHttpRequest',
        'Origin': BASE_URL,
        'Referer': ATTENDANCE_URL
    }, 10000);

    if (isCloudflareBlock(res, res.data)) {
        const err = new Error(`Cloudflare blocked dropdown POST from Mumbai (HTTP ${res.status}, ray: ${res.headers.get('cf-ray') || 'n/a'})`);
        err.code = 'CLOUDFLARE_BLOCK';
        throw err;
    }

    updateState(state, res.data);
    state[field] = value;
    return res.data;
}

function getSubjectOptions(html) {
    if (!html) return [];
    const $ = cheerio.load(html);
    const options = [];
    $('select').each((_, el) => {
        const ident = $(el).attr('name') || $(el).attr('id') || '';
        if (!ident.endsWith('DropDownListSubjectName')) return;
        $(el).find('option').each((__, opt) => {
            const value = $(opt).attr('value');
            if (value === undefined || value === '') return;
            options.push({ value, text: $(opt).text().replace(/\s+/g, ' ').trim() });
        });
    });
    return options;
}

const normalizeName = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const looseName = (s) => normalizeName(s).replace(/s/g, '');

function resolveSubjectValue(subject, options) {
    if (!options || !options.length) return { value: subject, matched: false };
    const norm = normalizeName(subject);
    const loose = looseName(subject);

    for (const o of options) {
        if (normalizeName(o.text) === norm || normalizeName(o.value) === norm) return { value: o.value, matched: true };
    }
    for (const o of options) {
        if (looseName(o.text) === loose || looseName(o.value) === loose) return { value: o.value, matched: true };
    }
    for (const o of options) {
        const optName = looseName(o.text);
        if (optName && (optName.includes(loose) || loose.includes(optName))) return { value: o.value, matched: true };
    }
    return { value: subject, matched: false };
}

function extractAttendance(html, rollNo) {
    const $ = cheerio.load(html || '');
    const table = $(`table#${OLT_TABLE_ID}`).first();
    if (!table.length) return null;

    const rows = table.find('tr');
    if (rows.length < 2) return null;

    const headerCells = $(rows[0]).find('th');
    const classes = [];
    for (let i = 2; i < headerCells.length - 2; i++) {
        const $cell = cheerio.load($(headerCells[i]).html() || '');
        $cell('br').replaceWith('\n');
        const parts = $cell.text().split('\n').map(s => s.trim()).filter(Boolean);
        if (parts.length >= 3) {
            classes.push({ class: parts[0], date: parts[1], time: parts[2] });
        } else {
            const fullText = $(headerCells[i]).text().replace(/\s+/g, ' ').trim();
            const m = fullText.match(/(\d+)\s+(\d{2}-\d{2}-\d{2})\s+(\d{2}:\d{2})/);
            classes.push(m ? { class: m[1], date: m[2], time: m[3] } : { class: fullText, date: '', time: '' });
        }
    }

    if (!classes.length) return { classes: [], attended: 0, total: 0, percentage: null, notStarted: true };

    const expectedRoll = String(rollNo || '').trim();
    let userRow = null;
    for (let i = 1; i < rows.length; i++) {
        const cells = $(rows[i]).find('td');
        if (cells.length && $(cells[0]).text().replace(/\s+/g, ' ').trim() === expectedRoll) {
            userRow = cells;
            break;
        }
    }
    if (!userRow) return null;
    if (userRow.length < classes.length + 4) return { classes: [], attended: 0, total: 0, percentage: null, notStarted: true };

    const attendanceValues = [];
    for (let i = 2; i < userRow.length - 2; i++) {
        const info = classes[i - 2];
        if (!info) break;
        attendanceValues.push({ ...info, status: $(userRow[i]).text().replace(/\s+/g, ' ').trim() });
    }

    const toInt = (v) => {
        const m = String(v || '').match(/^\s*[+-]?\d+/);
        return m ? parseInt(m[0], 10) : 0;
    };
    const attended = toInt($(userRow[userRow.length - 2]).text());
    const total = toInt($(userRow[userRow.length - 1]).text());
    const percentage = total ? ((attended / total) * 100).toFixed(2) : null;

    return { classes: attendanceValues, attended, total, percentage };
}

export default async function handler(req, res) {
    const startedAt = Date.now();
    const elapsed = () => `${Date.now() - startedAt}ms`;
    let currentStep = 'init';

    if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
    }

    const expectedSecret = process.env.OLT_RELAY_SECRET;
    if (expectedSecret && req.headers['x-relay-secret'] !== expectedSecret) {
        return res.status(401).json({ error: 'Unauthorized relay call' });
    }

    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const { username, password, section = 'A', term = 'Term-II' } = body;

    if (!username || !password) {
        return res.status(400).json({ error: 'Missing username or password' });
    }

    const resolvedTerm = Object.prototype.hasOwnProperty.call(TERMS, term) ? term : 'Term-II';
    const subjects = TERMS[resolvedTerm];
    const cleanSection = String(section).trim().toUpperCase();
    const client = new OltHttpClient();

    try {
        // 1. Open login page
        currentStep = 'GET login page';
        const initial = await client.get(LOGIN_URL, {}, 12000);
        console.log(`[OLT-Relay] Step 1 (${currentStep}): HTTP ${initial.status} in ${elapsed()} ray=${initial.headers.get('cf-ray') || 'n/a'}`);

        if (isCloudflareBlock(initial, initial.data)) {
            return res.status(502).json({
                code: 'CLOUDFLARE_BLOCK',
                error: `Cloudflare blocked GET from Mumbai (HTTP ${initial.status}, cf-mitigated: ${initial.headers.get('cf-mitigated') || 'none'}, ray: ${initial.headers.get('cf-ray') || 'n/a'})`
            });
        }

        let state = parseFullForm(initial.data);
        if (!state.__VIEWSTATE) {
            return res.status(502).json({
                code: 'RELAY_ERROR',
                error: `OLT login form missing __VIEWSTATE (HTTP ${initial.status}, finalUrl: ${initial.finalUrl})`
            });
        }

        // 2. Submit login
        currentStep = 'POST login';
        state['ctl00$Login1$LoginView1$UserName'] = username;
        state['ctl00$Login1$LoginView1$Password'] = password;
        state['ctl00$Login1$TextBoxIP'] = '';
        state['ctl00$Login1$TextBoxOTP'] = '';
        state['ctl00$ToolkitScriptManager1'] = 'ctl00$UpdatePanel1|ctl00$Login1$LoginView1$ButtonLogin';
        state['__EVENTTARGET'] = 'ctl00$Login1$LoginView1$ButtonLogin';
        state['__EVENTARGUMENT'] = '';
        state['__LASTFOCUS'] = '';
        state['__ASYNCPOST'] = 'true';

        const loginRes = await client.post(LOGIN_URL, state, {
            'Cache-Control': 'no-cache',
            'X-MicrosoftAjax': 'Delta=true',
            'X-Requested-With': 'XMLHttpRequest',
            'Origin': BASE_URL,
            'Referer': LOGIN_URL
        }, 12000);

        console.log(`[OLT-Relay] Step 2 (${currentStep}): HTTP ${loginRes.status} in ${elapsed()} ray=${loginRes.headers.get('cf-ray') || 'n/a'}`);

        if (isCloudflareBlock(loginRes, loginRes.data)) {
            return res.status(502).json({
                code: 'CLOUDFLARE_BLOCK',
                error: `Cloudflare blocked login POST from Mumbai (HTTP ${loginRes.status}, cf-mitigated: ${loginRes.headers.get('cf-mitigated') || 'none'}, ray: ${loginRes.headers.get('cf-ray') || 'n/a'})`
            });
        }

        if (!loginRes.data.includes('pageRedirect||')) {
            return res.status(400).json({ code: 'INVALID_CREDS', error: 'Invalid OLT Credentials' });
        }

        // 3. Load attendance page
        currentStep = 'GET attendance page';
        const attRes = await client.get(ATTENDANCE_URL, { Referer: LOGIN_URL }, 12000);
        console.log(`[OLT-Relay] Step 3 (${currentStep}): HTTP ${attRes.status} in ${elapsed()} finalUrl=${attRes.finalUrl}`);

        if (isCloudflareBlock(attRes, attRes.data)) {
            return res.status(502).json({
                code: 'CLOUDFLARE_BLOCK',
                error: `Cloudflare blocked attendance page from Mumbai (HTTP ${attRes.status}, ray: ${attRes.headers.get('cf-ray') || 'n/a'})`
            });
        }

        state = parseFullForm(attRes.data);
        let subjectOptions = getSubjectOptions(attRes.data);

        // 4. Select program & term
        currentStep = 'POST program/term dropdown';
        if (state[PROGRAM_DROPDOWN] !== OLT_PROGRAM) {
            const html = await dropdownPostback(client, state, PROGRAM_DROPDOWN, OLT_PROGRAM);
            const opts = getSubjectOptions(html);
            if (opts.length) subjectOptions = opts;
        }
        if (state[TERM_DROPDOWN] !== resolvedTerm) {
            const html = await dropdownPostback(client, state, TERM_DROPDOWN, resolvedTerm);
            const opts = getSubjectOptions(html);
            if (opts.length) subjectOptions = opts;
        }
        console.log(`[OLT-Relay] Step 4 (${currentStep}): ${subjectOptions.length} subject options in ${elapsed()}`);

        // 5. Fetch each subject (guard against 60s Vercel hard timeout)
        const results = {};
        for (const subject of subjects) {
            if (Date.now() - startedAt > 50000) {
                console.warn(`[OLT-Relay] Stopping early at ${elapsed()} to avoid 60s timeout`);
                results[subject] = { classes: [], attended: 0, total: 0, percentage: null, notStarted: true };
                continue;
            }

            currentStep = `subject: ${subject}`;
            const { value: resolved, matched } = resolveSubjectValue(subject, subjectOptions);
            const candidates = matched
                ? [String(resolved)]
                : [...new Set([String(resolved), String(resolved).trim(), `${String(resolved).trim()} `])];

            let data = null;
            for (const candidate of candidates) {
                await dropdownPostback(client, state, SUBJECT_DROPDOWN, candidate);
                const sectionHtml = await dropdownPostback(client, state, SECTION_DROPDOWN, cleanSection);
                data = extractAttendance(sectionHtml, username);
                if (data !== null) break;
            }

            results[subject] = data || { classes: [], attended: 0, total: 0, percentage: null, notStarted: true };
        }

        console.log(`[OLT-Relay] Completed all subjects in ${elapsed()}`);
        return res.status(200).json({ success: true, results, section: cleanSection, term: resolvedTerm });
    } catch (err) {
        console.error(`[OLT-Relay] Error at "${currentStep}" (${elapsed()}):`, err.message);
        const code = err.code || 'RELAY_ERROR';
        return res.status(502).json({
            code,
            error: `Mumbai relay failed at "${currentStep}": ${err.message}`
        });
    }
}