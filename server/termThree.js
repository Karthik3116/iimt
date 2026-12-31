const ExcelJS = require('exceljs');
const { driveClient } = require('./messMenu');

const workbookId = '1QSTf1u-FzmCiWboyY68bi_ZIcBykYt9o';
// First calendar day of PGPM 2026–28 Term III. Removing old rows from
// the workbook later must never put an active term back into preview.
const publishedStart = '2027-01-01';
const core = [
    ['STR', 'Strategy', 3],
    ['HRM', 'Human Resources Management', 1.5],
    ['IEP', 'Indian Economy and Policy', 1.5],
    ['LAB', 'Legal Aspects of Business', 2],
    ['MA', 'Management Accounting', 2],
    ['OM', 'Operations Management', 3],
    ['RMD', 'Research for Marketing Decisions', 2]
].map(([code, name, credits]) => ({ code, name, credits }));

const electives = [
    ['FMII', 'Financial Markets, Institutions, and Instruments'],
    ['MLC', 'Managerial Computing'],
    ['MGA', 'Marketing Analytics'],
    ['SCP', 'Supply Chain Planning']
].map(([code, name]) => ({ code, name, credits: 3 }));

function validElective(choice) {
    return electives.some(course => course.code === choice?.code) && ['A', 'B'].includes(choice.group);
}

function upcomingAttendance({ term, section, elective }, calendarStart = publishedStart, now = Date.now()) {
    if (term !== 'Term-III' || !validElective(elective)) return null;
    const startsOn = calendarStart < publishedStart ? calendarStart : publishedStart;
    if (now >= Date.parse(startsOn + 'T00:00:00+05:30')) return null;

    const courses = [...core, electives.find(course => course.code === elective.code)];
    return {
        success: true, term, section, startsOn,
        elective: { code: elective.code, group: elective.group },
        results: Object.fromEntries(courses.map(course => [course.name, {
            classes: [], attended: 0, total: 0, percentage: null, notStarted: true
        }]))
    };
}

async function downloadTimetable(auth = driveClient()) {
    // This is an uploaded Excel workbook, not a native Google spreadsheet.
    const { data } = await auth.request({
        url: 'https://www.googleapis.com/drive/v3/files/' + workbookId,
        params: { alt: 'media', supportsAllDrives: true },
        responseType: 'arraybuffer', timeout: 25000, retry: false
    });
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(Buffer.from(data));
    return parseTimetable(workbook);
}

function text(cell) {
    if (cell.type === ExcelJS.ValueType.Formula) return String(cell.result ?? 0);
    return cell.text.replace(/\s+/g, ' ').trim();
}

function isoDate(cell) {
    const value = cell.result ?? cell.value;
    if (value instanceof Date) return value.toISOString().slice(0, 10);
    if (typeof value === 'number' && value > 40000 && value < 80000) {
        return new Date((Math.floor(value) - 25569) * 86400000).toISOString().slice(0, 10);
    }
    const raw = text(cell).replace(/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s*\/\s*/i, '');
    if (!/\b20\d\d\b/.test(raw)) return null;
    const ms = Date.parse(raw.replaceAll('/', ' ') + ' UTC');
    return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : null;
}

function courseDetails(raw) {
    const subject = raw.split('[')[0].replace(/\bGroup\s+[AB]\b/i, '').trim();
    return {
        subject, prof: raw.match(/\[([^\]]+)\]/)?.[1].trim() || '',
        group: raw.match(/\bGroup\s*[-:]?\s*([AB])\b/i)?.[1].toUpperCase()
    };
}

function style(cell, elective) {
    const rgb = cell.fill?.fgColor?.argb?.slice(-6).toLowerCase();
    if (['eb3223', 'ff0000'].includes(rgb)) return { status: 'Cancelled', color: '#' + rgb };
    // Blue and green distinguish simultaneous elective choices in this sheet.
    if (elective || !rgb || ['ffffff', '000000'].includes(rgb)) return {};
    return { color: '#' + rgb, status: ['00b0f0', '00a2e8'].includes(rgb) ? 'Make-up Session' : 'Special Event' };
}

