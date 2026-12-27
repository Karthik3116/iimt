const test = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');
const { parseMenu, createMenuHandler } = require('./messMenu');

test('menu preserves merged shared dishes and separate entries under one category', () => {
    const book = new ExcelJS.Workbook();
    const sheet = book.addWorksheet('Menu');
    for (let col = 3; col <= 9; col++) sheet.getCell(1, col).value = 46383 + col - 3;
    sheet.mergeCells('A3:A6');
    sheet.getCell('A3').value = 'Dinner (08:00 PM - 10:00 PM)';
    sheet.mergeCells('B3:B4');
    sheet.getCell('B3').value = 'Gravy';
    sheet.mergeCells('C3:C4');
    sheet.getCell('C3').value = 'Curry';
    sheet.getCell('F3').value = 'Chicken';
    sheet.getCell('F4').value = 'Paneer';
    sheet.getCell('B5').value = 'Common Items';
    sheet.mergeCells('C5:I5');
    sheet.getCell('C5').value = 'Rice';
    sheet.getCell('B6').value = 'Extras';
    sheet.getCell('F6').value = '-';
    const days = parseMenu(book);
    assert.equal(days[6].date, '2027-01-02');
    assert.equal(days[0].meals[0].time, '08:00 PM - 10:00 PM');
    assert.deepEqual(days[0].meals[0].items.map(i => i.dish), ['Curry', 'Rice']);
    assert.deepEqual(days[3].meals[0].items.map(i => i.dish), ['Chicken', 'Paneer', 'Rice']);
    assert.ok(days.every(day => day.meals[0].items.at(-1).dish === 'Rice'));
});

test('only college users can read the menu and concurrent requests share an export', async () => {
    let count = 0;
    const serve = createMenuHandler(async () => {
        count++;
        return ['menu'];
    });
    const res = { set() {}, sendStatus: code => code, json: data => assert.deepEqual(data.days, ['menu']) };
    const req = { user: { email: 'student@iimtrichy.ac.in' } };
    assert.equal(await serve({ user: { email: 'student@example.org' } }, res), 403);
    assert.equal(count, 0);
    await Promise.all([serve(req, res), serve(req, res)]);
    await serve(req, res);
    assert.equal(count, 1);
});
