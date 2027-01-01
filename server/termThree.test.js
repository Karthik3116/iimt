const test = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');
const { core, electives, validElective, upcomingAttendance, parseTimetable } = require('./termThree');

function sample() {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Source ');
    const quiz = workbook.addWorksheet('Quiz slot');
    quiz.getCell('A1').value = 'Ignore me';
    for (const [s, col] of [['A', 1], ['B', 11], ['G', 59]]) {
        sheet.mergeCells(1, col, 1, col + 6);
        sheet.getCell(1, col).value = 'Term-III Time Table | Section- ' + s;
        sheet.getCell(2, col).value = 'Day and Date';
        sheet.getCell(2, col + 2).value = '08:30 am to 10:00 am';
        sheet.getCell(2, col + 3).value = '04:30 pm to 06:00 pm';
        sheet.getCell(2, col + 4).value = '02:45 pm to 04:15 pm';
        sheet.getCell(3, col).value = new Date('2027-01-05');
        sheet.getCell(4, col).value = 'Tue / 05/Jan/2027';
        sheet.getCell(5, col).value = new Date('2027-01-06');
        sheet.getCell(3, col + 2).value = 'STR [MKV]';
        sheet.getCell(4, col + 2).value = 'STR [MKV]';
        sheet.getCell(6, col + 2).value = 'Course';
    }
    sheet.getCell('D3').value = 'SCP [SKG]\nGroup A';
    sheet.getCell('D4').value = 'MLC [RP]\nGroup A';
    sheet.getCell('N3').value = 'SCP[APM]\nGroup B';
    sheet.getCell('O3').value = 'MLC [RP] Group B';
    sheet.getCell('N5').value = 'SCP[APM] Group B';
    sheet.getCell('M7').value = 'SCP[APM] Group B';
    sheet.getCell('N7').value = 20;
    return parseTimetable(workbook);
}

test('attendance limits use the timetable credits for every Term III course and elective', async () => {
    const { absenceInfo } = await import('../client/src/absenceLimits.js');
    for (const course of [...core, ...electives]) {
        const result = absenceInfo(course.name, { attended: 1, total: 1 });
        assert.equal(result.credits, course.credits);
        assert.equal(result.limit, Math.floor(course.credits));
    }
});

test('Term III contains exactly the eleven OLT subjects and 18 student credits', () => {
    assert.equal(core.length, 7);
    assert.deepEqual(electives.map(c => c.code), ['FMII', 'MLC', 'MGA', 'SCP']);
    assert.equal(new Set([...core, ...electives].map(c => c.name)).size, 11);
    for (const course of electives) {
        assert.equal(core.reduce((sum, c) => sum + c.credits, course.credits), 18);
        for (const group of ['A','B']) assert.ok(validElective({ code: course.code, group }));
    }
    for (const invalid of [null, {}, {code:'IEP',group:'A'}, {code:'MLC',group:'G'}, {code:['FMII'],group:'A'}]) {
        assert.ok(!validElective(invalid));
    }
});

test('before Term III, preview all eight subjects until midnight IST without blocking older terms', () => {
    const student = { term: 'Term-III', section: 'A', elective: { code: 'MLC', group: 'B' } };
    const start = Date.parse('2026-12-31T18:30:00Z');
    const preview = upcomingAttendance(student, undefined, start - 1);
    assert.deepEqual(preview, {
        ...student, success: true, startsOn: '2027-01-01',
        results: Object.fromEntries([...core.map(c => c.name), 'Managerial Computing'].map(name => [
            name, { classes: [], attended: 0, total: 0, percentage: null, notStarted: true }
        ]))
    });
    assert.equal(upcomingAttendance(student, undefined, start), null);
    assert.equal(upcomingAttendance(student, '2027-01-05', start), null);
    assert.equal(upcomingAttendance(student, '2026-12-31', start - 1), null);
    assert.equal(upcomingAttendance({ ...student, elective: null }, undefined, start - 1), null);
    for (const term of ['Term-I', 'Term-II']) {
        assert.equal(upcomingAttendance({ ...student, term }, undefined, start - 1), null);
    }
});

test('duplicated dates combine, same-time electives stay together and groups apply to all sections', async () => {
    const { scheduledDay, courseSummary } = await import('../client/src/termThree.js');
    const { timetable, summary, calendarStart } = sample().G;
    assert.equal(calendarStart, '2027-01-05');
    assert.equal(timetable.length, 2);
    const date = '2027-01-05';
    assert.deepEqual(timetable[0].classes.map(c => c.subject), ['STR', 'ELECTIVE', 'ELECTIVE']);
    assert.equal(timetable[0].classes[2].options.length, 3);
    const a = scheduledDay(timetable, date, {code:'MLC', group:'A'});
    assert.deepEqual(a.classes.map(c => c.subject), ['STR', 'MLC']);
    const b = { code: 'SCP', group: 'B' };
    assert.equal(scheduledDay(timetable, date, b).classes[1].prof, 'APM');
    assert.equal(scheduledDay(timetable, '2027-01-06', b).classes[0].sessionNumber, 2);
    assert.equal(scheduledDay(timetable, '2027-01-06', {code:'SCP',group:'A'}), undefined);
    assert.equal(scheduledDay(timetable, date, null).classes[2].options.length, 3);
    const table = courseSummary(summary, electives, b);
    assert.equal(table.credits, 18);
    assert.equal(table.rows.length, 8);
    assert.equal(table.rows[7][0], 'Supply Chain Planning · Group B');
    assert.equal(table.rows[7][2], '20');
    assert.equal(table.rows[2][0], 'Indian Economy and Policy');
    assert.equal(table.rows[2][1], 1.5);
    assert.equal(courseSummary(summary, electives, null).rows[7][0], 'Core Elective');
});
