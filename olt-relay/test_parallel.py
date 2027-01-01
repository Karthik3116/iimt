"""Offline tests for the parallel attendance reader. Set CHROME_PATH for browser tests."""
from contextlib import nullcontext
import json
import os
import unittest
from unittest.mock import Mock, patch

import app


class ParallelDeliveryTest(unittest.TestCase):
    def test_roster_only_and_zero_totals_are_pending(self):
        for cols, values in [([], []), (['Attended', 'Total'], ['0', '0']),
                             (['1', '2'], ['', '-'])]:
            report = dict(headers=['Roll No', 'Student Name', *cols],
                          row=['123', 'Fixture', *values])
            self.assertEqual(app.format_report(report), app.not_started_result())

    def test_marks_without_totals_and_nonstandard_reports(self):
        report = dict(headers=['Roll', 'Name', '1', '2', '3'],
                      row=['123', 'Fixture', 'P', 'A', ''])
        result = app.format_report(report)
        self.assertEqual(result['percentage'], '50.00')
        self.assertEqual([c['status'] for c in result['classes']], ['P', 'A'])
        report['row'][2] = '?'
        self.assertTrue(app.format_report(report)['unreadable'])
        result = app.format_report(dict(headers=['Roll', 'Name', 'Total', 'Attended', '%'],
                                        row=['123', 'Fixture', '8', '7', '87.5']))
        self.assertEqual(result['percentage'], '87.50')

    def test_section_letter_is_not_an_absence_and_uncertain_counts_are_not_guessed(self):
        report = dict(headers=['Roll', 'Name', 'Section'], row=['123', 'Fixture', 'A'])
        self.assertEqual(app.format_report(report), app.not_started_result())
        report['headers'][2] = 'Unrecognized'
        self.assertTrue(app.format_report(report)['unreadable'])
        report = dict(headers=['Roll', 'Name', '1', 'Total'], row=['123', 'Fixture', 'P', '2'])
        self.assertTrue(app.format_report(report)['unreadable'])

    def test_cdp_timeout_only_retries_missing_subjects(self):
        subjects = app.TERMS['Term-II']
        hit = dict(headers=['Roll', 'Name', '1', 'Attended', 'Total'],
                   row=['student', 'Fixture', 'P', '1', '1'])
        page = Mock()
        # One report arrives after the last successful read, before cancellation.
        page.run_cdp.side_effect = [
            {'result': {'objectId': 'reader'}},
            {'result': {'value': {'out': {s: hit for s in subjects[2:-1]}, 'done': False}}},
            TimeoutError(),
            {'result': {'value': {'out': {subjects[-1]: {'notStarted': True}}, 'done': True}}},
            {},
        ]
        with patch.object(app.pool, 'checkout', return_value=nullcontext((page, True))), \
             patch.object(app, 'login', return_value=(0, 0)), \
             patch.object(app, 'open_attendance'), \
             patch.object(app, 'run_step', return_value=hit) as step:
            results = app.scrape_olt('student', 'fixture', 'A', 'Term-II', {})['results']

        self.assertEqual([c.kwargs['subject'] for c in step.call_args_list], subjects[:2])
        self.assertEqual(list(results), subjects)
        self.assertEqual(sum(r['total'] for r in results.values()), 7)
        self.assertTrue(results[subjects[-1]]['notStarted'])
        calls = page.run_cdp.call_args_list
        self.assertEqual(calls[3].kwargs['arguments'], [{'value': 5}, {'value': True}])
        self.assertEqual(calls[-1].args[0], 'Runtime.releaseObject')

    def test_disconnected_tab_keeps_already_delivered_reports(self):
        page = Mock()
        first = {'Strategy': {'notStarted': True}}
        page.run_cdp.side_effect = [
            {'result': {'objectId': 'reader'}},
            {'result': {'value': {'out': first, 'done': False}}},
            TimeoutError(), ConnectionError(), ConnectionError(),
        ]
        out, diag = app.fetch_parallel(page, ['Strategy', 'Operations Management'], 'A', 'student', '1', 'A')
        self.assertEqual(out, first)
        self.assertIn('replay_TimeoutError', diag)


