const test = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');
const { parseMenu, createMenuHandler } = require('./messMenu');

test('partial menus keep the right dishes when dates are sparse and unsorted', () => {
    const book = new ExcelJS.Workbook();
    const sheet = book.addWorksheet('Menu');
    sheet.addRow(['Menu', null, 'January 1, 2027', null, 'Notes', 46389, 46388]);
    sheet.addRow([]);
    sheet.addRow(['Breakfast', 'Main', 'Toast', 'Undated', 'Notes', '-', '']);
    sheet.addRow(['Lunch', 'Rice']);
    sheet.getCell('K1').value = new Date('2026-12-31T00:00:00Z');
    sheet.getCell('K4').value = 'Pulao';
    const days = parseMenu(book);
    assert.deepEqual(days.map(day => day.date), ['2026-12-31', '2027-01-01']);
    assert.deepEqual(days.map(day => day.meals.map(m => m.items[0].dish)), [['Pulao'], ['Toast']]);
});

test('empty, single-day and longer menus include only populated date columns', () => {
    const book = new ExcelJS.Workbook();
    const sheet = book.addWorksheet('Menu');
    sheet.getCell('A3').value = 'Lunch';
    sheet.getCell('B3').value = 'Main';
    assert.deepEqual(parseMenu(book), []);
    for (let i = 0; i < 12; i++) {
        sheet.getCell(1, i + 3).value = 46383 + i;
        sheet.getCell(3, i + 3).value = 'Dish ' + i;
        assert.equal(parseMenu(book).length, i + 1);
    }
});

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