function parseTimetable(workbook) {
    const sheet = workbook.worksheets.find(s => s.name.trim().toLowerCase() === 'source');
    if (!sheet) throw new Error('Missing Source sheet');
    const blocks = [];
    sheet.getRow(1).eachCell((cell, col) => {
        const section = text(cell).match(/\bsection\s*[-:]?\s*([A-G])\b/i)?.[1].toUpperCase();
        if (section && cell.master === cell) blocks.push({ col, section });
    });

    // Elective groups live in separate column blocks but are shared across all sections.
    const shared = new Map();
    const electiveStats = new Map();
    const sections = {};
    let calendarStart;
    for (const [index, { section, col }] of blocks.entries()) {
        const end = blocks[index + 1]?.col ?? sheet.columnCount + 1;
        const headers = [];
        for (let i = col + 2; i < end; i++) {
            const heading = text(sheet.getCell(2, i));
            if (/remarks/i.test(heading)) headers.push([i, 'Remarks / Event']);
            else if (/\d+:\d+/.test(heading)) headers.push([i, heading]);
        }
        const days = new Map();
        const stats = {};
        let courseCol;
        sheet.eachRow((row, n) => {
            if (n < 3) return;
            if (!courseCol) {
                courseCol = headers.find(([i]) => /^course$/i.test(text(row.getCell(i))))?.[0];
                if (courseCol) return;
            }
            if (courseCol) {
                const { subject, group } = courseDetails(text(row.getCell(courseCol)));
                const values = Array.from({ length: 5 }, (_, i) => text(row.getCell(courseCol + 1 + i)));
                if (group) electiveStats.set(subject + group, values);
                else if (core.some(c => c.code === subject)) stats[subject] = values;
                return;
            }
            const date = isoDate(row.getCell(col));
            if (!date) return;
            if (!calendarStart || date < calendarStart) calendarStart = date;
            if (!days.has(date)) days.set(date, new Map());
            for (const [i, time] of headers) {
                const cell = row.getCell(i);
                const raw = text(cell);
                if (!raw || /^quiz\b/i.test(raw) || (time.startsWith('Remarks') && /\bquiz\b/i.test(raw))) continue;
                const { subject, prof, group } = courseDetails(raw);
                const elective = electives.some(c => c.code === subject);
                const item = { subject, prof, raw, time, ...style(cell, elective) };
                if (elective) {
                    if (!group) continue;
                    if (!shared.has(date)) shared.set(date, new Map());
                    const slots = shared.get(date);
                    if (!slots.has(time)) slots.set(time, new Map());
                    slots.get(time).set(subject + group, { ...item, group });
                } else {
                    days.get(date).set(time + '|' + raw, item);
                }
            }
        });
        if (!days.size || !headers.length) throw new Error('No timetable for section ' + section);
        sections[section] = { days, stats };
    }
    if (!blocks.length) throw new Error('Missing section headers');

    const counters = {};
    const slots = new Map();
    for (const date of [...shared.keys()].sort()) {
        slots.set(date, [...shared.get(date)].sort(([a], [b]) => minutes(a) - minutes(b)).map(([time, entries]) => {
            for (const [key, choice] of entries) countSession(counters, key, choice);
            return { time, subject: 'ELECTIVE', options: [...entries.values()] };
        }));
    }
    for (const [section, { days, stats }] of Object.entries(sections)) {
        const timetable = [];
        const sessions = {};
        for (const date of [...new Set([...days.keys(), ...slots.keys()])].sort()) {
            const classes = [...(days.get(date)?.values() || []), ...(slots.get(date) || [])];
            classes.sort((a, b) => minutes(a.time) - minutes(b.time));
            for (const cls of classes) {
                if (cls.prof) countSession(sessions, cls.subject, cls);
            }
            if (classes.length) timetable.push({
                isoDate: date, date, day: new Date(date).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' }), classes
            });
        }
        sections[section] = {
            term: 'Term-III', calendarStart, timetable, electives,
            summary: { core, stats, electiveStats: Object.fromEntries(electiveStats) }
        };
    }
    return sections;
}

function countSession(counters, key, cls) {
    if (cls.status === 'Cancelled') return;
    cls.sessionNumber = counters[key] = (counters[key] || 0) + 1;
}

function minutes(time) {
    const match = time.match(/^(\d+):(\d+)\s*(am|pm)/i);
    if (!match) return -1;
    return ((Number(match[1]) % 12) + (/pm/i.test(match[3]) ? 12 : 0)) * 60 + Number(match[2]);
}

module.exports = { core, electives, validElective, upcomingAttendance, parseTimetable, downloadTimetable };