@unittest.skipUnless(os.getenv('CHROME_PATH'), 'Set CHROME_PATH to run the offline Chromium tests')
class ParallelBrowserTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.page = app.launch_browser()
        cls.addClassCleanup(cls.page.quit)
        cls.page.get('about:blank')
        cls.page.run_cdp('Network.setBlockedURLs', urls=['*'])

    def replay(self, mode):
        subjects = app.TERMS['Term-II'][1:]
        self.page.run_js(FIXTURE_JS, json.dumps(subjects), mode)
        with patch.object(app, 'PARALLEL_TIMEOUT', 1.5):
            out, diag = app.fetch_parallel(self.page, subjects, 'A', '123', 'seed', 'A')
        self.assertEqual(set(out), set(subjects[1:]), diag)
        self.assertTrue(all(report['row'][0] == '123' for report in out.values()))
        stats = self.page.run_js('return window.stats')
        self.assertCountEqual(stats['started'], subjects)
        self.assertEqual(stats['peak'], 4)
        self.assertEqual(stats['active'], 0)
        return diag

    def test_first_subject_failure_does_not_gate_other_workers(self):
        self.assertIn('sec_http_503', self.replay('failed'))

    def test_deadline_aborts_slow_fetch_preserving_other_subjects(self):
        self.assertIn('parallel_deadline', self.replay('stalled'))
        self.assertEqual(self.page.run_js('return window.stats.aborted'), 1)

    def test_term_three_first_day_roster_seeds_parallel_and_reaches_elective(self):
        page = self.page
        subjects = app.TERMS['Term-III']
        elective = app.Elective(code='MLC', group='B')
        page.run_js(FIRST_DAY_JS, json.dumps(subjects + [app.ELECTIVES['MLC']]), app.OLT_PROGRAM)
        step = "const location = new URL('https://olt.iimtrichy.ac.in/SubjectAttendance');" + app.STEP_JS
        with patch.object(app.pool, 'checkout', return_value=nullcontext((page, True))), \
             patch.object(app, 'login', return_value=(0, 0)), patch.object(app, 'open_attendance'), \
             patch.object(app, 'STEP_JS', step), patch.object(app, 'REPORT_DEADLINE', 6), \
             patch.object(app, 'PARALLEL_TIMEOUT', 2):
            result = app.scrape_olt('123', 'fixture', 'A', 'Term-III', {}, elective)
        reports = result['results']
        self.assertEqual(len(reports), 8)
        self.assertEqual(reports['Strategy'], app.not_started_result())
        self.assertEqual(reports[subjects[1]], app.not_started_result())
        self.assertEqual(reports[subjects[-1]]['attended'], 1)
        self.assertEqual(reports['Managerial Computing']['percentage'], '0.00')
        self.assertCountEqual(page.run_js('return window.requested'), subjects[1:])
        self.assertEqual(page.run_js('return document.querySelector("select:last-of-type").value'), 'B')


# Only synthetic HTML and an in-memory fetch implementation. No portal login.
FIRST_DAY_JS = r"""
const subjects = JSON.parse(arguments[0]);
const select = (key, items, value) => '<select name="Selector.' + key + '">' +
  items.map(s => '<option' + (s === value ? ' selected' : '') + '>' + s + '</option>').join('') + '</select>';
const grid = mark => '<table id="GridViewAttendanceMerged"><tr><th>Roll No</th><th>Name</th>' +
  (mark ? '<th>1<br>01-01-27<br>10:30</th>' : '') + '</tr><tr><td>123</td><td>Fixture</td>' +
  (mark ? '<td>' + mark + '</td>' : '') + '</tr></table>';
document.body.innerHTML = '<form id="attendanceForm">' + select('Program', [arguments[1]]) +
  select('Term', ['Term-I', 'Term-II', 'Term-III'], 'Term-III') +
  select('Subject', subjects) + select('Section', ['A', 'B']) + '</form><div id="report">' + grid('') + '</div>';
document.querySelector('form').onchange = () => {
  document.querySelector('#report').innerHTML = grid('A');
};
const rec = {step: 'Section', method: 'GET', url: 'https://fixture.invalid/attendance?Selector.Subject=Strategy&Selector.Section=A'};
Object.defineProperty(window, 'sessionStorage', {
  configurable: true, value: {getItem: () => JSON.stringify([rec])}
});
window.requested = [];
window.fetch = async url => {
  const subject = new URL(url).searchParams.get('Selector.Subject');
  window.requested.push(subject);
  return new Response(select('Subject', [subject]) + select('Section', ['A']) +
    grid(subject === subjects.at(-2) ? 'P' : ''));
};
"""

FIXTURE_JS = r"""
const subjects = JSON.parse(arguments[0]), mode = arguments[1];
const options = subjects.map(s => '<option>' + s + '</option>').join('');
document.body.innerHTML = '<form id="attendanceForm"><select name="Selector.Subject">' + options + '</select></form>';
const rec = {step: 'Section', method: 'GET', url: 'https://fixture.invalid/attendance?Selector.Subject=seed&Selector.Section=A'};
Object.defineProperty(window, 'sessionStorage', {
  configurable: true, value: {getItem: () => JSON.stringify([rec])}
});
const stats = window.stats = {active: 0, peak: 0, started: [], aborted: 0};
window.fetch = async (url, {signal}) => {
  const subject = new URL(url).searchParams.get('Selector.Subject');
  stats.started.push(subject);
  stats.peak = Math.max(stats.peak, ++stats.active);
  try {
    if (subject === subjects[0] && mode === 'stalled') {
      await new Promise((_, reject) => signal.addEventListener('abort', () => {
        stats.aborted++;
        reject(signal.reason);
      }, {once: true}));
    }
    await new Promise(resolve => setTimeout(resolve, 25));
    if (subject === subjects[0]) return new Response('', {status: 503});
    return new Response('<select name="Selector.Subject"><option>' + subject + '</option></select>' +
      '<select name="Selector.Section"><option>A</option></select>' +
      '<table id="GridViewAttendanceMerged"><tr><th>Roll</th><th>Name</th><th>1</th><th>Attended</th><th>Total</th></tr>' +
      '<tr><td>123</td><td>Fixture</td><td>P</td><td>1</td><td>1</td></tr></table>');
  } finally {
    stats.active--;
  }
};
"""
